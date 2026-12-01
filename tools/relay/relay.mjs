#!/usr/bin/env node
/* Quickscri.pt relay - run on a home connection (Synology NAS, Mac), where YouTube does not refuse
 * requests. It answers one thing: GET /player?v=<11-character id> with the bearer token, and returns
 * the subtitle part of YouTube's player answer (title, channel, length, subtitle tracks and their
 * signed addresses). The Worker downloads the subtitles itself, so each new video costs this
 * connection one small request (a few KB). No dependency; Node 18 or later.
 *
 *   RELAY_TOKEN=<long random secret> PORT=8790 node relay.mjs
 *
 * Reach it from the Worker through a Cloudflare Tunnel (README.md): nothing is opened on the router.
 * Safety: only that one path, only YouTube's player API with a checked id, a token compared in
 * constant time, 60 requests a minute at most, short timeouts, answers capped, nothing logged but
 * counts. */
import http from "node:http";
import crypto from "node:crypto";

const TOKEN = process.env.RELAY_TOKEN || "";
const PORT = +(process.env.PORT || 8790);
const HOST = process.env.HOST || "127.0.0.1";          // the tunnel runs on the same machine; 0.0.0.0 in Docker
const ID = /^[A-Za-z0-9_-]{11}$/;
const MAX = 4 * 1024 * 1024;
if (TOKEN.length < 32) { console.error("Set RELAY_TOKEN to a random secret of 32 characters or more (openssl rand -hex 32)."); process.exit(1); }

const CLIENTS = [
  ["com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip", { clientName: "ANDROID", clientVersion: "20.10.38", androidSdkVersion: 34, osName: "Android", osVersion: "14" }],
  ["com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)", { clientName: "IOS", clientVersion: "20.10.4", deviceMake: "Apple", deviceModel: "iPhone16,2", osName: "iPhone", osVersion: "18.3.2.22D82" }],
];

let window = Date.now(), used = 0, served = 0, failed = 0;
const tooFast = () => { if (Date.now() - window > 60000) { window = Date.now(); used = 0; } return ++used > 60; };
const tokenOk = (h) => {
  const m = /^Bearer (.+)$/.exec(h || ""); if (!m) return false;
  const a = crypto.createHash("sha256").update(m[1]).digest(), b = crypto.createHash("sha256").update(TOKEN).digest();
  return crypto.timingSafeEqual(a, b);
};
const send = (res, code, body) => {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
};

async function playerAnswer(id) {
  let last = null;
  for (const [ua, client] of CLIENTS) {
    const r = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
      method: "POST", redirect: "manual", signal: AbortSignal.timeout(10000),
      headers: { "content-type": "application/json", "user-agent": ua },
      body: JSON.stringify({ context: { client: { ...client, hl: "en", gl: "US" } }, videoId: id, contentCheckOk: true, racyCheckOk: true }),
    });
    if (!r.ok) { last = { playabilityStatus: { status: "ERROR_RELAY", reason: "YouTube answered " + r.status } }; continue; }
    const txt = await r.text();
    if (txt.length > MAX) throw new Error("too large");
    const p = JSON.parse(txt);
    // only what the Worker reads: no stream addresses, no tracking parameters
    const out = {
      playabilityStatus: { status: p.playabilityStatus?.status, reason: p.playabilityStatus?.reason },
      videoDetails: p.videoDetails && { videoId: p.videoDetails.videoId, title: p.videoDetails.title, author: p.videoDetails.author,
        lengthSeconds: p.videoDetails.lengthSeconds, isLiveContent: p.videoDetails.isLiveContent },
      captions: { playerCaptionsTracklistRenderer: { captionTracks: (p.captions?.playerCaptionsTracklistRenderer?.captionTracks || [])
        .map((t) => ({ baseUrl: t.baseUrl, languageCode: t.languageCode, kind: t.kind, name: t.name })) } },
    };
    if (out.playabilityStatus.status === "OK" || out.captions.playerCaptionsTracklistRenderer.captionTracks.length) return out;
    last = out;
  }
  return last;
}

http.createServer(async (req, res) => {
  const u = new URL(req.url, "http://relay");
  if (req.method !== "GET" || u.pathname !== "/player") return send(res, 404, { error: "not_found" });
  if (!tokenOk(req.headers.authorization)) return send(res, 401, { error: "token" });
  if (tooFast()) return send(res, 429, { error: "rate" });
  const id = u.searchParams.get("v") || "";
  if (!ID.test(id)) return send(res, 400, { error: "invalid" });
  try { send(res, 200, await playerAnswer(id)); served++; }
  catch (e) { failed++; send(res, 502, { error: "youtube" }); }
}).listen(PORT, HOST, () => console.log(`Quickscri.pt relay on http://${HOST}:${PORT}/player`));
setInterval(() => { if (served || failed) console.log(`${new Date().toISOString()} served ${served}, failed ${failed}`); served = failed = 0; }, 3600000).unref();
