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
import { platformOf } from "./platforms.mjs";
import { parseSubs, parseWhisper } from "./subs.mjs";

const env = process.env;
const TOKEN = env.FETCHER_TOKEN || "";
const PORT = +(env.PORT || 8790), HOST = env.HOST || "127.0.0.1";
const DATA = env.FETCHER_DATA || path.join(os.homedir(), ".quickscript");
const MODEL = env.WHISPER_MODEL || path.join(DATA, "models", "ggml-large-v3-turbo-q5_0.bin");
// voice activity detection: Whisper then only hears speech (no "Thank you." invented over music or silence)
const VAD = env.WHISPER_VAD || path.join(DATA, "models", "ggml-silero-v5.1.2.bin");
const BIN = { ytdlp: env.YTDLP || "yt-dlp", ffmpeg: env.FFMPEG || "ffmpeg", whisper: env.WHISPER || "whisper-cli" };
const MAX_AUDIO_SECONDS = +(env.MAX_AUDIO_SECONDS || 4 * 3600);       // longer videos: subtitles only
const MAX_AUDIO_BYTES = 600 * 1024 * 1024, MAX_SUBS_BYTES = 20 * 1024 * 1024;
const KEEP_DONE = 7 * 86400e3, KEEP_ERROR = 10 * 60e3;
const PARALLEL_INFO = 3, MAX_QUEUE = 40, MAX_NEW_PER_10_MIN = 120;
const ID = /^[0-9a-f]{24}$/, TRACK = /^[aw]?\.[A-Za-z0-9-]{1,24}$/;
if (TOKEN.length < 32) { console.error("Set FETCHER_TOKEN to a random secret of 32 characters or more (openssl rand -hex 32)."); process.exit(1); }
fs.mkdirSync(path.join(DATA, "cache"), { recursive: true, mode: 0o700 });
fs.mkdirSync(path.join(DATA, "work"), { recursive: true, mode: 0o700 });
const log = (...a) => console.log(new Date().toISOString(), ...a);

/* ---------------------------------------------------------------- running programs */
function run(cmd, args, { timeout = 120e3, max = 64 * 1024 * 1024, onErr } = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, PYTHONWARNINGS: "ignore" } });
    let out = [], size = 0, err = "", done = false;
    const finish = (code) => { if (done) return; done = true; clearTimeout(t); resolve({ code, out: Buffer.concat(out).toString("utf8"), err }); };
    const t = setTimeout(() => { p.kill("SIGKILL"); err += "\nTIMEOUT"; finish(-1); }, timeout);
    p.stdout.on("data", (d) => { size += d.length; if (size > max) { p.kill("SIGKILL"); err += "\nTOO_LARGE"; } else out.push(d); });
    p.stderr.on("data", (d) => { const s = d.toString(); err = (err + s).slice(-8000); if (onErr) onErr(s); });
    p.on("error", (e) => { err += "\n" + e.message; finish(-1); });
    p.on("close", finish);
  });
}
const YTDLP_BASE = ["--ignore-config", "--no-playlist", "--use-extractors", "default,-generic", "--socket-timeout", "20",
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
async function thumbnailBuf(url) {
  if (!/^https:\/\//.test(url || "")) return "";
  return new Promise((resolve) => {
    const p = spawn(BIN.ffmpeg, ["-nostdin", "-loglevel", "error", "-i", url, "-frames:v", "1", "-vf", "scale=480:-2", "-q:v", "6", "-f", "mjpeg", "pipe:1"], { stdio: ["ignore", "pipe", "ignore"] });
    const chunks = []; let n = 0;
    const t = setTimeout(() => p.kill("SIGKILL"), 15e3);
    p.stdout.on("data", (d) => { n += d.length; if (n < 200 * 1024) chunks.push(d); else p.kill("SIGKILL"); });
    p.on("close", (code) => { clearTimeout(t); resolve(code === 0 && n && n < 200 * 1024 ? "data:image/jpeg;base64," + Buffer.concat(chunks).toString("base64") : ""); });
    p.on("error", () => { clearTimeout(t); resolve(""); });
  });
}
async function download(url, max) {
  const r = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(30e3), headers: { "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36" } });
  if (!r.ok) throw new Error("subs " + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > max) throw new Error("subs too large");
  return buf.toString("utf8");
}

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
      "--sub-format", "json3/vtt/srt/best", "-o", path.join(dir, "s.%(ext)s"), "--", j.url], { timeout: 90e3 });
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

async function transcribe(j) {
  const dir = fs.mkdtempSync(path.join(DATA, "work", "a-"));
  try {
    j.status = "working"; j.stage = "audio"; j.progress = 0;
    const r = await run(BIN.ytdlp, [...YTDLP_BASE, "-f", "bestaudio[filesize<600M]/bestaudio/best[height<=480]/best", "--max-filesize", String(MAX_AUDIO_BYTES),
      "-o", path.join(dir, "in.%(ext)s"), "--", j.url], { timeout: 30 * 60e3,
      onErr: (s) => { const m = s.match(/(\d{1,3}(?:\.\d)?)%/); if (m) j.progress = Math.min(0.99, +m[1] / 100); } });
    const input = fs.readdirSync(dir).find((f) => f.startsWith("in.") && !f.endsWith(".part"));
    if (r.code !== 0 || !input) return fail(j, errorCode(r.err));
    j.stage = "transcribing"; j.progress = 0;
    const wav = path.join(dir, "a.wav");
    const c = await run(BIN.ffmpeg, ["-nostdin", "-loglevel", "error", "-y", "-i", path.join(dir, input), "-vn", "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wav], { timeout: 20 * 60e3 });
    fs.rmSync(path.join(dir, input), { force: true });
    if (c.code !== 0) return fail(j, "no_captions");
    const seconds = j.meta.seconds || Math.round(fs.statSync(wav).size / 32000);
    const start = Date.now();
    const lang = j.track && j.track.startsWith("w.") && j.track !== "w.auto" ? j.track.slice(2) : "auto";
    const w = await run(BIN.whisper, ["-m", MODEL, "-f", wav, "-l", lang, "-t", String(Math.min(8, os.cpus().length)), "-oj", "-of", path.join(dir, "out"), "-pp", "-np",
      ...(fs.existsSync(VAD) ? ["--vad", "-vm", VAD, "-vt", "0.35"] : [])],
      { timeout: Math.max(10 * 60e3, seconds * 2000), onErr: (s) => {
        const m = [...s.matchAll(/progress\s*=\s*(\d+)%/g)].pop();
        if (m) { j.progress = Math.min(0.99, +m[1] / 100); if (j.progress > 0.04) j.eta = start + (Date.now() - start) / j.progress; }
      } });
    if (w.code !== 0 || !fs.existsSync(path.join(dir, "out.json"))) return fail(j, "youtube");
    const { lang: found, segments } = parseWhisper(fs.readFileSync(path.join(dir, "out.json"), "utf8"));
    if (!segments.length) return fail(j, "no_speech");
    finish(j, { ...j.meta, seconds, transcribed: true, track: "w." + (found || "auto"), tracks: listed(j.tracksFound || [], true, found), segments });
    log("job", j.id, `transcribed ${seconds}s of audio in ${Math.round((Date.now() - start) / 1000)}s`);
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
// forget old jobs (the disk keeps finished ones for 7 days)
setInterval(() => {
  for (const [id, j] of jobs) if ((j.status === "done" && Date.now() - j.at > 3600e3) || (j.status === "error" && Date.now() - j.at > KEEP_ERROR)) jobs.delete(id);
  try { for (const f of fs.readdirSync(path.join(DATA, "cache"))) { const p = path.join(DATA, "cache", f); if (Date.now() - fs.statSync(p).mtimeMs > KEEP_DONE) fs.rmSync(p, { force: true }); } } catch (e) {}
}, 600e3).unref();

/* ---------------------------------------------------------------- HTTP */
const tokenOk = (h) => {
  const m = /^Bearer (.+)$/.exec(h || ""); if (!m) return false;
  const a = crypto.createHash("sha256").update(m[1]).digest(), b = crypto.createHash("sha256").update(TOKEN).digest();
  return crypto.timingSafeEqual(a, b);
};
const send = (res, code, body) => {
  res.writeHead(code, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" });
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
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://fetcher");
  if (!tokenOk(req.headers.authorization)) return send(res, 401, { error: "token" });
  if (req.method === "GET" && u.pathname === "/health") return send(res, 200, { ok: true, queue: queue.length, audio: audioQueue.length + (audioRunning ? 1 : 0), model: path.basename(MODEL) });
  if (req.method === "POST" && u.pathname === "/jobs") {
    const b = await readBody(req, 2048);
    if (!b || typeof b.url !== "string") { res.setHeader("connection", "close"); return send(res, 400, { error: "invalid" }); }
    const r = startJob(b.url, typeof b.track === "string" ? b.track : "");
    return r.error ? send(res, r.status, { error: r.error }) : send(res, 200, publicJob(r.job));
  }
  const m = u.pathname.match(/^\/jobs\/([0-9a-f]+)$/);
  if (req.method === "GET" && m && ID.test(m[1])) { const j = jobs.get(m[1]); return j ? send(res, 200, publicJob(j)) : send(res, 404, { error: "not_found" }); }
  send(res, 404, { error: "not_found" });
});
server.requestTimeout = 15e3; server.headersTimeout = 10e3;
server.listen(PORT, HOST, () => log(`Quickscri.pt fetcher on http://${HOST}:${PORT} (model ${path.basename(MODEL)}, ${fs.existsSync(MODEL) ? "found" : "MISSING"})`));
