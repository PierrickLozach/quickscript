/* Quickscri.pt - where a transcript comes from. YouTube refuses data-centre servers ("Sign in to
 * confirm you're not a bot"): Cloudflare's, Google's and the others, whatever the request looks like.
 * Only one step is refused: asking for the video's subtitle tracks. The subtitle files themselves,
 * at the signed addresses YouTube gives, are served to any server. So the sources, in order:
 *
 *   1. youtube   YouTube directly. Free; works whenever YouTube does not block the server.
 *   2. relay     The relay (tools/relay/), run on a home connection (a NAS or a Mac) and reached
 *                through a Cloudflare Tunnel: it only asks YouTube for the subtitle tracks (one small
 *                request per new video); the Worker then downloads the subtitles itself. Used when
 *                RELAY_URL and RELAY_TOKEN are set (wrangler secret put).
 *   3. invidious Public Invidious servers (open-source YouTube front-ends), listed by api.invidious.io:
 *                their subtitle API. Free, run by volunteers, may be slow or gone.
 *
 * SOURCES (a Worker variable) sets the order, e.g. "youtube,relay,invidious". A video error that is
 * certain (removed, private, age-restricted, no subtitles) stops the chain at once. */
import { ID, YTError, get, readPlayer, player, fromPlayer, defaultTrack } from "./youtube.js";

const TRACK = /^a?\.[A-Za-z0-9-]{1,20}$/;
const MAX_LIST = 256 * 1024, MAX_VTT = 12 * 1024 * 1024, MAX_RELAY = 4 * 1024 * 1024;
const FINAL = new Set(["unavailable", "private", "age", "live", "no_captions", "invalid"]);

/* ---------------------------------------------------------------- 2. the relay */
export function relayUrl(raw, id) {
  let u;
  try { u = new URL(raw); } catch (e) { return null; }
  const local = /^(127\.0\.0\.1|localhost)$/.test(u.hostname);
  if (u.username || u.password || (u.protocol !== "https:" && !(local && u.protocol === "http:"))) return null;
  u.pathname = u.pathname.replace(/\/$/, "") + "/player"; u.search = ""; u.hash = "";
  u.searchParams.set("v", id);
  return u.toString();
}
async function fromRelay(env, id, key) {
  if (!env.RELAY_URL || !env.RELAY_TOKEN) return null;                 // not set up: skip
  const url = relayUrl(env.RELAY_URL, id);
  if (!url) throw new YTError("youtube", 502);
  const txt = await get(url, { headers: { authorization: `Bearer ${env.RELAY_TOKEN}` } }, MAX_RELAY);
  let p; try { p = JSON.parse(txt); } catch (e) { throw new YTError("youtube", 502); }
  const r = readPlayer(p, id);
  if (r.error) throw r.error;
  return fromPlayer(r, key);        // the subtitle addresses are YouTube's own: checked and fetched by the Worker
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
    const found = pickInstances(j);
    known = { at: Date.now(), list: [...new Set([...found, ...PINNED])].slice(0, 6) };
  } catch (e) { known = { at: Date.now() - 3000000, list: known.list }; }      // try the list again in 10 minutes
  return known.list;
}

const ENT = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
const unescape = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
  if (e[0] === "#") { const n = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : +e.slice(1); return n > 0 && n < 0x110000 ? String.fromCodePoint(n) : ""; }
  return ENT[e.toLowerCase()] ?? m;
});
const ms = (t) => { const p = t.split(":").map(Number); return Math.round((p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1]) * 1000); };

/** WebVTT subtitles as [[startMs, text], ...]. YouTube's automatic subtitles "roll": each cue repeats
 * the previous line before adding a new one, with 10 ms cues in between; only the new words are kept. */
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
    if (!line) continue;
    if (out.length && out[out.length - 1][1] === line) continue;
    out.push([start, line]);
  }
  return out.sort((a, b) => a[0] - b[0]);
}

/** Invidious's list of tracks, as the page's tracks (auto = "(auto-generated)" in its English label). */
export function invidiousTracks(j, id) {
  const out = [];
  for (const c of (j && Array.isArray(j.captions) ? j.captions : [])) {
    if (!c || typeof c.languageCode !== "string" || typeof c.label !== "string" || typeof c.url !== "string") continue;
    // only this video's subtitle address on the same server
    if (!c.url.startsWith(`/api/v1/captions/${id}?label=`) || c.url.length > 300) continue;
    const auto = /auto-generated/i.test(c.label);
    const key = (auto ? "a." : ".") + c.languageCode;
    if (!TRACK.test(key) || out.some((t) => t.key === key)) continue;
    out.push({ key, code: c.languageCode, name: c.label.slice(0, 80), auto, url: c.url });
  }
  return out;
}

/** Title and channel from YouTube's oEmbed, which answers any server; tells removed and private videos apart too. */
async function oembed(id) {
  let r;
  try { r = await fetch(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent("https://www.youtube.com/watch?v=" + id)}`, { redirect: "manual", signal: AbortSignal.timeout(8000) }); }
  catch (e) { return {}; }
  if (r.status === 400 || r.status === 404) throw new YTError("unavailable", 404);
  if (r.status === 401 || r.status === 403) return { restricted: true };
  if (!r.ok) return {};
  try { const j = JSON.parse(await r.text()); return { title: String(j.title || "").slice(0, 300), channel: String(j.author_name || "").slice(0, 200) }; } catch (e) { return {}; }
}

async function fromInvidious(id, key) {
  // asked at the same time as the subtitles; never left as an unhandled rejection
  const meta = oembed(id).catch((e) => ({ error: e }));
  let last = new YTError("youtube", 502);
  for (const base of await instances()) {
    try {
      const head = { "user-agent": "Mozilla/5.0 (compatible; Quickscri.pt)", accept: "application/json" };
      let list;
      // volunteers' servers have bad moments: one more try after a short pause
      for (let attempt = 0; attempt < 2 && !list; attempt++) {
        try { list = JSON.parse(await get(`${base}/api/v1/captions/${id}`, { headers: head }, MAX_LIST)); }
        catch (e) { last = e instanceof YTError ? e : new YTError("youtube", 502); if (!attempt) await new Promise((r) => setTimeout(r, 400)); }
      }
      if (!list) continue;
      const tracks = invidiousTracks(list, id);
      const m = await meta;
      if (m.error) throw m.error;
      if (!tracks.length) throw new YTError(m.restricted ? "private" : "no_captions", m.restricted ? 403 : 404);
      // a server may list a track it cannot serve (seen: a typed track answering 404): try the next
      // one in order of preference, and leave out of the list the tracks that failed
      const first = (key && tracks.find((t) => t.key === key)) || defaultTrack(tracks);
      const rest = tracks.filter((t) => t !== first);
      const order = [first, ...rest.filter((t) => t.code.split("-")[0] === first.code.split("-")[0]), ...rest.filter((t) => t.code.split("-")[0] !== first.code.split("-")[0])].slice(0, 3);
      const bad = new Set();
      let track = null, segments = [];
      for (const t of order) {
        try { segments = parseVtt(await get(base + t.url, { headers: { ...head, accept: "text/vtt" } }, MAX_VTT)); } catch (e) { segments = []; }
        if (segments.length) { track = t; break; }
        bad.add(t.key);
      }
      if (!track) { last = new YTError("youtube", 502); continue; }
      return { id, title: m.title || "", channel: m.channel || "", seconds: Math.round(segments[segments.length - 1][0] / 1000) + 5, track: track.key,
               tracks: tracks.filter((t) => !bad.has(t.key)).map(({ key, code, name, auto }) => ({ key, code, name, auto })), segments };
    } catch (e) {
      if (e instanceof YTError && FINAL.has(e.code)) throw e;
      last = e instanceof YTError ? e : new YTError("youtube", 502);
    }
  }
  const m = await meta;
  if (m.error) throw m.error;                                     // a removed video says so
  throw last;
}

/* ---------------------------------------------------------------- the chain */
export const DEFAULT_SOURCES = "youtube,relay,invidious";
export async function transcript(env, id, key, hl) {
  if (!ID.test(id)) throw new YTError("invalid", 400);
  const order = String((env && env.SOURCES) || DEFAULT_SOURCES).split(",").map((s) => s.trim());
  let last = null;
  for (const s of order) {
    try {
      if (s === "youtube") return await fromPlayer(await player(id, hl), key);
      if (s === "relay") { const r = await fromRelay(env || {}, id, key); if (r) return r; continue; }
      if (s === "invidious") return await fromInvidious(id, key);
    } catch (e) {
      const err = e instanceof YTError ? e : new YTError("youtube", 502);
      if (FINAL.has(err.code)) throw err;
      last = err;
    }
  }
  // every source failed: "YouTube is limiting requests" rather than an internal code
  throw last && last.code !== "blocked" ? last : new YTError("youtube_busy", 503);
}
