/* Quickscri.pt - reading a video's subtitles from YouTube itself (sources.js decides which source is used).
 *
 * Only three kinds of address are ever fetched, all built here from a checked video id:
 *   https://www.youtube.com/youtubei/v1/player   (the apps' player API: title, length, subtitle tracks)
 *   https://www.youtube.com/watch?v=<id>         (fallback: the same data inside the watch page)
 *   https://www.youtube.com/api/timedtext?...    (the subtitles, from an address YouTube returned,
 *                                                 checked again before it is fetched)
 * No redirect is followed, every answer is size-capped and timed out (OWASP A01 SSRF, A06). */

export const ID = /^[A-Za-z0-9_-]{11}$/;
const TRACK = /^a?\.[A-Za-z0-9-]{1,20}$/;
const MAX_PLAYER = 4 * 1024 * 1024;      // JSON answer of the player API
const MAX_WATCH = 6 * 1024 * 1024;       // the watch page (about 1.5 MB)
const MAX_CAPTIONS = 12 * 1024 * 1024;   // a 10-hour video's subtitles are about 5 MB
const TIMEOUT = 10000;

export class YTError extends Error {
  constructor(code, status = 422) { super(code); this.code = code; this.status = status; }
}

/** A video id from anything people paste: a watch, youtu.be, shorts, live, embed or music link, or the id itself. */
export function parseId(input) {
  const s = String(input || "").trim();
  if (ID.test(s)) return s;
  let u;
  try { u = new URL(/^[a-z]+:\/\//i.test(s) ? s : "https://" + s); } catch (e) { return null; }
  const host = u.hostname.toLowerCase().replace(/^(www|m|music|gaming)\./, "");
  let id = null;
  if (host === "youtu.be") id = u.pathname.split("/")[1];
  else if (host === "youtube.com" || host === "youtube-nocookie.com" || /^(quickscri\.pt|localhost|127\.0\.0\.1|[a-z0-9-]+\.workers\.dev)$/.test(host)) {
    id = u.searchParams.get("v");
    const m = u.pathname.match(/^\/(shorts|live|embed|v|e)\/([^/?#]+)/);
    if (!id && m) id = m[2];
  }
  return id && ID.test(id) ? id : null;
}

async function capped(resp, max) {
  const len = +(resp.headers.get("content-length") || 0);
  if (len > max) throw new YTError("too_large", 502);
  const reader = resp.body.getReader();
  const parts = []; let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    n += value.byteLength;
    if (n > max) { reader.cancel().catch(() => {}); throw new YTError("too_large", 502); }
    parts.push(value);
  }
  const all = new Uint8Array(n); let o = 0;
  for (const p of parts) { all.set(p, o); o += p.byteLength; }
  return new TextDecoder().decode(all);
}

export async function get(url, init, max) {
  let r;
  try { r = await fetch(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT) }); }
  catch (e) { throw new YTError("youtube", 502); }
  if (r.status === 429) throw new YTError("youtube_busy", 503);
  if (r.status < 200 || r.status >= 300) throw new YTError("youtube", 502);
  return capped(r, max);
}

const CLIENTS = [
  { name: "ANDROID", ua: "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip",
    client: { clientName: "ANDROID", clientVersion: "20.10.38", androidSdkVersion: 34, osName: "Android", osVersion: "14" } },
  { name: "IOS", ua: "com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
    client: { clientName: "IOS", clientVersion: "20.10.4", deviceMake: "Apple", deviceModel: "iPhone16,2", osName: "iPhone", osVersion: "18.3.2.22D82" } },
];

async function playerFromApi(id, hl, c) {
  const body = JSON.stringify({ context: { client: { ...c.client, hl, gl: "US" } }, videoId: id, contentCheckOk: true, racyCheckOk: true });
  const txt = await get("https://www.youtube.com/youtubei/v1/player?prettyPrint=false",
    { method: "POST", headers: { "content-type": "application/json", "user-agent": c.ua, "accept-language": hl }, body }, MAX_PLAYER);
  return JSON.parse(txt);
}

async function playerFromWatchPage(id, hl) {
  const page = await get(`https://www.youtube.com/watch?v=${id}&hl=${hl}&bpctr=9999999999&has_verified=1`, {
    headers: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
               "accept-language": hl, cookie: "CONSENT=YES+1" } }, MAX_WATCH);
  const i = page.indexOf("ytInitialPlayerResponse = {");
  if (i < 0) throw new YTError("youtube", 502);
  // the JSON object that follows: count braces outside strings
  let s = page.indexOf("{", i), depth = 0, inStr = false, esc = false, end = -1;
  for (let k = s; k < page.length; k++) {
    const ch = page[k];
    if (inStr) { if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) { end = k + 1; break; }
  }
  if (end < 0) throw new YTError("youtube", 502);
  return JSON.parse(page.slice(s, end));
}

const textOf = (n) => (n && (n.simpleText || (n.runs || []).map((r) => r.text).join(""))) || "";

/** A player answer (from YouTube or from the relay) as title, channel, length and tracks; or the error it means. */
export function readPlayer(p, id) {
  const st = (p && p.playabilityStatus) || {};
  const tracks = (p?.captions?.playerCaptionsTracklistRenderer?.captionTracks || [])
    .filter((t) => t && typeof t.baseUrl === "string" && typeof t.languageCode === "string")
    .map((t) => ({ key: (t.kind === "asr" ? "a." : ".") + t.languageCode, code: t.languageCode, name: textOf(t.name) || t.languageCode,
                   auto: t.kind === "asr", url: t.baseUrl }))
    .filter((t) => TRACK.test(t.key));
  const d = (p && p.videoDetails) || {};
  if (st.status === "OK" || tracks.length) {
    if (d.videoId && d.videoId !== id) return { error: new YTError("youtube", 502) };
    return { id, title: String(d.title || "").slice(0, 300), channel: String(d.author || "").slice(0, 200),
             seconds: Math.max(0, Math.min(+d.lengthSeconds || 0, 1e6)), live: !!d.isLiveContent && !+d.lengthSeconds, tracks };
  }
  if (st.status === "ERROR") return { error: new YTError("unavailable", 404), final: true };
  // "Sign in to confirm you're not a bot": YouTube refuses this server, not the video
  if (st.status === "LOGIN_REQUIRED" && /bot/i.test(st.reason || "")) return { error: new YTError("blocked", 503), blocked: true };
  if (st.status === "LOGIN_REQUIRED") return { error: new YTError(/age|inappropriate/i.test(st.reason || "") ? "age" : "private", 403), final: true };
  if (st.status === "LIVE_STREAM_OFFLINE") return { error: new YTError("live", 422), final: true };
  return { error: new YTError("youtube", 502) };
}

/** From YouTube directly: the apps' API, then the watch page. Stops at the first "not a bot" answer:
 * YouTube refuses the whole server then, so the other attempts would only waste time. */
export async function player(id, hl = "en") {
  if (!ID.test(id)) throw new YTError("invalid", 400);
  let last = null;
  for (const attempt of [...CLIENTS.map((c) => () => playerFromApi(id, hl, c)), () => playerFromWatchPage(id, hl)]) {
    let p;
    try { p = await attempt(); } catch (e) { last = e instanceof YTError ? e : new YTError("youtube", 502); continue; }
    const r = readPlayer(p, id);
    if (!r.error) return r;
    if (r.final || r.blocked) throw r.error;
    last = r.error;
  }
  throw last || new YTError("youtube", 502);
}

/** The track people most likely want: the video's own language, typed subtitles before automatic ones. */
export function defaultTrack(tracks) {
  if (!tracks.length) return null;
  const asr = tracks.find((t) => t.auto);
  if (asr) {
    const base = asr.code.split("-")[0];
    return tracks.find((t) => !t.auto && t.code.split("-")[0] === base) || asr;
  }
  return tracks.find((t) => !t.auto && /^en/.test(t.code)) || tracks[0];
}

export function checkedCaptionUrl(raw) {
  let u;
  try { u = new URL(raw, "https://www.youtube.com"); } catch (e) { throw new YTError("youtube", 502); }
  if (u.protocol !== "https:" || u.hostname !== "www.youtube.com" || u.pathname !== "/api/timedtext" || u.port || u.username) throw new YTError("youtube", 502);
  u.searchParams.set("fmt", "json3");
  return u.toString();
}

/** The subtitles of one track as [[startMs, text], ...], in order, empty lines dropped. */
export async function captions(track) {
  // (YouTube serves these signed addresses to any server, Cloudflare's included)
  const txt = await get(checkedCaptionUrl(track.url), { headers: { "user-agent": "Mozilla/5.0", "accept-language": "en" } }, MAX_CAPTIONS);
  if (!txt.trim()) throw new YTError("youtube", 502);
  let j;
  try { j = JSON.parse(txt); } catch (e) { throw new YTError("youtube", 502); }
  const out = [];
  for (const ev of j.events || []) {
    if (!ev || !Array.isArray(ev.segs)) continue;
    const text = ev.segs.map((s) => (s && typeof s.utf8 === "string" ? s.utf8 : "")).join("").replace(/\s+/g, " ").trim();
    if (!text) continue;
    const t = Math.max(0, Math.round(+ev.tStartMs || 0));
    const prev = out[out.length - 1];
    if (prev && prev[1] === text) continue;            // repeated line
    out.push([t, text]);
  }
  out.sort((a, b) => a[0] - b[0]);
  return out;
}

/** One video's details and one track's lines, from a player answer whose caption addresses are YouTube's. */
export async function fromPlayer(p, key) {
  if (!p.tracks.length) throw new YTError(p.live ? "live" : "no_captions", 404);
  const track = (key && p.tracks.find((t) => t.key === key)) || defaultTrack(p.tracks);
  const segments = await captions(track);
  if (!segments.length) throw new YTError("no_captions", 404);
  return { id: p.id, title: p.title, channel: p.channel, seconds: p.seconds, track: track.key,
           tracks: p.tracks.map(({ key, code, name, auto }) => ({ key, code, name: name.slice(0, 80), auto })), segments };
}
