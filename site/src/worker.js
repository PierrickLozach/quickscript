/* Quickscri.pt - the site's Worker. Every page and file is static and served by Cloudflare without
 * running this code, except:
 *   GET  /api/transcript?v=<id>[&track=<key>][&hl=<lang>]   the video's details and transcript (JSON)
 *   POST /api/summary {v, track, out}                       the AI summary, streamed as plain text
 *   /watch?v=<id>, /shorts/<id>, /live/<id>, /embed/<id>   redirect to the home page, so replacing
 *                                                          "youtube.com" by the site's address works
 * Nothing about visitors is stored or logged. Transcripts and summaries are cached by video (not by
 * visitor) when the site runs on its own domain. */
import { parseId, YTError, ID } from "./youtube.js";
import { transcript } from "./sources.js";
import { summarise, LANG_NAMES, MODEL, PROMPT_VERSION } from "./summary.js";

const SITES = ["https://quickscri.pt", "https://www.quickscri.pt", "https://quickscript.pierrick35.workers.dev"];
const LOCAL = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/;
const TRACK = /^a?\.[A-Za-z0-9-]{1,20}$/;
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

async function cachedTranscript(env, id, track, hl, ctx) {
  const c = cache(), key = cacheKey("t2", id, track || "-", hl);
  if (c) { const hit = await c.match(key).catch(() => null); if (hit) return hit.json(); }
  const t = await transcript(env, id, track, hl);
  if (c) ctx.waitUntil(c.put(key, new Response(JSON.stringify(t), { headers: { "content-type": "application/json", "cache-control": "public, max-age=21600" } })).catch(() => {}));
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
  const id = url.searchParams.get("v") || "";
  const track = url.searchParams.get("track") || "";
  const hl = url.searchParams.get("hl") || "en";
  if (!ID.test(id)) return fail("invalid", 400);
  if (track && !TRACK.test(track)) return fail("invalid", 400);
  try {
    const t = await cachedTranscript(env, id, track, LANGS.includes(hl) ? hl : "en", ctx);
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
  const b = await readSmallJson(req, 1024);
  if (!b) return fail("invalid", 400);
  const id = String(b.v || ""), track = String(b.track || ""), out = String(b.out || "");
  if (!ID.test(id) || (track && !TRACK.test(track)) || !LANGS.includes(out)) return fail("invalid", 400);
  const c = cache(), key = cacheKey("s", MODEL, PROMPT_VERSION, id, track || "-", out);
  if (c) {
    const hit = await c.match(key).catch(() => null);
    if (hit) return new Response(hit.body, { headers: { ...HEADERS, "content-type": "text/plain; charset=utf-8", "cache-control": "no-store",
      "x-cut-at": hit.headers.get("x-cut-at") || "", "x-cache": "hit" } });
  }
  // a site-wide ceiling as well as the one per visitor: a crowd of addresses cannot run up the AI bill
  if (await tooFast(env.RL_SUMMARY_ALL, "all")) return fail("ai_busy", 503);
  let v;
  try { v = await cachedTranscript(env, id, track, "en", ctx); } catch (e) { return ytFail(e); }
  if (!env.AI) return fail("ai_busy", 503);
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
    if (url.pathname.startsWith("/api/")) return fail("not_found", 404);
    if (url.pathname === "/watch" || /^\/(shorts|live|embed|v)\/[A-Za-z0-9_-]{11}\/?$/.test(url.pathname)) return shortcut(url);
    return env.ASSETS.fetch(req);
  },
};
