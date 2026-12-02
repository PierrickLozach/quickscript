#!/usr/bin/env node
/* Quickscri.pt fetcher - runs on a home connection (a Mac, a Synology NAS…), where video sites do not
 * refuse requests the way they refuse data-centre servers. The Worker sends it a video link; it
 * answers with the transcript:
 *
 *   1. the video's own subtitles when there are some (typed first, then automatic ones in the
 *      original language), read with yt-dlp, which supports YouTube and the other sites of
 *      platforms.mjs;
 *   2. otherwise the audio, transcribed on this machine with Whisper (whisper.cpp), free.
 *
 * Jobs run in the background: POST /jobs starts one (or returns the one already running or done for
 * that link), GET /jobs/<id> says where it is. Results are kept on disk for 7 days.
 *
 *   FETCHER_TOKEN=<32+ random characters> node fetcher.mjs
 *
 * Needs yt-dlp (with deno for YouTube), ffmpeg, whisper-cli and a ggml Whisper model (README.md).
 * Reached from Cloudflare through a Cloudflare Tunnel: no port is opened on the router.
 *
 * Safety: one bearer token (compared in constant time); only links of the listed sites, and yt-dlp
 * runs without its generic extractor and without any configuration file, so it cannot be pointed at
 * another address; programs run without a shell, with fixed arguments, timeouts and size caps; audio
 * is deleted as soon as it is transcribed; nothing about visitors reaches this machine (only links). */
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import net from "node:net";
import dnsp from "node:dns/promises";
import { platformOf } from "./platforms.mjs";
import { parseSubs, parseWhisper, cleanSpeech } from "./subs.mjs";

const env = process.env;
const TOKEN = env.FETCHER_TOKEN || "";
delete process.env.FETCHER_TOKEN;          // never passed on to yt-dlp, ffmpeg or deno (see childEnv)
/** What child programs see: no secret, only what they need (paths, proxy, temporary folder). A bug in
 * yt-dlp, ffmpeg or deno that reads its own environment finds nothing worth stealing. */
const CHILD_KEYS = ["PATH", "HOME", "TMPDIR", "LANG", "LC_ALL", "TZ", "XDG_CACHE_HOME", "DENO_DIR", "DENO_NO_UPDATE_CHECK",
  "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy", "NO_PROXY", "no_proxy", "SSL_CERT_FILE"];
export const childEnv = () => Object.fromEntries([...CHILD_KEYS.filter((k) => env[k] != null).map((k) => [k, env[k]]), ["PYTHONWARNINGS", "ignore"], ["PYTHONDONTWRITEBYTECODE", "1"]]);
const PORT = +(env.PORT || 8790), HOST = env.HOST || "127.0.0.1";
const DATA = env.FETCHER_DATA || path.join(os.homedir(), ".quickscript");
const MODEL = env.WHISPER_MODEL || path.join(DATA, "models", "ggml-large-v3-turbo-q5_0.bin");
// voice activity detection: Whisper then only hears speech (no "Thank you." invented over music or silence)
const VAD = env.WHISPER_VAD || path.join(DATA, "models", "ggml-silero-v5.1.2.bin");
const BIN = { ytdlp: env.YTDLP || "yt-dlp", ffmpeg: env.FFMPEG || "ffmpeg", whisper: env.WHISPER || "whisper-cli" };
const MAX_AUDIO_SECONDS = +(env.MAX_AUDIO_SECONDS || 4 * 3600);       // longer videos: subtitles only
// speech recognition by the site's Worker (Cloudflare Workers AI, Whisper large-v3-turbo): this machine
// only downloads the audio, so a small NAS is enough. Local whisper.cpp is used when it is not set or fails.
const ASR_URL = /^https:\/\//.test(env.ASR_URL || "") ? env.ASR_URL : "";
const MAX_CACHE_BYTES = +(env.MAX_CACHE_BYTES || 400 * 1024 * 1024);
const CHUNK_SECONDS = 600;
const MAX_AUDIO_BYTES = 600 * 1024 * 1024, MAX_SUBS_BYTES = 20 * 1024 * 1024;
const KEEP_DONE = 7 * 86400e3, KEEP_ERROR = 10 * 60e3;
const PARALLEL_INFO = 3, MAX_QUEUE = 40, MAX_NEW_PER_10_MIN = 120;
const ID = /^[0-9a-f]{24}$/, TRACK = /^[aw]?\.[A-Za-z0-9-]{1,24}$/;
if (TOKEN.length < 32) { console.error("Set FETCHER_TOKEN to a random secret of 32 characters or more (openssl rand -hex 32)."); process.exit(1); }
fs.mkdirSync(path.join(DATA, "cache"), { recursive: true, mode: 0o700 });
fs.mkdirSync(path.join(DATA, "work"), { recursive: true, mode: 0o700 });
const log = (...a) => console.log(new Date().toISOString(), ...a);

/* ---------------------------------------------------------------- running programs */
function dirBytes(dir) {
  let n = 0;
  try { for (const f of fs.readdirSync(dir)) { try { n += fs.statSync(path.join(dir, f)).size; } catch (e) {} } } catch (e) {}
  return n;
}
function run(cmd, args, { timeout = 120e3, max = 64 * 1024 * 1024, onErr, watchDir, maxDirBytes } = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], env: childEnv() });
    let out = [], size = 0, err = "", done = false;
    // a download whose size the site does not announce: stopped when the folder grows past the cap
    const watch = watchDir && setInterval(() => { if (dirBytes(watchDir) > maxDirBytes) { p.kill("SIGKILL"); err += "\nTOO_LARGE"; } }, 1000);
    const finish = (code) => { if (done) return; done = true; clearTimeout(t); if (watch) clearInterval(watch); resolve({ code, out: Buffer.concat(out).toString("utf8"), err }); };
    const t = setTimeout(() => { p.kill("SIGKILL"); err += "\nTIMEOUT"; finish(-1); }, timeout);
    p.stdout.on("data", (d) => { size += d.length; if (size > max) { p.kill("SIGKILL"); err += "\nTOO_LARGE"; } else out.push(d); });
    p.stderr.on("data", (d) => { const s = d.toString(); err = (err + s).slice(-8000); if (onErr) onErr(s); });
    p.on("error", (e) => { err += "\n" + e.message; finish(-1); });
    p.on("close", finish);
  });
}
// no config files, no plugins, no remote code, no generic extractor (it would open any address), and
// through the egress gate when there is one (Docker: the fetcher's network has no other way out)
// YouTube's own JavaScript (its "challenge") is run by deno with no permission at all (no file, network
// or environment access: yt-dlp passes none) and, here, with the JIT compiler off (jitless), which
// removes the part of a JavaScript engine that most engine exploits go through.
const YTDLP_BASE = ["--ignore-config", "--no-plugin-dirs", "--no-remote-components", "--no-playlist", "--use-extractors", "default,-generic", "--socket-timeout", "20",
  "--extractor-args", "youtube-ejs:jitless=true", "--fixup", "never", "--no-exec", "--no-cookies", "--no-mtime",
  ...(env.YTDLP_PROXY ? ["--proxy", env.YTDLP_PROXY] : []),
  "--no-warnings", "--no-progress", "--no-cache-dir", "--restrict-filenames", "--match-filter", "!is_live & !playlist_count"];

/** yt-dlp's error, as one of the page's error codes. */
function errorCode(text) {
  const t = String(text);
  if (/not a bot|confirm you.?re not a bot|HTTP Error 429|rate.?limit/i.test(t)) return "blocked";
  if (/Private video|private|members.?only|This video is only available to|requires (a )?(subscription|payment)|Join this channel/i.test(t)) return "private";
  if (/confirm your age|age.?restricted|inappropriate/i.test(t)) return "age";
  if (/is live|live event|premiere|will begin|is_live|Live stream/i.test(t)) return "live";
  if (/Unsupported URL|No video could be found|no video formats|There.?s no video|Missing "id" field|playlist/i.test(t)) return "unsupported";
  if (/logged.?in|login|log in|cookies|--username/i.test(t)) return "login";
  if (/unavailable|removed|does not exist|not found|404|deleted|terminated|copyright|blocked it in your country|geo/i.test(t)) return "unavailable";
  if (/TIMEOUT|timed out/i.test(t)) return "timeout";
  return "youtube";
}

/* ---------------------------------------------------------------- jobs */
const jobs = new Map();           // id -> job
const queue = [];                 // jobs waiting for an info/subtitle slot
const audioQueue = [];            // jobs waiting for the transcriber (one at a time)
let infoRunning = 0, audioRunning = false, recent = [];

const jobId = (url, track) => crypto.createHash("sha256").update(url + "\n" + (track || "")).digest("hex").slice(0, 24);
const cacheFile = (id) => path.join(DATA, "cache", id + ".json");
function publicJob(j) {
  const o = { id: j.id, status: j.status, stage: j.stage, progress: Math.round((j.progress || 0) * 100) / 100 };
  if (j.status === "queued") o.position = Math.max(0, queue.indexOf(j)) + (j.stage === "waiting_audio" ? audioQueue.indexOf(j) : 0);
  if (j.status === "error") o.error = j.error;
  if (j.status === "done") o.result = j.result;
  if (j.eta) o.eta = Math.max(1, Math.round((j.eta - Date.now()) / 1000));
  return o;
}
function finish(j, result) {
  Object.assign(j, { status: "done", stage: "done", progress: 1, result, at: Date.now() });
  // filed under the track actually used as well: asking for that track (the summary does) is then instant
  const ids = [...new Set([j.id, jobId(j.url, result.track)])];
  for (const id of ids) {
    try { fs.writeFileSync(cacheFile(id), JSON.stringify(result), { mode: 0o600 }); } catch (e) {}
    if (id !== j.id && !jobs.has(id)) jobs.set(id, { ...j, id, track: result.track });
  }
}
function fail(j, code) { Object.assign(j, { status: "error", error: code, at: Date.now() }); log("job", j.id, "error", code); }

function pump() {
  while (infoRunning < PARALLEL_INFO && queue.length) {
    const j = queue.shift(); infoRunning++;
    work(j).catch((e) => { log("job", j.id, e.stack || e); fail(j, "youtube"); }).finally(() => { infoRunning--; pump(); });
  }
  if (!audioRunning && audioQueue.length) {
    const j = audioQueue.shift(); audioRunning = true;
    transcribe(j).catch((e) => { log("job", j.id, e.stack || e); fail(j, "youtube"); }).finally(() => { audioRunning = false; pump(); });
  }
}

/** Typed subtitles in each language, and the automatic ones in the video's own language only (YouTube
 * also lists ~150 machine translations of them: "<lang>-orig" is the original). */
function tracksOf(info) {
  const out = [];
  const pick = (list) => { const order = ["json3", "vtt", "srt", "srv3", "ttml"]; return [...(list || [])].filter((f) => f && typeof f.url === "string" && order.includes(f.ext)).sort((a, b) => order.indexOf(a.ext) - order.indexOf(b.ext))[0]; };
  for (const [lang, list] of Object.entries(info.subtitles || {})) {
    if (/live_chat|danmaku|comments/i.test(lang)) continue;
    const f = pick(list); if (!f) continue;
    const key = "." + lang.slice(0, 24); if (!TRACK.test(key)) continue;
    out.push({ key, code: lang, name: String(f.name || lang).slice(0, 80), auto: false, url: f.url, ext: f.ext });
  }
  const auto = info.automatic_captions || {};
  const origs = Object.keys(auto).filter((k) => k.endsWith("-orig"));
  for (const k of origs.length ? origs : (Object.keys(auto).length <= 2 ? Object.keys(auto) : [])) {
    const f = pick(auto[k]); if (!f) continue;
    const code = k.replace(/-orig$/, ""), key = "a." + code.slice(0, 24); if (!TRACK.test(key) || out.some((t) => t.key === key)) continue;
    out.push({ key, code, name: String(f.name || code).replace(/\s*\(Original\)/, "").slice(0, 80), auto: true, url: f.url, ext: f.ext });
  }
  return out;
}
function defaultTrack(tracks, lang) {
  const base = (c) => String(c || "").toLowerCase().split("-")[0];
  const L = base(lang) || (tracks.find((t) => t.auto) || {}).code;
  return tracks.find((t) => !t.auto && base(t.code) === base(L)) || tracks.find((t) => t.auto && base(t.code) === base(L))
    || tracks.find((t) => !t.auto && base(t.code) === "en") || tracks.find((t) => !t.auto) || tracks[0] || null;
}
/** An https address, read with a hard size cap as it streams in (the cap counts decompressed bytes, so
 * a "zip bomb" stops at the cap too). Redirects are followed by hand: 3 at most, https only. */
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
export async function fetchCapped(url, max, { timeout = 30e3, type } = {}) {
  const signal = AbortSignal.timeout(timeout);
  for (let hop = 0; hop < 4; hop++) {
    if (!/^https:\/\//i.test(url || "")) throw new Error("https only");
    const r = await fetch(url, { redirect: "manual", signal, headers: { "user-agent": UA } });
    if (r.status >= 300 && r.status < 400 && r.headers.get("location")) { url = new URL(r.headers.get("location"), url).toString(); continue; }
    if (!r.ok) throw new Error("status " + r.status);
    if (type && !type.test(r.headers.get("content-type") || "")) throw new Error("type");
    if (+(r.headers.get("content-length") || 0) > max) throw new Error("too large");
    const parts = []; let n = 0;
    for await (const c of r.body) { n += c.length; if (n > max) throw new Error("too large"); parts.push(c); }
    return Buffer.concat(parts);
  }
  throw new Error("too many redirects");
}
/** The video's picture as a small JPEG data address: downloaded with a size cap (images only), then
 * decoded by ffmpeg from memory with every protocol but pipe disabled. "" when anything is off. */
async function thumbnailBuf(url) {
  let buf;
  try { buf = await fetchCapped(url, 4e6, { timeout: 15e3, type: /^image\//i }); } catch (e) { return ""; }
  return new Promise((resolve) => {
    const p = spawn(BIN.ffmpeg, ["-nostdin", "-loglevel", "error", "-protocol_whitelist", "pipe", "-f", "image2pipe", "-i", "pipe:0",
      "-frames:v", "1", "-vf", "scale=480:-2", "-q:v", "6", "-threads", "1", "-f", "mjpeg", "pipe:1"], { stdio: ["pipe", "pipe", "ignore"], env: childEnv() });
    const chunks = []; let n = 0;
    const t = setTimeout(() => p.kill("SIGKILL"), 15e3);
    p.stdout.on("data", (d) => { n += d.length; if (n < 200 * 1024) chunks.push(d); else p.kill("SIGKILL"); });
    p.on("close", (code) => { clearTimeout(t); resolve(code === 0 && n && n < 200 * 1024 ? "data:image/jpeg;base64," + Buffer.concat(chunks).toString("base64") : ""); });
    p.on("error", () => { clearTimeout(t); resolve(""); });
    p.stdin.on("error", () => {}); p.stdin.end(buf);
  });
}
/** What a downloaded file really is (ffprobe, local file only). Only plain audio/video containers are
 * accepted: a "media" file that is in fact a playlist (HLS, concat…) could make ffmpeg read other
 * files or addresses. Returns ffmpeg's name for the format, or "". */
const MEDIA = /^(mov|matroska|mp3|ogg|wav|flac|aac|mpegts|flv|asf|webm|m4a|mp4|amr|caf|aiff|opus)$/;
async function mediaFormat(file) {
  const r = await run(env.FFPROBE || "ffprobe", ["-v", "error", "-protocol_whitelist", "file", "-show_entries", "format=format_name", "-of", "default=nw=1:nk=1", file], { timeout: 30e3, max: 4096 });
  const first = (r.out || "").trim().split(",")[0];
  return r.code === 0 && MEDIA.test(first) ? first : "";
}
async function download(url, max) { return (await fetchCapped(url, max)).toString("utf8"); }

async function work(j) {
  j.status = "working"; j.stage = "info";
  const r = await run(BIN.ytdlp, [...YTDLP_BASE, "-J", "--", j.url], { timeout: 90e3, max: 40 * 1024 * 1024 });
  if (r.code !== 0) return fail(j, errorCode(r.err));
  let info; try { info = JSON.parse(r.out); } catch (e) { return fail(j, "youtube"); }
  if (info._type === "playlist" || info.is_live || info.live_status === "is_live" || info.live_status === "is_upcoming") return fail(j, info._type === "playlist" ? "unsupported" : "live");
  const meta = {
    platform: j.platform, url: String(info.webpage_url || j.url).slice(0, 600), vid: String(info.id || "").slice(0, 64),
    title: String(info.title || info.fulltitle || "").slice(0, 300), channel: String(info.uploader || info.channel || info.creator || "").slice(0, 200),
    seconds: Math.max(0, Math.min(Math.round(+info.duration || 0), 1e6)), language: String(info.language || "").slice(0, 16),
    thumbnail: j.platform === "youtube" ? "" : await thumbnailBuf(info.thumbnail),
  };
  j.meta = meta;
  const tracks = tracksOf(info);
  // the visitor asked for the Whisper transcript, or there are no subtitles at all
  const want = j.track && tracks.find((t) => t.key === j.track);
  const first = j.track && j.track.startsWith("w.") ? null : want || defaultTrack(tracks, info.language);
  const order = first ? [first, ...tracks.filter((t) => t !== first && t.code.split("-")[0] === first.code.split("-")[0])].slice(0, 3) : [];
  j.stage = "subtitles";
  for (const t of order) {
    let segs = [];
    try { segs = parseSubs(await download(t.url, MAX_SUBS_BYTES), t.ext); } catch (e) { segs = []; }
    if (!segs.length) segs = await subsWithYtdlp(j, t);           // a site that needs yt-dlp's own request (tokens, cookies)
    if (segs.length) return finish(j, { ...meta, transcribed: false, track: t.key, tracks: listed(tracks, false), segments: segs });
  }
  // no usable subtitles: the audio
  if (!meta.seconds && info.duration == null && !(info.formats || []).some((f) => f.acodec && f.acodec !== "none")) return fail(j, "no_captions");
  if (meta.seconds > MAX_AUDIO_SECONDS) return fail(j, tracks.length ? "youtube" : "too_long");
  j.tracksFound = tracks;
  j.status = "queued"; j.stage = "waiting_audio"; j.progress = 0;
  audioQueue.push(j);
}
const listed = (tracks, withWhisper, wlang) => [...tracks.map(({ key, code, name, auto }) => ({ key, code, name, auto })),
  ...(withWhisper ? [{ key: "w." + (wlang || "auto"), code: wlang || "", name: "", auto: true, whisper: true }] : [])];

async function subsWithYtdlp(j, t) {
  const dir = fs.mkdtempSync(path.join(DATA, "work", "s-"));
  try {
    const lang = t.auto ? t.code + "-orig" : t.code;
    const r = await run(BIN.ytdlp, [...YTDLP_BASE, "--skip-download", t.auto ? "--write-auto-subs" : "--write-subs", "--sub-langs", lang,
      "--sub-format", "json3/vtt/srt/best", "-o", path.join(dir, "s.%(ext)s"), "--", j.url], { timeout: 90e3, watchDir: dir, maxDirBytes: MAX_SUBS_BYTES * 2 });
    if (r.code !== 0) return [];
    for (const f of fs.readdirSync(dir)) {
      const ext = f.split(".").pop();
      const st = fs.statSync(path.join(dir, f));
      if (st.size > MAX_SUBS_BYTES) continue;
      const segs = parseSubs(fs.readFileSync(path.join(dir, f), "utf8"), ext);
      if (segs.length) return segs;
    }
    return [];
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

/** Audio as 10-minute MP3 pieces (16 kHz mono, 32 kb/s: about 2.4 MB each). */
async function chunks(dir, input) {
  const fmt = await mediaFormat(path.join(dir, input));
  if (!fmt) return null;
  const c = await run(BIN.ffmpeg, ["-nostdin", "-loglevel", "error", "-y", "-protocol_whitelist", "file", "-f", fmt, "-i", path.join(dir, input), "-vn", "-threads", "2", "-ac", "1", "-ar", "16000",
    "-c:a", "libmp3lame", "-b:a", "32k", "-f", "segment", "-segment_time", String(CHUNK_SECONDS), "-reset_timestamps", "1", path.join(dir, "c%03d.mp3")], { timeout: 20 * 60e3 });
  if (c.code !== 0) return null;
  return fs.readdirSync(dir).filter((f) => /^c\d{3}\.mp3$/.test(f)).sort();
}
/** One piece transcribed by the Worker: { lang, segs: [[ms, text]] } (times from the piece's start).
 * engine "whisper" (Workers AI, 10-minute pieces, timestamps) or "voxtral" (Bedrock, 30-second pieces, text only). */
async function asrPiece(file, lang, engine = "whisper") {
  const buf = fs.readFileSync(file);
  const u = new URL(ASR_URL); if (lang && lang !== "auto") u.searchParams.set("lang", lang);
  if (engine !== "whisper") u.searchParams.set("engine", engine);
  for (let attempt = 0; attempt < 3; attempt++) {
    let r;
    try { r = await fetch(u, { method: "POST", body: buf, headers: { authorization: `Bearer ${TOKEN}`, "content-type": "audio/mpeg" }, signal: AbortSignal.timeout(180e3) }); }
    catch (e) { if (attempt < 2) { await new Promise((res) => setTimeout(res, 2000 * (attempt + 1))); continue; } throw new Error("asr unreachable"); }
    const j = await r.json().catch(() => ({}));
    if (r.ok && Array.isArray(j.segments)) return { lang: String(j.lang || "").slice(0, 16), segs: j.segments };
    if (r.status === 503 && j.error === "ai_quota") throw Object.assign(new Error("quota"), { quota: true });
    if ((r.status >= 500 || r.status === 429) && attempt < 2) { await new Promise((res) => setTimeout(res, (r.status === 429 ? 15000 : 2000) * (attempt + 1))); continue; }
    throw Object.assign(new Error("asr " + r.status + " " + (j.error || "")), { busy: r.status >= 500 });
  }
}
/** A 10-minute piece through Voxtral: cut (without re-encoding) into 30-second pieces, 4 at a time. */
const VOX_SECONDS = 30;
async function voxtralPiece(dir, file, base, lang) {
  const sub = fs.mkdtempSync(path.join(dir, "v-"));
  try {
    const c = await run(BIN.ffmpeg, ["-nostdin", "-loglevel", "error", "-y", "-protocol_whitelist", "file", "-f", "mp3", "-i", file,
      "-c", "copy", "-f", "segment", "-segment_time", String(VOX_SECONDS), "-reset_timestamps", "1", path.join(sub, "s%03d.mp3")], { timeout: 5 * 60e3 });
    if (c.code !== 0) throw new Error("cannot cut the audio");
    const parts = fs.readdirSync(sub).filter((f) => /^s\d{3}\.mp3$/.test(f)).sort();
    const out = new Array(parts.length);
    let next = 0;
    await Promise.all([0, 1, 2, 3].map(async () => {
      while (next < parts.length) {
        const k = next++;
        const r = await asrPiece(path.join(sub, parts[k]), lang, "voxtral");
        out[k] = r.segs.map(([ms, text]) => [base + k * VOX_SECONDS * 1000 + ms, text]);
      }
    }));
    return out.flat();
  } finally { fs.rmSync(sub, { recursive: true, force: true }); }
}
async function transcribeRemote(j, dir, input, lang) {
  const pieces = await chunks(dir, input);
  if (!pieces || !pieces.length) throw new Error("no audio");
  const all = []; let found = lang !== "auto" ? lang : "";
  let engine = "whisper";
  const start = Date.now();
  for (let i = 0; i < pieces.length; i++) {
    const file = path.join(dir, pieces[i]), base = i * CHUNK_SECONDS * 1000;
    if (engine === "whisper") {
      try {
        const r = await asrPiece(file, found || lang);
        if (!found && r.lang) found = r.lang;          // the same language for every piece of one video
        for (const [ms, text] of r.segs) all.push([ms + base, text]);
      } catch (e) {
        // Whisper's free daily allowance is spent (or it is down): Bedrock's Voxtral for the rest of the video
        if (!e.quota && !e.busy) throw e;
        log("job", j.id, "Whisper unavailable (" + (e.quota ? "daily allowance spent" : "busy") + "): Voxtral on Bedrock for the rest");
        engine = "voxtral";
      }
    }
    if (engine === "voxtral") {
      // the language Whisper found, the one asked for, or the video's own (from the site): Voxtral is told it
      if (!found) { const v = String(j.meta.language || "").toLowerCase().split("-")[0]; if (/^[a-z]{2,3}$/.test(v)) found = v; }
      all.push(...await voxtralPiece(dir, file, base, found));
    }
    j.progress = Math.min(0.99, (i + 1) / pieces.length);
    j.eta = start + (Date.now() - start) / j.progress;
    fs.rmSync(file, { force: true });
  }
  return { lang: found, segments: cleanSpeech(all), engine };
}
async function transcribeLocal(j, dir, input, lang, seconds) {
  if (!fs.existsSync(MODEL)) throw new Error("no local model");
  const wav = path.join(dir, "a.wav");
  const fmt = await mediaFormat(path.join(dir, input));
  if (!fmt) throw new Error("not a media file");
  const c = await run(BIN.ffmpeg, ["-nostdin", "-loglevel", "error", "-y", "-protocol_whitelist", "file", "-f", fmt, "-i", path.join(dir, input), "-vn", "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wav], { timeout: 20 * 60e3 });
  if (c.code !== 0) throw new Error("no audio");
  const start = Date.now();
  const w = await run(BIN.whisper, ["-m", MODEL, "-f", wav, "-l", lang, "-t", String(Math.min(8, os.cpus().length)), "-oj", "-of", path.join(dir, "out"), "-pp", "-np",
    ...(fs.existsSync(VAD) ? ["--vad", "-vm", VAD, "-vt", "0.35"] : [])],
    { timeout: Math.max(10 * 60e3, seconds * 4000), onErr: (s) => {
      const m = [...s.matchAll(/progress\s*=\s*(\d+)%/g)].pop();
      if (m) { j.progress = Math.min(0.99, +m[1] / 100); if (j.progress > 0.04) j.eta = start + (Date.now() - start) / j.progress; }
    } });
  if (w.code !== 0 || !fs.existsSync(path.join(dir, "out.json"))) throw new Error("whisper failed");
  return parseWhisper(fs.readFileSync(path.join(dir, "out.json"), "utf8"));
}

async function transcribe(j) {
  const dir = fs.mkdtempSync(path.join(DATA, "work", "a-"));
  try {
    j.status = "working"; j.stage = "audio"; j.progress = 0;
    const r = await run(BIN.ytdlp, [...YTDLP_BASE, "-f", "bestaudio[filesize<600M]/bestaudio/best[height<=480]/best", "--max-filesize", String(MAX_AUDIO_BYTES),
      "-o", path.join(dir, "in.%(ext)s"), "--", j.url], { timeout: 30 * 60e3, watchDir: dir, maxDirBytes: MAX_AUDIO_BYTES + 32 * 1024 * 1024,
      onErr: (s) => { const m = s.match(/(\d{1,3}(?:\.\d)?)%/); if (m) j.progress = Math.min(0.99, +m[1] / 100); } });
    const input = fs.readdirSync(dir).find((f) => f.startsWith("in.") && !f.endsWith(".part"));
    if (r.code !== 0 || !input) return fail(j, errorCode(r.err));
    j.stage = "transcribing"; j.progress = 0; j.eta = 0;
    const seconds = j.meta.seconds || 0;
    const lang = j.track && j.track.startsWith("w.") && j.track !== "w.auto" ? j.track.slice(2) : "auto";
    const start = Date.now();
    let out = null, how = "";
    if (ASR_URL) {
      try { out = await transcribeRemote(j, dir, input, lang); how = out.engine === "voxtral" ? "Bedrock Voxtral" : "Cloudflare Whisper"; }
      catch (e) { log("job", j.id, "Cloudflare transcription failed:", e.message, fs.existsSync(MODEL) ? "- local fallback" : ""); if (e.quota && !fs.existsSync(MODEL)) return fail(j, "ai_quota"); }
    }
    if (!out) {
      try { j.progress = 0; j.eta = 0; out = await transcribeLocal(j, dir, input, lang, seconds); how = "local"; }
      catch (e) { log("job", j.id, "local transcription failed:", e.message); return fail(j, ASR_URL ? "ai_busy" : "youtube"); }
    }
    if (!out.segments.length) return fail(j, "no_speech");
    const total = seconds || Math.round(out.segments[out.segments.length - 1][0] / 1000) + 5;
    finish(j, { ...j.meta, seconds: total, transcribed: true, track: "w." + (out.lang || "auto"), tracks: listed(j.tracksFound || [], true, out.lang), segments: out.segments });
    log("job", j.id, `transcribed ${total}s of audio in ${Math.round((Date.now() - start) / 1000)}s (${how})`);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

function startJob(url, track) {
  const p = platformOf(url);
  if (!p) return { error: "unsupported", status: 400 };
  if (track && !TRACK.test(track)) return { error: "invalid", status: 400 };
  const id = jobId(p.url, track);
  let j = jobs.get(id);
  if (j && j.status === "error" && Date.now() - j.at > KEEP_ERROR) { jobs.delete(id); j = null; }
  if (!j && fs.existsSync(cacheFile(id))) {
    try {
      const st = fs.statSync(cacheFile(id));
      if (Date.now() - st.mtimeMs < KEEP_DONE) { j = { id, url: p.url, platform: p.key, status: "done", stage: "done", progress: 1, result: JSON.parse(fs.readFileSync(cacheFile(id), "utf8")), at: st.mtimeMs }; jobs.set(id, j); }
    } catch (e) {}
  }
  if (j) return { job: j };
  recent = recent.filter((t) => Date.now() - t < 600e3);
  if (recent.length >= MAX_NEW_PER_10_MIN || queue.length + audioQueue.length >= MAX_QUEUE) return { error: "busy", status: 503 };
  recent.push(Date.now());
  j = { id, url: p.url, platform: p.key, track: track || "", status: "queued", stage: "info", progress: 0, at: Date.now() };
  jobs.set(id, j); queue.push(j); pump();
  return { job: j };
}
// sites change often and yt-dlp follows: in Docker it updates itself once a day (its binary is in /data)
if (env.YTDLP_SELF_UPDATE === "1") {
  const update = () => run("/bin/sh", ["/app/update-ytdlp.sh"], { timeout: 600e3 }).then((r) => log("yt-dlp update:", ((r.out || "") + (r.err || "")).trim().split("\n").pop()));
  setInterval(update, 86400e3).unref();
}
// forget old jobs (the disk keeps finished ones for 7 days)
setInterval(() => {
  for (const [id, j] of jobs) if ((j.status === "done" && Date.now() - j.at > 3600e3) || (j.status === "error" && Date.now() - j.at > KEEP_ERROR)) jobs.delete(id);
  try {
    const dir = path.join(DATA, "cache");
    let files = fs.readdirSync(dir).map((f) => { const p = path.join(dir, f); const st = fs.statSync(p); return { p, at: st.mtimeMs, size: st.size }; });
    for (const f of files) if (Date.now() - f.at > KEEP_DONE) fs.rmSync(f.p, { force: true });
    files = files.filter((f) => Date.now() - f.at <= KEEP_DONE).sort((a, b) => a.at - b.at);
    let total = files.reduce((n, f) => n + f.size, 0);
    while (total > MAX_CACHE_BYTES && files.length) { const f = files.shift(); total -= f.size; fs.rmSync(f.p, { force: true }); }   // the disk cannot be filled
    for (const d of fs.readdirSync(path.join(DATA, "work"))) { const p = path.join(DATA, "work", d); if (Date.now() - fs.statSync(p).mtimeMs > 3 * 3600e3) fs.rmSync(p, { recursive: true, force: true }); }
  } catch (e) {}
}, 600e3).unref();

/* ---------------------------------------------------------------- HTTP */
const tokenOk = (h) => {
  const m = /^Bearer (.+)$/.exec(h || ""); if (!m) return false;
  const a = crypto.createHash("sha256").update(m[1]).digest(), b = crypto.createHash("sha256").update(TOKEN).digest();
  return crypto.timingSafeEqual(a, b);
};
const send = (res, code, body) => {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; frame-ancestors 'none'", "x-frame-options": "DENY", "referrer-policy": "no-referrer" });
  res.end(JSON.stringify(body));
};
function readBody(req, max) {
  return new Promise((resolve) => {
    let n = 0, chunks = [];
    // too large: answer at once (400) and stop reading; the connection is closed after the answer
    req.on("data", (d) => { n += d.length; if (n > max) { req.removeAllListeners("data"); req.pause(); resolve(null); } else chunks.push(d); });
    req.on("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch (e) { resolve(null); } });
    req.on("error", () => resolve(null));
  });
}
// wrong tokens: more than 20 a minute from one address (or 200 in all) and that address waits a minute
const failures = new Map(); let failAll = [];
function throttled(ip) {
  const now = Date.now(), list = (failures.get(ip) || []).filter((t) => now - t < 60e3);
  failAll = failAll.filter((t) => now - t < 60e3);
  return list.length >= 20 || failAll.length >= 200;
}
function failed(ip) {
  const now = Date.now(), list = (failures.get(ip) || []).filter((t) => now - t < 60e3);
  list.push(now); failures.set(ip, list); failAll.push(now);
  if (list.length === 1 || list.length === 20) log("wrong token from", ip, list.length === 20 ? "- throttled for a minute" : "");
  if (failures.size > 5000) failures.clear();
}
const server = http.createServer({ headersTimeout: 10e3, requestTimeout: 15e3, connectionsCheckingInterval: 1000, maxHeaderSize: 16384, keepAliveTimeout: 5e3 }, (req, res) => {
  handle(req, res).catch((e) => { log("request error:", e && e.message); try { if (!res.headersSent) send(res, 500, { error: "server" }); else res.destroy(); } catch (x) {} });
});
async function handle(req, res) {
  let u;
  try { u = new URL(req.url || "/", "http://fetcher"); } catch (e) { return send(res, 400, { error: "invalid" }); }
  let ip = String(req.headers["cf-connecting-ip"] || req.socket.remoteAddress || "?").slice(0, 64);
  if (ip.includes(":")) ip = ip.split(":").slice(0, 4).join(":") + "::/64";      // IPv6: one network = one address
  if (!tokenOk(req.headers.authorization)) {
    if (throttled(ip)) { res.setHeader("retry-after", "60"); return send(res, 429, { error: "rate" }); }
    failed(ip);
    return send(res, 401, { error: "token" });
  }
  if (req.method === "GET" && u.pathname === "/health") return send(res, 200, { ok: true, queue: queue.length, audio: audioQueue.length + (audioRunning ? 1 : 0) });
  if (req.method === "POST" && u.pathname === "/jobs") {
    if (!/^application\/json(;|$)/i.test(req.headers["content-type"] || "")) { res.setHeader("connection", "close"); return send(res, 415, { error: "invalid" }); }
    const b = await readBody(req, 2048);
    if (!b || typeof b.url !== "string") { res.setHeader("connection", "close"); return send(res, 400, { error: "invalid" }); }
    const r = startJob(b.url, typeof b.track === "string" ? b.track : "");
    return r.error ? send(res, r.status, { error: r.error }) : send(res, 200, publicJob(r.job));
  }
  const m = u.pathname.match(/^\/jobs\/([0-9a-f]+)$/);
  if (req.method === "GET" && m && ID.test(m[1])) { const j = jobs.get(m[1]); return j ? send(res, 200, publicJob(j)) : send(res, 404, { error: "not_found" }); }
  send(res, 404, { error: "not_found" });
}
server.maxConnections = 64; server.maxHeadersCount = 50;
server.keepAliveTimeout = 5e3; server.maxRequestsPerSocket = 100;
// a crash would restart the container; still, one unexpected error must not stop the service
process.on("unhandledRejection", (e) => log("unhandled:", e && e.message));
process.on("uncaughtException", (e) => log("uncaught:", e && e.message));
/** In Docker: check at every start that the protections are really in place on this machine, and say
 * so in the log (Container Manager → Container → fetcher → Log). A NAS kernel can silently ignore a
 * setting (Synology's ignores pids_limit, hence the nproc limit): this line shows what holds. */
async function selfCheck() {
  if (!fs.existsSync("/.dockerenv") && env.FETCHER_SELFCHECK !== "1") return;
  const ok = [], bad = [];
  const add = (cond, name) => (cond ? ok : bad).push(name);
  let st = ""; try { st = fs.readFileSync("/proc/self/status", "utf8"); } catch (e) {}
  add(process.getuid() !== 0, "non-root");
  add(/CapEff:\s+0{16}/.test(st) && /CapBnd:\s+0{16}/.test(st), "no capabilities");
  add(/NoNewPrivs:\s+1/.test(st), "no-new-privileges");
  add(/Seccomp:\s+2/.test(st), "seccomp");
  let wrote = false; try { fs.writeFileSync("/app/.selfcheck", "x"); wrote = true; fs.rmSync("/app/.selfcheck"); } catch (e) {}
  add(!wrote, "read-only system");
  const direct = await new Promise((res) => { const c = net.connect({ host: "1.1.1.1", port: 443, timeout: 3000 }); c.on("connect", () => { c.destroy(); res(true); }); c.on("timeout", () => { c.destroy(); res(false); }); c.on("error", () => res(false)); });
  add(!direct, "no direct internet");
  const lan = await new Promise((res) => { const c = net.connect({ host: "192.168.1.1", port: 80, timeout: 3000 }); c.on("connect", () => { c.destroy(); res(true); }); c.on("timeout", () => { c.destroy(); res(false); }); c.on("error", () => res(false)); });
  add(!lan, "no LAN");
  let resolved = false; try { await dnsp.lookup("example.com"); resolved = true; } catch (e) {}
  add(!resolved, "no outside DNS");
  let lim = ""; try { lim = fs.readFileSync("/proc/self/limits", "utf8"); } catch (e) {}
  const procs = (/Max processes\s+(\d+|unlimited)/.exec(lim) || [])[1] || "?";
  add(procs !== "unlimited" && +procs <= 4096, "process limit " + procs);
  log(bad.length ? `SELF-CHECK WARNING: ${bad.join(", ")} FAILED (ok: ${ok.join(", ")})` : `self-check ok: ${ok.join(", ")}`);
}
if (env.FETCHER_NO_LISTEN !== "1") selfCheck().catch((e) => log("self-check error:", e.message));
if (env.FETCHER_NO_LISTEN !== "1") server.listen(PORT, HOST, () => log(`Quickscri.pt fetcher on http://${HOST}:${PORT} (transcription: ${ASR_URL ? "Cloudflare" : ""}${ASR_URL && fs.existsSync(MODEL) ? ", local fallback" : ""}${!ASR_URL && fs.existsSync(MODEL) ? "local Whisper" : ""}${!ASR_URL && !fs.existsSync(MODEL) ? "NONE: set ASR_URL" : ""})`));
