/* Quickscri.pt - the page: paste a video link (YouTube or another site of platforms.js), read its
 * transcript and an AI summary.
 * No framework, no cookies, no tracking. What the browser keeps (recent videos, their summaries, the
 * chosen summary language) stays in its localStorage and is never sent anywhere.
 * Everything that comes from YouTube or from the AI is shown as text (textContent, never innerHTML). */
import { platformOf, linkAt } from "./platforms.js";
const $ = (s, el = document) => el.querySelector(s);
const CFG = JSON.parse($("#qs-data").textContent);
const UI = CFG.ui, LANG = document.documentElement.lang;
const ID = /^[A-Za-z0-9_-]{11}$/;
const YT_EMBED = "https://www.youtube-nocookie.com";
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} },
  del(k) { try { localStorage.removeItem(k); } catch (e) {} },
};
const t = (k, vars = {}) => String(UI[k] ?? k).replace(/\{(\w+)\}/g, (_, n) => vars[n] ?? "");
const el = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") e.className = v; else if (k === "text") e.textContent = v;
    else if (k.startsWith("on")) e.addEventListener(k.slice(2), v); else if (v !== false && v != null) e.setAttribute(k, v === true ? "" : v);
  }
  for (const k of kids) if (k != null) e.append(k);
  return e;
};
export const stamp = (sec) => {
  sec = Math.max(0, Math.floor(sec));
  const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = String(sec % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
};
const secondsOf = (s) => s.split(":").reduce((a, b) => a * 60 + +b, 0);

/** A video id from a pasted link (watch, youtu.be, shorts, live, embed, music, this site) or a bare id. */
export function parseId(input) {
  const s = String(input || "").trim();
  if (ID.test(s)) return s;
  let u;
  try { u = new URL(/^[a-z]+:\/\//i.test(s) ? s : "https://" + s); } catch (e) { return null; }
  const host = u.hostname.toLowerCase().replace(/^(www|m|music|gaming)\./, "");
  let id = null;
  if (host === "youtu.be") id = u.pathname.split("/")[1];
  else if (host === "youtube.com" || host === "youtube-nocookie.com" || host === location.hostname.replace(/^www\./, "")) {
    id = u.searchParams.get("v");
    const m = u.pathname.match(/^\/(shorts|live|embed|v|e)\/([^/?#]+)/);
    if (!id && m) id = m[2];
  }
  return id && ID.test(id) ? id : null;
}

/** What a pasted text names: a YouTube video (v) or a video on another listed site (url); else null. */
export function parseInput(input) {
  const id = parseId(input);
  if (id) return { v: id, key: id, platform: "youtube", site: "YouTube", url: "https://www.youtube.com/watch?v=" + id };
  const p = platformOf(input);
  return p && p.key !== "youtube" ? { url: p.url, key: p.url, platform: p.key, site: p.name } : null;
}
const sleep = (ms, signal) => new Promise((res, rej) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); rej(Object.assign(new Error("aborted"), { name: "AbortError" })); }, { once: true });
});

/* ---------------------------------------------------------------- elements */
const form = $("#go"), input = $("#url"), result = $("#result"), recentBox = $("#recent");
const player = $("#player"), vTitle = $("#vTitle"), vMeta = $("#vMeta");
const sumBox = $("#sum"), sumNote = $("#sumNote"), sumLang = $("#sumLang"), trBox = $("#tr"), trackSel = $("#track"), tsBox = $("#ts");
const tabs = [...document.querySelectorAll('[role="tab"]')];

let cur = null;            // { video, data, sumTrack, summary, startAt }
let sumCtl = null, trCtl = null, frame = null, blocks = [];

/* ---------------------------------------------------------------- recent videos (this browser only) */
const RECENT = "qs.recent", MAX_RECENT = 8;
/** The saved list, old entries ({ id }) included; anything that is not a valid video is dropped. */
function recentList() {
  return store.get(RECENT, []).map((x) => x && (x.v || x.id ? parseInput(x.v || x.id) : parseInput(x.url || "")) && { ...(parseInput(x.v || x.id || x.url)), title: String(x.title || "").slice(0, 300) }).filter(Boolean);
}
function remember(video, d) {
  const list = recentList().filter((x) => x.key !== video.key);
  list.unshift({ ...(video.v ? { v: video.v } : { url: video.url }), title: d.title });
  const kept = list.slice(0, MAX_RECENT), keep = new Set(kept.map((x) => x.key || x.v || x.url));
  for (const x of list.slice(MAX_RECENT)) if (!keep.has(x.key)) forgetSummaries(x.key);
  store.set(RECENT, kept.map((x) => (x.v ? { v: x.v, title: x.title } : { url: x.url, title: x.title })));
  drawRecent();
}
function forgetSummaries(key) {
  try { for (const k of Object.keys(localStorage)) if (k.startsWith(`qs.s.${key}|`) || k.startsWith(`qs.s.${key}.`)) localStorage.removeItem(k); } catch (e) {}
}
const addressOf = (video) => (video.v ? `?v=${video.v}` : `?url=${encodeURIComponent(video.url)}`);
function drawRecent() {
  const list = recentList();
  recentBox.replaceChildren();
  recentBox.hidden = !list.length;
  if (!list.length) return;
  const ul = el("ul");
  for (const x of list) {
    ul.append(el("li", {}, el("a", { href: addressOf(x), onclick: (e) => { if (e.metaKey || e.ctrlKey || e.shiftKey) return; e.preventDefault(); open(x, true); } },
      x.v ? el("img", { src: `https://i.ytimg.com/vi/${x.v}/mqdefault.jpg`, alt: "", loading: "lazy", width: 64, height: 36 }) : el("span", { class: "mark", text: x.site }),
      el("span", { text: x.title || x.url || x.v }))));
  }
  recentBox.append(el("div", { class: "recent-head" }, el("span", { text: t("recent") }),
    el("button", { type: "button", class: "link", text: t("clear_recent"), onclick: () => {
      try { for (const k of Object.keys(localStorage)) if (k.startsWith("qs.s.")) localStorage.removeItem(k); } catch (e) {}
      store.del(RECENT); drawRecent();
    } })), ul);
}

/* ---------------------------------------------------------------- the player (loaded only when asked) */
function facade(video, thumb = "") {
  frame = null;
  if (video.platform === "youtube") {
    player.replaceChildren(el("button", { type: "button", class: "facade", "aria-label": t("play"), onclick: () => play(cur?.startAt || 0) },
      el("img", { src: `https://i.ytimg.com/vi/${video.v}/hqdefault.jpg`, alt: "" }), el("span", { class: "play-icon", "aria-hidden": "true" })));
    return;
  }
  // other sites: their own page, opened in a new tab (at the right moment when the site allows it)
  player.replaceChildren(el("a", { class: "facade other", href: video.url, target: "_blank", rel: "noopener noreferrer", "aria-label": t("open_on", { site: video.site }) },
    /^data:image\/jpeg;base64,/.test(thumb) ? el("img", { src: thumb, alt: "" }) : el("span", { class: "site-mark", text: video.site }),
    el("span", { class: "open-mark", text: t("open_on", { site: video.site }) + " ↗" })));
}
function play(sec) {
  if (!cur) return;
  sec = Math.max(0, Math.floor(sec || 0));
  if (cur.video.platform !== "youtube") { window.open(linkAt(cur.video.platform, cur.video.url, sec), "_blank", "noopener,noreferrer"); return; }
  if (frame) {
    send("seekTo", [sec, true]); send("playVideo", []);
  } else {
    const q = new URLSearchParams({ autoplay: "1", enablejsapi: "1", rel: "0", playsinline: "1", start: String(sec), origin: location.origin });
    frame = el("iframe", { src: `${YT_EMBED}/embed/${cur.video.v}?${q}`, title: cur.data?.title || t("play"),
      allow: "autoplay; encrypted-media; picture-in-picture; fullscreen", allowfullscreen: true, referrerpolicy: "strict-origin-when-cross-origin",
      // the player may run and open YouTube in a new tab, never navigate or script this page
      sandbox: "allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox" });
    frame.addEventListener("load", () => frame && frame.contentWindow.postMessage(JSON.stringify({ event: "listening", id: 1, channel: "widget" }), YT_EMBED));
    player.replaceChildren(frame);
  }
  if (matchMedia("(max-width: 860px)").matches) player.scrollIntoView({ block: "nearest", behavior: reduced() ? "auto" : "smooth" });
}
const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
function send(func, args) { if (frame && frame.contentWindow) frame.contentWindow.postMessage(JSON.stringify({ event: "command", func, args }), YT_EMBED); }
// the player says where it is: the transcript line being spoken is highlighted
addEventListener("message", (e) => {
  if (e.origin !== YT_EMBED || !frame || e.source !== frame.contentWindow || typeof e.data !== "string" || e.data.length > 100000) return;
  let m; try { m = JSON.parse(e.data); } catch (err) { return; }
  const time = m && m.info && typeof m.info.currentTime === "number" ? m.info.currentTime : null;
  if (time !== null) highlight(time);
});
let lit = null;
function highlight(time) {
  let pick = null;
  for (const b of blocks) { if (b.t <= time + 0.3) pick = b; else break; }
  if (pick?.node === lit) return;
  lit?.classList.remove("now");
  lit = pick?.node || null;
  lit?.classList.add("now");
}
const tsButton = (sec) => el("button", { type: "button", class: "ts", "data-t": sec, "aria-label": t("play_at", { t: stamp(sec) }), text: stamp(sec), onclick: () => play(sec) });

/* ---------------------------------------------------------------- the transcript */
/** Subtitle lines grouped into short paragraphs: a new one after a sentence ends and 15 s have passed, or after 40 s. */
export function group(segments) {
  const out = []; let b = null;
  for (const [ms, text] of segments) {
    const sec = ms / 1000;
    if (!b || (sec - b.t >= 15 && /[.?!…。？！»"]$/.test(b.text)) || sec - b.t >= 40) { b = { t: sec, text }; out.push(b); }
    else b.text += " " + text;
  }
  return out;
}
function drawTranscript(d) {
  blocks = group(d.segments);
  const frag = document.createDocumentFragment();
  for (const b of blocks) { b.node = el("p", {}, tsButton(b.t), el("span", { text: b.text })); frag.append(b.node); }
  if (d.transcribed) frag.prepend(el("p", { class: "note", text: t("transcribed_note") }));
  trBox.replaceChildren(frag);
  trBox.classList.toggle("no-ts", !tsBox.checked);
  lit = null;
  trackSel.replaceChildren(...d.tracks.map((x) => el("option", { value: x.key, selected: x.key === d.track,
    text: x.whisper ? t("whisper_track") : (x.name || x.code) + (x.auto ? " " + t("auto") : "") })));
  trackSel.closest("label").hidden = d.tracks.length < 2;
}
async function changeTrack() {
  if (!cur) return;
  trCtl?.abort(); trCtl = new AbortController();
  trBox.replaceChildren(skeleton(8));
  try {
    const d = await waitFor(cur.video, trackSel.value, trCtl.signal, (j) => trBox.replaceChildren(stageBox(j)));
    cur.data = { ...cur.data, segments: d.segments, track: d.track, tracks: d.tracks, transcribed: d.transcribed };
    drawTranscript(cur.data);
  } catch (e) { if (e.name !== "AbortError") trBox.replaceChildren(problem(e.code, changeTrack)); }
}
const segsText = (withTs) => blocks.map((b) => (withTs ? `[${stamp(b.t)}] ` : "") + b.text).join(withTs ? "\n" : "\n\n");
export function srt(segments) {
  const two = (n, w = 2) => String(n).padStart(w, "0");
  const time = (ms) => `${two(Math.floor(ms / 3600000))}:${two(Math.floor(ms / 60000) % 60)}:${two(Math.floor(ms / 1000) % 60)},${two(ms % 1000, 3)}`;
  return segments.map(([ms, text], i) => {
    const next = segments[i + 1] ? segments[i + 1][0] : ms + 4000;
    return `${i + 1}\n${time(ms)} --> ${time(Math.max(ms + 300, Math.min(next, ms + 7000)))}\n${text}\n`;
  }).join("\n");
}

/* ---------------------------------------------------------------- the summary */
/** The AI's Markdown, drawn with DOM nodes only: paragraphs, bullet lists, **bold**, and [m:ss] as buttons. */
export function renderSummary(md, box) {
  const frag = document.createDocumentFragment();
  let list = null;
  for (const raw of md.split(/\n/)) {
    const line = raw.trim();
    if (!line) { list = null; continue; }
    const bullet = line.match(/^(?:[-*•]|\d+[.)])\s+(.*)$/);
    if (bullet) {
      if (!list) { list = el("ul"); frag.append(list); }
      list.append(inline(el("li"), bullet[1]));
    } else {
      list = null;
      frag.append(inline(el("p", { class: /^#{1,6}\s/.test(line) ? "sub" : null }), line.replace(/^#{1,6}\s+/, "")));
    }
  }
  // the gist written as a first bullet, without the bold label the other points have: a paragraph
  // (in the same list as the points, or in a list of its own before them)
  const ul = frag.firstChild;
  const next = ul && ul.nodeName === "UL" && (ul.children[1] || (ul.nextSibling?.nodeName === "UL" && ul.nextSibling.children[0]));
  if (next && ul.children[0].firstChild?.nodeName !== "STRONG" && next.firstChild?.nodeName === "STRONG") {
    const p = el("p"); p.append(...ul.children[0].childNodes); ul.children[0].remove(); frag.insertBefore(p, ul);
    if (!ul.children.length) ul.remove();
  }
  box.replaceChildren(frag);
}
const INLINE = /\*\*(.+?)\*\*|[[(]((?:\d{1,2}:)?\d{1,2}:\d{2})[\])]/g;
function inline(node, text) {
  let last = 0;
  for (const m of text.matchAll(INLINE)) {
    if (m.index > last) node.append(text.slice(last, m.index).replace(/\*\*?/g, ""));
    if (m[1] !== undefined) node.append(el("strong", { text: m[1].replace(/\*/g, "") }));
    else node.append(tsButton(secondsOf(m[2])));
    last = m.index + m[0].length;
  }
  const rest = text.slice(last).replace(/\*\*?/g, "");
  // the full stop the AI sometimes puts after a closing timestamp
  if (rest && !(last && /^\s*[.。,;]\s*$/.test(rest))) node.append(rest);
  return node;
}
const sumKey = (key, track, out) => `qs.s.${key}|${track}|${out}|v4`;   // v4: older copies are shorter / cut off
async function summarise(force = false, fresh = false) {
  if (!cur) return;
  const { video, sumTrack } = cur, out = sumLang.value, key = sumKey(video.key, sumTrack, out);
  sumCtl?.abort(); sumCtl = new AbortController();
  const signal = sumCtl.signal;
  const saved = !force && store.get(key, null);
  sumNote.replaceChildren();
  if (saved && saved.text) { cur.summary = saved.text; renderSummary(saved.text, sumBox); notes(saved.cut); return; }
  cur.summary = "";
  sumBox.replaceChildren(skeleton(5, t("summarising")));
  sumBox.setAttribute("aria-busy", "true");
  let text = "", cut = "";
  try {
    const r = await fetch("/api/summary", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...(video.v ? { v: video.v } : { url: video.url }), track: sumTrack, out, ...(fresh ? { fresh: true } : {}) }), signal });
    if (r.status === 409 && !force) { await sleep(3000, signal); return summarise(true, fresh); }      // transcript still being filed: once more
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw Object.assign(new Error("api"), { code: j.error || "youtube" }); }
    cut = r.headers.get("x-cut-at") || "";
    const reader = r.body.getReader(), dec = new TextDecoder();
    let queued = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += dec.decode(value, { stream: true });
      if (!queued) { queued = true; requestAnimationFrame(() => { queued = false; if (!signal.aborted) renderSummary(text.replace("\u001e", ""), sumBox); }); }
    }
    if (signal.aborted) return;
    const complete = text.endsWith("\u001e");
    text = text.replace("\u001e", "").trim();
    if (!text) throw Object.assign(new Error("empty"), { code: "ai_busy" });
    cur.summary = text;
    renderSummary(text, sumBox);
    notes(cut);
    if (complete) store.set(key, { text, cut });
    else sumNote.append(el("p", { class: "warn" }, t("err_interrupted") + " ", el("button", { type: "button", class: "link", text: t("retry"), onclick: () => summarise(true) })));
  } catch (e) {
    if (e.name === "AbortError" || signal.aborted) return;
    sumBox.replaceChildren(problem(e.code || "network", () => summarise(true)));
  } finally { if (!signal.aborted) sumBox.removeAttribute("aria-busy"); }
}
function notes(cut) {
  sumNote.replaceChildren();
  if (cut) sumNote.append(el("p", { class: "warn", text: t("cut_note", { t: stamp(+cut) }) }));
  sumNote.append(el("p", { text: t("ai_note") }));
  if (cur?.data?.transcribed) sumNote.append(el("p", { text: t("transcribed_note") }));
}

/* ---------------------------------------------------------------- loading a video */
async function getTranscript(video, track, signal, fresh = false) {
  const q = new URLSearchParams(video.v ? { v: video.v } : { url: video.url }); q.set("hl", LANG); if (track) q.set("track", track);
  if (fresh) q.set("refresh", "1");
  let r;
  try { r = await fetch(`/api/transcript?${q}`, fresh ? { signal, cache: "reload" } : { signal }); }
  catch (e) { if (e.name === "AbortError") throw e; throw Object.assign(new Error("network"), { code: "network" }); }
  const j = await r.json().catch(() => ({ error: "youtube" }));
  if (r.status === 202 && j.pending) return j;
  if (!r.ok || j.error) throw Object.assign(new Error("api"), { code: j.error || "youtube" });
  return j;
}
/** The transcript, asking again every 2.5 s while the server works on it (audio transcription takes a while). */
async function waitFor(video, track, signal, onProgress, fresh = false) {
  const until = Date.now() + 40 * 60e3;
  for (;;) {
    const j = await getTranscript(video, track, signal, fresh);
    fresh = false;                       // only the first request starts over; the next ones ask how it is going
    if (!j.pending) return j;
    onProgress(j);
    if (Date.now() > until) throw Object.assign(new Error("timeout"), { code: "youtube" });
    await sleep(2500, signal);
  }
}
/** Where the server is: opening the video, reading subtitles, waiting, downloading or transcribing the audio. */
function stageBox(j) {
  const pc = Math.round((j.progress || 0) * 100);
  const msg = j.stage === "transcribing" ? t("stage_transcribing", { p: pc }) : j.stage === "audio" ? t("stage_audio", { p: pc })
    : j.stage === "waiting_audio" ? t("stage_waiting") : j.stage === "subtitles" ? t("loading") : t("stage_info");
  const box = el("div", { class: "stage", role: "status" }, el("p", { text: msg }));
  if (j.stage === "audio" || j.stage === "transcribing") {
    const bar = el("span"); bar.style.width = Math.max(3, pc) + "%";
    box.append(el("div", { class: "bar-track", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(pc) }, bar));
  }
  if (j.eta && j.stage === "transcribing") box.append(el("p", { class: "muted", text: t("stage_eta", { t: stamp(j.eta) }) }));
  return box;
}
function skeleton(n, label) {
  const box = el("div", { class: "skeleton", role: "status" });
  if (label) box.append(el("p", { class: "muted", text: label }));
  for (let i = 0; i < n; i++) { const s = el("span"); s.style.width = `${70 + ((i * 37) % 30)}%`; box.append(s); }   // CSSOM, allowed by the CSP
  return box;
}
function problem(code, retry) {
  const msg = UI["err_" + code] || UI.err_youtube;
  const retriable = !["invalid", "unavailable", "private", "age", "no_captions", "no_speech", "live", "unsupported", "login", "too_long"].includes(code);
  return el("div", { class: "problem", role: "alert" }, el("p", { text: msg }),
    retriable && retry ? el("button", { type: "button", class: "btn", text: t("retry"), onclick: retry }) : null);
}
async function open(video, push, startAt = 0, fresh = false) {
  sumCtl?.abort(); trCtl?.abort();
  if (fresh) forgetSummaries(video.key);       // "Get transcript": start over, nothing kept from before
  trCtl = new AbortController();
  const signal = trCtl.signal;
  cur = { video, data: null, sumTrack: "", summary: "", startAt };
  document.body.classList.add("has-result");
  result.hidden = false;
  if (push) {
    const u = new URL(location.href); u.search = addressOf(video); u.hash = "";
    history.pushState({ key: video.key }, "", u.pathname + u.search);
  }
  facade(video);
  vTitle.textContent = ""; vMeta.textContent = "";
  vTitle.append(el("span", { class: "skeleton-line" }));
  sumNote.replaceChildren();
  sumBox.replaceChildren(skeleton(5, t("loading")));
  trBox.replaceChildren(skeleton(10));
  trackSel.closest("label").hidden = true;
  selectTab(tabs[0], false);
  scrollTo({ top: 0, behavior: "auto" });
  let d;
  try { d = await waitFor(video, "", signal, (j) => { sumBox.replaceChildren(stageBox(j)); }, fresh); }
  catch (e) {
    if (e.name === "AbortError") return;
    vTitle.textContent = "";
    sumBox.replaceChildren(problem(e.code, () => open(video, false, startAt, fresh)));
    trBox.replaceChildren();
    return;
  }
  if (!cur || cur.video.key !== video.key) return;
  cur.data = d; cur.sumTrack = d.track;
  vTitle.textContent = d.title || video.url;
  if (video.platform !== "youtube" && d.thumbnail) facade(video, d.thumbnail);
  vMeta.replaceChildren(el("a", { href: d.url && /^https:\/\//.test(d.url) ? d.url : video.url, target: "_blank", rel: "noopener noreferrer",
    text: [d.channel, video.platform === "youtube" ? "" : video.site].filter(Boolean).join(" · ") || video.site }), d.seconds ? " · " + stamp(d.seconds) : "");
  document.title = `${d.title || video.site} – ${CFG.site}`;
  drawTranscript(d);
  remember(video, d);
  summarise(false, fresh);
}

/* ---------------------------------------------------------------- controls */
form.addEventListener("submit", (e) => {
  e.preventDefault();
  const video = parseInput(input.value);
  if (!video) { input.setCustomValidity(t("err_invalid")); input.reportValidity(); return; }
  input.setCustomValidity("");
  open(video, true, 0, true);      // the button starts over: transcript and summary are made again
});
input.addEventListener("input", () => input.setCustomValidity(""));
// a pasted link opens at once
input.addEventListener("paste", () => setTimeout(() => { const video = parseInput(input.value); if (video) open(video, true); }, 0));
addEventListener("keydown", (e) => {
  if (e.key === "/" && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName || "")) { e.preventDefault(); input.focus(); input.select(); }
});
function selectTab(tab, focus = true) {
  for (const x of tabs) {
    const on = x === tab;
    x.setAttribute("aria-selected", on); x.tabIndex = on ? 0 : -1;
    $("#" + x.getAttribute("aria-controls")).hidden = !on;
  }
  if (focus) tab.focus();
}
tabs.forEach((tab, i) => {
  tab.addEventListener("click", () => selectTab(tab));
  tab.addEventListener("keydown", (e) => {
    const d = { ArrowRight: 1, ArrowLeft: -1 }[e.key] * (document.dir === "rtl" ? -1 : 1);
    if (d) { e.preventDefault(); selectTab(tabs[(i + d + tabs.length) % tabs.length]); }
  });
});
for (const [code, name] of CFG.langs) sumLang.append(el("option", { value: code, text: name }));
sumLang.value = CFG.langs.some(([c]) => c === store.get("qs.out", "")) ? store.get("qs.out", "") : LANG;
sumLang.addEventListener("change", () => { store.set("qs.out", sumLang.value); summarise(); });
trackSel.addEventListener("change", changeTrack);
tsBox.addEventListener("change", () => trBox.classList.toggle("no-ts", !tsBox.checked));
async function copy(text, btn) {
  try { await navigator.clipboard.writeText(text); }
  catch (e) {
    const ta = el("textarea", { class: "visually-hidden" }); ta.value = text; document.body.append(ta); ta.select();
    try { document.execCommand("copy"); } catch (err) {} ta.remove();
  }
  const old = btn.textContent; btn.textContent = t("copied"); btn.disabled = true;
  setTimeout(() => { btn.textContent = old; btn.disabled = false; }, 1400);
}
const fileName = (ext) => ((cur?.data?.title || cur?.video?.v || "transcript").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80) || "transcript") + ext;
function download(text, ext, type) {
  const url = URL.createObjectURL(new Blob([text], { type: type + ";charset=utf-8" }));
  const a = el("a", { href: url, download: fileName(ext) }); document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}
$("#copySum").addEventListener("click", (e) => cur?.summary && copy(cur.summary, e.currentTarget));
$("#copyTr").addEventListener("click", (e) => cur?.data && copy(segsText(tsBox.checked), e.currentTarget));
$("#dlTxt").addEventListener("click", () => cur?.data && download(segsText(tsBox.checked), ".txt", "text/plain"));
$("#dlSrt").addEventListener("click", () => cur?.data && download(srt(cur.data.segments), ".srt", "application/x-subrip"));

function fromAddress() {
  const p = new URLSearchParams(location.search);
  const video = p.get("v") ? parseInput(p.get("v")) : p.get("url") ? parseInput(p.get("url")) : null;
  const at = +(p.get("t") || 0) || 0;
  if (video) { input.value = video.url; open(video, false, at); }
  else if (cur) { cur = null; sumCtl?.abort(); trCtl?.abort(); result.hidden = true; document.body.classList.remove("has-result"); player.replaceChildren(); frame = null; document.title = CFG.title; }
}
addEventListener("popstate", fromAddress);
drawRecent();
fromAddress();
