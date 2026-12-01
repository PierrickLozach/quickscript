/* Quickscri.pt - where a transcript comes from, in order (SOURCES, a Worker variable):
 *
 *   1. fetcher   The fetcher (tools/fetcher/), on a home connection, reached through a Cloudflare
 *                Tunnel (FETCHER_URL and FETCHER_TOKEN secrets). Any listed platform; the video's own
 *                subtitles, or its audio transcribed with Whisper. Long jobs run in the background:
 *                the answer is then { pending, stage, progress } and the page asks again.
 *   2. youtube   YouTube directly (youtube.js). Free and instant, but YouTube refuses data-centre
 *                servers ("Sign in to confirm you're not a bot"), Cloudflare's included, most of the time.
 *   3. invidious Public Invidious servers (open-source YouTube front-ends run by volunteers): their
 *                subtitle API. They rate-limit and come and go; a last resort for YouTube links.
 *
 * Why: YouTube and the other big sites block requests from cloud providers' addresses (every
 * transcript service either pays for residential proxies or runs from a home connection), and many
 * videos have no subtitles at all, which needs speech recognition. A video error that is certain
 * (removed, private, age-restricted, no speech) stops the chain at once. */
import { ID, YTError, get, readPlayer, player, fromPlayer, defaultTrack } from "./youtube.js";

export const TRACK = /^[aw]?\.[A-Za-z0-9-]{1,24}$/;
const MAX_LIST = 256 * 1024, MAX_VTT = 12 * 1024 * 1024, MAX_FETCHER = 16 * 1024 * 1024;
const FINAL = new Set(["unavailable", "private", "age", "live", "no_captions", "no_speech", "invalid", "unsupported", "login", "too_long"]);
const WAIT_MS = 7000;                              // how long one request waits for a background job

/* ---------------------------------------------------------------- 1. the fetcher */
export function fetcherBase(raw) {
  let u;
  try { u = new URL(raw); } catch (e) { return null; }
  const local = /^(127\.0\.0\.1|localhost)$/.test(u.hostname);
  if (u.username || u.password || u.search || u.hash || (u.protocol !== "https:" && !(local && u.protocol === "http:"))) return null;
  return u.origin + u.pathname.replace(/\/$/, "");
}
const JOB = /^[0-9a-f]{24}$/;
/** The fetcher's job for this link: its result, or where it is. null when no fetcher is set up. */
async function fromFetcher(env, video) {
  if (!env.FETCHER_URL || !env.FETCHER_TOKEN) return null;
  const base = fetcherBase(env.FETCHER_URL);
  if (!base) throw new YTError("youtube", 502);
  const head = { authorization: `Bearer ${env.FETCHER_TOKEN}`, "content-type": "application/json" };
  const ask = async (path, init) => {
    let r;
    try { r = await fetch(base + path, { ...init, headers: head, redirect: "manual", signal: AbortSignal.timeout(10000) }); }
    catch (e) { throw new YTError("fetcher_down", 503); }
    const len = +(r.headers.get("content-length") || 0);
    if (len > MAX_FETCHER) throw new YTError("too_large", 502);
    let j; try { j = JSON.parse(await r.text()); } catch (e) { throw new YTError("fetcher_down", 503); }
    if (r.status === 503 && j.error === "busy") throw new YTError("busy", 503);
    if (r.status >= 500 || r.status === 401 || r.status === 404 && !j.status) throw new YTError("fetcher_down", 503);
    return j;
  };
  const started = Date.now();
  let j = await ask("/jobs", { method: "POST", body: JSON.stringify({ url: video.url, track: video.track || "" }) });
  while ((j.status === "queued" || j.status === "working") && Date.now() - started < WAIT_MS) {
    await new Promise((res) => setTimeout(res, 900));
    if (!JOB.test(j.id || "")) throw new YTError("fetcher_down", 503);
    j = await ask("/jobs/" + j.id, { method: "GET" });
  }
  if (j.status === "error") throw new YTError(String(j.error || "youtube").slice(0, 30), FINAL.has(j.error) ? 422 : 502);
  if (j.status !== "done") return { pending: true, stage: String(j.stage || "info").slice(0, 20), progress: Math.max(0, Math.min(1, +j.progress || 0)),
                                    position: Math.max(0, Math.min(99, +j.position || 0)), eta: Math.max(0, Math.min(86400, +j.eta || 0)) };
  return checkedResult(j.result, video);
}
/** The fetcher's answer, kept to the fields and sizes the page uses (it is a machine on the internet too). */
export function checkedResult(r, video) {
  if (!r || !Array.isArray(r.segments)) throw new YTError("youtube", 502);
  const str = (v, n) => String(v == null ? "" : v).slice(0, n);
  const segments = [];
  for (const s of r.segments) {
    if (!Array.isArray(s) || segments.length >= 60000) continue;
    const t = Math.max(0, Math.min(Math.round(+s[0] || 0), 864e5)), text = str(s[1], 2000).replace(/\s+/g, " ").trim();
    if (text) segments.push([t, text]);
  }
  if (!segments.length) throw new YTError("no_captions", 404);
  const tracks = (Array.isArray(r.tracks) ? r.tracks : []).slice(0, 200)
    .filter((t) => t && TRACK.test(String(t.key)))
    .map((t) => ({ key: String(t.key), code: str(t.code, 24), name: str(t.name, 80), auto: !!t.auto, ...(t.whisper ? { whisper: true } : {}) }));
  const thumb = /^data:image\/jpeg;base64,[A-Za-z0-9+/=]{100,300000}$/.test(r.thumbnail || "") ? r.thumbnail : "";
  return { id: video.id || "", platform: video.platform, url: video.url, title: str(r.title, 300), channel: str(r.channel, 200),
           seconds: Math.max(0, Math.min(Math.round(+r.seconds || 0), 1e6)), thumbnail: thumb, transcribed: !!r.transcribed,
           track: TRACK.test(String(r.track)) ? String(r.track) : (tracks[0] || {}).key || ".und", tracks, segments };
}

/* ---------------------------------------------------------------- 3. Invidious */
const PINNED = ["https://yt.chocolatemoo53.com"];       // answered Cloudflare's servers on 01/12/2026
let known = { at: 0, list: PINNED };
const HOST = /^(?=.{4,100}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/;
/** Only plain https addresses on a domain name (never an IP, a port or a path): the list comes from a third party (SSRF). */
export function instanceOk(uri) {
  let u; try { u = new URL(uri); } catch (e) { return null; }
  if (u.protocol !== "https:" || u.port || u.username || u.password || (u.pathname !== "/" && u.pathname !== "") || u.search) return null;
  const h = u.hostname.toLowerCase();
  if (!HOST.test(h) || /\.(onion|i2p|ygg|local|internal|localhost)$/.test(h)) return null;
  return "https://" + h;
}
export function pickInstances(json) {
  const out = [];
  for (const row of Array.isArray(json) ? json : []) {
    const i = row && row[1];
    if (!i || i.type !== "https" || i.api !== true) continue;
    const u = instanceOk(i.uri);
    if (u && !out.includes(u)) out.push(u);
  }
  return out;
}
async function instances() {
  if (Date.now() - known.at < 3600000) return known.list;
  try {
    const j = JSON.parse(await get("https://api.invidious.io/instances.json?sort_by=health", { headers: { accept: "application/json" } }, MAX_LIST));
    known = { at: Date.now(), list: [...new Set([...pickInstances(j), ...PINNED])].slice(0, 6) };
  } catch (e) { known = { at: Date.now() - 3000000, list: known.list }; }
  return known.list;
}
const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const unescape = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] === "#") { const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : +e.slice(1); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ""; }
  return ENT[e.toLowerCase()] ?? m;
});
const ms = (t) => { const p = t.split(":").map(Number); return Math.round((p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1]) * 1000); };
/** WebVTT as [[startMs, text], ...]; YouTube's "rolling" automatic captions keep only their new words. */
export function parseVtt(vtt) {
  const out = []; let prev = [];
  for (const block of String(vtt).replace(/\r/g, "").split(/\n{2,}/)) {
    const lines = block.split("\n");
    const i = lines.findIndex((l) => l.includes("-->"));
    if (i < 0) continue;
    const m = lines[i].match(/^\s*((?:\d+:)?\d{1,2}:\d{2}\.\d{3})\s+-->\s+((?:\d+:)?\d{1,2}:\d{2}\.\d{3})/);
    if (!m) continue;
    const start = ms(m[1]), end = ms(m[2]);
    const text = lines.slice(i + 1).map((l) => unescape(l.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim()).filter(Boolean);
    if (end - start < 50 || !text.length) continue;
    const fresh = text.filter((l) => !prev.includes(l));
    prev = text;
    const line = fresh.join(" ").trim();
    if (!line || (out.length && out[out.length - 1][1] === line)) continue;
    out.push([start, line]);
  }
  return out.sort((a, b) => a[0] - b[0]);
}
export function invidiousTracks(j, id) {
  const out = [];
  for (const c of (j && Array.isArray(j.captions) ? j.captions : [])) {
    if (!c || typeof c.languageCode !== "string" || typeof c.label !== "string" || typeof c.url !== "string") continue;
    if (!c.url.startsWith(`/api/v1/captions/${id}?label=`) || c.url.length > 300) continue;
    const auto = /auto-generated/i.test(c.label);
    const key = (auto ? "a." : ".") + c.languageCode;
    if (!TRACK.test(key) || out.some((t) => t.key === key)) continue;
    out.push({ key, code: c.languageCode, name: c.label.slice(0, 80), auto, url: c.url });
  }
  return out;
}
async function oembed(id) {
  let r;
  try { r = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent("https://www.youtube.com/watch?v=" + id)}`, { redirect: "manual", signal: AbortSignal.timeout(8000) }); }
  catch (e) { return {}; }
  if (r.status === 400 || r.status === 404) throw new YTError("unavailable", 404);
  if (r.status === 401 || r.status === 403) return { restricted: true };
  if (!r.ok) return {};
  try { const j = JSON.parse(await r.text()); return { title: String(j.title || "").slice(0, 300), channel: String(j.author_name || "").slice(0, 200) }; } catch (e) { return {}; }
}
async function fromInvidious(video) {
  const id = video.id, key = video.track;
  const meta = oembed(id).catch((e) => ({ error: e }));
  let last = new YTError("youtube", 502);
  for (const base of await instances()) {
    try {
      const head = { "user-agent": "Mozilla/5.0 (compatible; Quickscri.pt)", accept: "application/json" };
      let list = null;
      for (let attempt = 0; attempt < 2 && !list; attempt++) {
        try { list = JSON.parse(await get(`${base}/api/v1/captions/${id}`, { headers: head }, MAX_LIST)); }
        catch (e) { last = e instanceof YTError ? e : new YTError("youtube", 502); if (!attempt) await new Promise((r) => setTimeout(r, 400)); }
      }
      if (!list) continue;
      const tracks = invidiousTracks(list, id);
      const m = await meta;
      if (m.error) throw m.error;
      if (!tracks.length) { last = new YTError(m.restricted ? "private" : "youtube", m.restricted ? 403 : 502); if (m.restricted) throw last; continue; }
      const first = (key && tracks.find((t) => t.key === key)) || defaultTrack(tracks);
      const rest = tracks.filter((t) => t !== first);
      const order = [first, ...rest.filter((t) => t.code.split("-")[0] === first.code.split("-")[0]), ...rest.filter((t) => t.code.split("-")[0] !== first.code.split("-")[0])].slice(0, 3);
      const bad = new Set(); let track = null, segments = [];
      for (const t of order) {
        try { segments = parseVtt(await get(base + t.url, { headers: { ...head, accept: "text/vtt" } }, MAX_VTT)); } catch (e) { segments = []; }
        if (segments.length) { track = t; break; }
        bad.add(t.key);
      }
      if (!track) { last = new YTError("youtube", 502); continue; }
      return { id, platform: "youtube", url: video.url, title: m.title || "", channel: m.channel || "", seconds: Math.round(segments[segments.length - 1][0] / 1000) + 5,
               thumbnail: "", transcribed: false, track: track.key,
               tracks: tracks.filter((t) => !bad.has(t.key)).map(({ key, code, name, auto }) => ({ key, code, name, auto })), segments };
    } catch (e) {
      if (e instanceof YTError && FINAL.has(e.code)) throw e;
      last = e instanceof YTError ? e : new YTError("youtube", 502);
    }
  }
  const m = await meta;
  if (m.error) throw m.error;
  throw last;
}

/* ---------------------------------------------------------------- the chain */
export const DEFAULT_SOURCES = "fetcher,youtube,invidious";
/** video: { platform, url, id (YouTube only), track, hl }. Returns a transcript, or { pending, … } from the fetcher. */
export async function transcript(env, video) {
  const yt = video.platform === "youtube" && ID.test(video.id || "");
  const whisper = String(video.track || "").startsWith("w.");
  const order = String((env && env.SOURCES) || DEFAULT_SOURCES).split(",").map((s) => s.trim());
  let last = null;
  for (const s of order) {
    try {
      if (s === "fetcher") { const r = await fromFetcher(env || {}, video); if (r) return r; continue; }
      if (!yt || whisper) continue;                                       // the other sources are YouTube subtitles only
      if (s === "youtube") { const r = await fromPlayer(await player(video.id, video.hl || "en"), video.track); return { ...r, platform: "youtube", url: video.url, thumbnail: "", transcribed: false }; }
      if (s === "invidious") return await fromInvidious(video);
    } catch (e) {
      const err = e instanceof YTError ? e : new YTError("youtube", 502);
      if (FINAL.has(err.code)) throw err;
      if (!last || last.code === "fetcher_down" || last.code === "blocked") last = err;
    }
  }
  if (last && last.code === "busy") throw last;
  throw new YTError(yt ? "youtube_busy" : (last && last.code === "fetcher_down" ? "fetcher_down" : (last ? last.code : "youtube")), 503);
}
