/* Quickscri.pt - the site's Worker. Every page and file is static and served by Cloudflare without
 * running this code, except:
 *   GET  /api/transcript?v=<YouTube id> or ?url=<link>[&track=<key>][&hl=<lang>]
 *        the video's details and transcript (JSON); 202 { pending, stage, progress } while the
 *        fetcher works on it (audio transcription can take a minute): the page asks again
 *   POST /api/summary {v or url, track, out}                the AI summary, streamed as plain text
 *   /watch?v=<id>, /shorts/<id>, /live/<id>, /embed/<id>   redirect to the home page, so replacing
 *                                                          "youtube.com" by the site's address works
 * Nothing about visitors is stored or logged. Transcripts and summaries are cached by video (not by
 * visitor) when the site runs on its own domain. */
import { parseId, YTError, ID } from "./youtube.js";
import { transcript, TRACK } from "./sources.js";
import { platformOf } from "./platforms.js";
import { summarise, LANG_NAMES, PROMPT_VERSION, summaryModel } from "./summary.js";
import { awsReady, discovery, publicJwk, voxtralText } from "./aws.js";

const SITES = ["https://quickscri.pt", "https://www.quickscri.pt", "https://quickscript.pierrick35.workers.dev"];
const LOCAL = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;
const LANGS = Object.keys(LANG_NAMES);
const HEADERS = { "x-content-type-options": "nosniff", "x-frame-options": "DENY", "content-security-policy": "default-src 'none'; frame-ancestors 'none'; sandbox",
                  "cross-origin-resource-policy": "same-origin", "referrer-policy": "no-referrer" };

const json = (data, status = 200, extra = {}) => new Response(JSON.stringify(data), { status, headers: { ...HEADERS, "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extra } });
const fail = (code, status) => json({ error: code }, status);

/** Only the site's own pages may call the API (a browser always says where a request comes from). */
function fromSite(req) {
  const o = req.headers.get("origin");
  const local = /^(127\.0\.0\.1|localhost)$/.test(new URL(req.url).hostname);
  if (o) return SITES.includes(o) || (local && LOCAL.test(o));
  const site = req.headers.get("sec-fetch-site");
  return site === "same-origin" || (local && !site);
}

async function tooFast(binding, key) {
  if (!binding || typeof binding.limit !== "function") return false;
  try { return !(await binding.limit({ key })).success; } catch (e) { return false; }
}

const cache = () => (typeof caches !== "undefined" && caches.default) || null;
const cacheKey = (kind, ...parts) => new Request(`https://cache.quickscri.pt/${kind}/${parts.map(encodeURIComponent).join("/")}`);

/** The video a request names: a YouTube id (v) or a link of a listed platform (url). */
function videoOf(v, link, track, hl) {
  if (track && !TRACK.test(track)) return null;
  hl = LANGS.includes(hl) ? hl : "en";
  if (v) return ID.test(v) ? { platform: "youtube", id: v, url: "https://www.youtube.com/watch?v=" + v, track, hl } : null;
  const ytid = parseId(link || "");
  if (ytid) return { platform: "youtube", id: ytid, url: "https://www.youtube.com/watch?v=" + ytid, track, hl };
  const p = platformOf(link || "");
  return p && p.key !== "youtube" ? { platform: p.key, id: "", url: p.url, track, hl } : null;
}
const videoKey = (video) => video.platform === "youtube" ? "yt:" + video.id : video.url;

async function cachedTranscript(env, video, ctx, fresh = false) {
  const c = cache(), key = cacheKey("t3", videoKey(video), video.track || "-");
  if (c && !fresh) { const hit = await c.match(key).catch(() => null); if (hit) return hit.json(); }
  const t = await transcript(env, video);
  if (c && !t.pending) ctx.waitUntil(c.put(key, new Response(JSON.stringify(t), { headers: { "content-type": "application/json", "cache-control": "public, max-age=21600" } })).catch(() => {}));
  return t;
}

function ytFail(e) {
  if (e instanceof YTError) return fail(e.code, e.status);
  return fail("youtube", 502);
}

async function apiTranscript(req, url, env, ctx) {
  if (req.method !== "GET") return fail("method", 405);
  if (!fromSite(req)) return fail("origin", 403);
  if (await tooFast(env.RL_TRANSCRIPT, req.headers.get("cf-connecting-ip") || "?")) return fail("rate", 429);
  const v = url.searchParams.get("v") || "", link = url.searchParams.get("url") || "";
  if ((!v && !link) || link.length > 600) return fail("invalid", 400);
  const video = videoOf(v, link, url.searchParams.get("track") || "", url.searchParams.get("hl") || "en");
  if (!video) return fail(link && !v ? "unsupported" : "invalid", 400);
  try {
    const t = await cachedTranscript(env, video, ctx, url.searchParams.get("refresh") === "1");   // "Get transcript" clicked: start over
    if (t.pending) return json(t, 202);
    return json(t, 200, { "cache-control": "private, max-age=600" });
  } catch (e) { return ytFail(e); }
}

async function readSmallJson(req, max) {
  if (!/^application\/json\b/i.test(req.headers.get("content-type") || "")) return null;
  if (+(req.headers.get("content-length") || 0) > max) return null;
  const txt = await req.text();
  if (txt.length > max) return null;
  try { const j = JSON.parse(txt); return j && typeof j === "object" && !Array.isArray(j) ? j : null; } catch (e) { return null; }
}

async function apiSummary(req, env, ctx) {
  if (req.method !== "POST") return fail("method", 405);
  if (!fromSite(req)) return fail("origin", 403);
  const ip = req.headers.get("cf-connecting-ip") || "?";
  if (await tooFast(env.RL_SUMMARY, ip)) return fail("rate", 429);
  const b = await readSmallJson(req, 2048);
  if (!b) return fail("invalid", 400);
  const out = String(b.out || "");
  const video = videoOf(String(b.v || ""), String(b.url || "").slice(0, 600), String(b.track || ""), "en");
  if (!video || !LANGS.includes(out)) return fail("invalid", 400);
  const c = cache(), key = cacheKey("s", summaryModel(env), PROMPT_VERSION, videoKey(video), video.track || "-", out);
  if (c && b.fresh !== true) {     // fresh: the visitor clicked "Get transcript" to start over, write a new one
    const hit = await c.match(key).catch(() => null);
    if (hit) return new Response(hit.body, { headers: { ...HEADERS, "content-type": "text/plain; charset=utf-8", "cache-control": "no-store",
      "x-cut-at": hit.headers.get("x-cut-at") || "", "x-cache": "hit" } });
  }
  // a site-wide ceiling as well as the one per visitor: a crowd of addresses cannot run up the AI bill
  if (await tooFast(env.RL_SUMMARY_ALL, "all")) return fail("ai_busy", 503);
  let v;
  try { v = await cachedTranscript(env, video, ctx); } catch (e) { return ytFail(e); }
  if (v.pending) return fail("not_ready", 409);
  if (!env.AI && !awsReady(env)) return fail("ai_busy", 503);
  let s;
  try { s = await summarise(env, v, out); }
  catch (e) {
    const m = String((e && e.message) || "");
    return fail(/3036|quota|neuron|limit/i.test(m) ? "ai_quota" : "ai_busy", 503);
  }
  const cutAt = s.cut ? String(Math.floor(s.coveredMs / 1000)) : "";
  let body = s.stream;
  if (c) {
    // keep a copy of a complete summary (it ends with U+001E) for the next visitor of this video
    const [mine, copy] = s.stream.tee();
    body = mine;
    ctx.waitUntil(new Response(copy).text().then((txt) => {
      if (!txt.endsWith("\u001e")) return;
      return c.put(key, new Response(txt, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=2592000", "x-cut-at": cutAt } }));
    }).catch(() => {}));
  }
  return new Response(body, { headers: { ...HEADERS, "content-type": "text/plain; charset=utf-8", "cache-control": "no-store", "x-cut-at": cutAt } });
}

/** Speech recognition for the fetcher only (its token, compared in constant time): one MP3 piece of at
 * most 10 minutes / 8 MB, streamed to Whisper on Workers AI. Returns { lang, segments: [[ms, text]] }. */
const ASR_MODEL = "@cf/openai/whisper-large-v3-turbo";
const MAX_ASR_BYTES = 8 * 1024 * 1024;
async function sameSecret(a, b) {
  if (!a || !b) return false;
  const enc = new TextEncoder();
  const [x, y] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(a)), crypto.subtle.digest("SHA-256", enc.encode(b))]);
  const u = new Uint8Array(x), v = new Uint8Array(y);
  let d = 0; for (let i = 0; i < u.length; i++) d |= u[i] ^ v[i];
  return d === 0;
}
const MAX_VOXTRAL_BYTES = 2 * 1024 * 1024;           // one piece of about 30 s (120 KB at 32 kb/s)
const VOXTRAL_MODEL = "mistral.voxtral-small-24b-2507";
async function apiAsr(req, url, env) {
  if (req.method !== "POST") return fail("method", 405);
  const m = /^Bearer (.{32,200})$/.exec(req.headers.get("authorization") || "");
  if (!m || !env.FETCHER_TOKEN || !(await sameSecret(m[1], env.FETCHER_TOKEN))) return fail("token", 401);
  const engine = url.searchParams.get("engine") || "whisper";
  if (engine !== "whisper" && engine !== "voxtral") return fail("invalid", 400);
  // even with the token: Whisper 30 ten-minute pieces a minute, Voxtral 120 thirty-second pieces a minute
  if (await tooFast(engine === "voxtral" ? env.RL_ASR_VOX : env.RL_ASR, "fetcher")) return fail("rate", 429);
  if (!/^audio\/mpeg$/i.test(req.headers.get("content-type") || "")) return fail("invalid", 415);
  const len = +(req.headers.get("content-length") || 0);
  if (!len || len > (engine === "voxtral" ? MAX_VOXTRAL_BYTES : MAX_ASR_BYTES) || !req.body) return fail("too_large", 413);
  const lang = url.searchParams.get("lang") || "";
  if (lang && !/^[a-z]{2,3}$/.test(lang)) return fail("invalid", 400);
  if (engine === "voxtral") {
    if (!awsReady(env)) return fail("ai_busy", 503);
    const audio = await req.arrayBuffer();
    if (audio.byteLength > MAX_VOXTRAL_BYTES) return fail("too_large", 413);
    let text;
    try { text = await voxtralText(env, env.BEDROCK_ASR_MODEL || VOXTRAL_MODEL, audio, lang); }
    catch (e) { console.log("Voxtral failed:", String((e && e.message) || e).slice(0, 300)); return fail("ai_busy", 503); }
    // no timestamps from Voxtral: the whole piece starts at its own beginning
    return json({ lang: "", segments: text ? [[0, text]] : [] });
  }
  if (!env.AI) return fail("ai_busy", 503);
  let r;
  try { r = await env.AI.run(ASR_MODEL, { audio: { body: req.body, contentType: "audio/mpeg" }, vad_filter: true, ...(lang ? { language: lang } : {}) }); }
  catch (e) { return fail(/3036|quota|neuron|limit/i.test(String((e && e.message) || "")) ? "ai_quota" : "ai_busy", 503); }
  const segments = [];
  for (const s of (r && Array.isArray(r.segments) ? r.segments : [])) {
    const text = String((s && s.text) || "").replace(/\s+/g, " ").trim().slice(0, 2000);
    if (text && segments.length < 5000) segments.push([Math.max(0, Math.round((+s.start || 0) * 1000)), text]);
  }
  return json({ lang: String((r && r.transcription_info && r.transcription_info.language) || "").slice(0, 16), segments });
}

/** The Worker as its own OpenID Connect issuer, for AWS STS (aws.js): public keys only. */
function oidc(url, env) {
  if (!env.AWS_OIDC_PUBLIC_JWK || !env.AWS_OIDC_ISSUER) return fail("not_found", 404);
  const body = url.pathname === "/.well-known/jwks.json" ? { keys: [publicJwk(env)] } : discovery(env);
  return new Response(JSON.stringify(body), { headers: { ...HEADERS, "content-type": "application/json", "cache-control": "public, max-age=300" } });
}

/** youtube.com/watch?v=X with the site's address instead: open the video here. */
function shortcut(url) {
  const id = parseId("https://www.youtube.com" + url.pathname + url.search);
  const to = new URL("/", url);
  if (id) to.searchParams.set("v", id);
  const t = url.searchParams.get("t");
  if (id && t && /^\d{1,6}s?$/.test(t)) to.searchParams.set("t", t.replace("s", ""));
  return new Response(null, { status: 302, headers: { location: to.pathname + to.search, "cache-control": "no-store" } });
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === "/api/transcript") return apiTranscript(req, url, env, ctx);
    if (url.pathname === "/api/summary") return apiSummary(req, env, ctx);
    if (url.pathname === "/api/asr") return apiAsr(req, url, env);
    if (url.pathname === "/.well-known/openid-configuration" || url.pathname === "/.well-known/jwks.json") return oidc(url, env);
    if (url.pathname.startsWith("/api/")) return fail("not_found", 404);
    if (url.pathname === "/watch" || /^\/(shorts|live|embed|v)\/[A-Za-z0-9_-]{11}\/?$/.test(url.pathname)) return shortcut(url);
    return env.ASSETS.fetch(req);
  },
};
