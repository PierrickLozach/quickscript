#!/usr/bin/env node
/* Quickscri.pt egress gate - the fetcher's only way out to the internet.
 *
 * The fetcher runs on a Docker network with no route out ("internal"). Everything it downloads
 * (yt-dlp, subtitles, audio, thumbnails, the Worker's transcription) goes through this proxy, which
 * refuses any destination that is not a public internet address on port 443 or 80:
 *   - your LAN (192.168.x, 10.x, 172.16-31.x), the NAS itself, the router, other containers;
 *   - loopback, link-local and cloud metadata (169.254.169.254), CGNAT, multicast, reserved ranges;
 *   - IPv6 local, unique-local, link-local, and IPv4 hidden inside IPv6 (mapped, NAT64, 6to4);
 *   - single-label and local names (localhost, *.local, *.lan, *.internal, container names).
 * The name is resolved here once and the connection goes to that checked address, so a name that
 * answers a public address first and a private one next (DNS rebinding) cannot get through.
 *
 * Supports CONNECT to port 443 (https) and plain http requests (absolute URI, port 80). No dependency.
 * Every refusal is logged (destination and reason, never the request's content). */
import http from "node:http";
import net from "node:net";
import dns from "node:dns/promises";

const PORT = +(process.env.EGRESS_PORT || 3128);
const PORTS = new Set([443]);                  // CONNECT: https only (plain http is handled below, port 80)
const MAX_CONN = 128, IDLE_MS = 120e3, MAX_LIFE_MS = 45 * 60e3;
const log = (...a) => console.log(new Date().toISOString(), ...a);

// two lists: Node's BlockList also matches IPv4 addresses against IPv4-mapped IPv6 rules, so the
// IPv6 rules must never see an IPv4 address (IPv4 inside IPv6 is checked by embeddedV4 instead)
const deny = new net.BlockList(), deny6 = new net.BlockList();
for (const [a, p] of [["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24],
  ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4]]) deny.addSubnet(a, p, "ipv4");
for (const [a, p] of [["::", 128], ["::1", 128], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 32],
  ["2001:db8::", 32], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8]]) deny6.addSubnet(a, p, "ipv6");

/** IPv4 written inside an IPv6 address (::ffff:a.b.c.d, 64:ff9b::/96, 2002:AABB:CCDD::), or null. */
function embeddedV4(ip) {
  const m = ip.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i); if (m) return m[1];
  const words = expand6(ip); if (!words) return null;
  const v4 = (hi, lo) => [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
  if (words.slice(0, 5).every((w) => w === 0) && words[5] === 0xffff) return v4(words[6], words[7]);
  if (words[0] === 0x64 && words[1] === 0xff9b) return v4(words[6], words[7]);
  if (words[0] === 0x2002) return v4(words[1], words[2]);
  return null;
}
function expand6(ip) {
  if (!net.isIPv6(ip)) return null;
  let [h, t] = ip.split("::"); const parse = (s) => (s ? s.split(":") : []);
  let head = parse(h), tail = t === undefined ? [] : parse(t);
  const fix = (arr) => arr.flatMap((w) => (w.includes(".") ? (() => { const b = w.split(".").map(Number); return [((b[0] << 8) | b[1]).toString(16), ((b[2] << 8) | b[3]).toString(16)]; })() : [w]));
  head = fix(head); tail = fix(tail);
  const fill = t === undefined ? [] : Array(8 - head.length - tail.length).fill("0");
  const all = [...head, ...fill, ...tail];
  return all.length === 8 ? all.map((w) => parseInt(w || "0", 16)) : null;
}
// the home's own public address (it changes: looked up every 5 minutes): reaching it from inside goes
// back through the router to the NAS itself ("hairpin"), so it is refused like the LAN
const HOME_NAMES = String(process.env.EGRESS_DENY_HOSTS || "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean);
let homeIps = new Set();
async function refreshHome() {
  const next = new Set();
  for (const h of HOME_NAMES) { try { for (const a of await dns.lookup(h, { all: true })) next.add(a.address); } catch (e) {} }
  if (next.size || !HOME_NAMES.length) homeIps = next;
}
if (HOME_NAMES.length) { refreshHome(); setInterval(refreshHome, 300e3).unref(); }
else log("EGRESS_DENY_HOSTS is empty: the home's own public address is not blocked here (set QS_HOME_HOSTS in the project's .env)");
export function publicIp(ip) {
  if (homeIps.has(ip)) return false;
  if (net.isIPv4(ip)) return !deny.check(ip, "ipv4");
  if (net.isIPv6(ip)) {
    const v4 = embeddedV4(ip);
    if (v4) return !deny.check(v4, "ipv4");          // ::ffff:a.b.c.d, NAT64, 6to4: judged by the IPv4 inside
    const w = expand6(ip);
    if (!w || w.slice(0, 6).every((x) => x === 0)) return false;   // ::, ::1, deprecated IPv4-compatible ::a.b.c.d
    return !deny6.check(ip, "ipv6");
  }
  return false;
}
const NAME = /^(?=.{4,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
/** A public address for host, or an error code. */
export async function resolvePublic(host) {
  host = String(host || "").toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (net.isIP(host)) return publicIp(host) ? host : "private";
  if (!NAME.test(host) || /\.(local|lan|home|internal|intranet|corp|localdomain|localhost|arpa|onion)$/.test(host)) return "name";
  let addrs;
  try { addrs = await dns.lookup(host, { all: true, verbatim: true }); } catch (e) { return "dns"; }
  // every address must be public: a name that also points inside the network is refused outright
  if (!addrs.length || addrs.some((a) => !publicIp(a.address))) return "private";
  if (HOME_NAMES.some((n) => host === n || host.endsWith("." + n))) return "private";
  return (addrs.find((a) => a.family === 4) || addrs[0]).address;
}

let open = 0;
function track(...socks) {
  open++;
  const life = setTimeout(() => socks.forEach((s) => s.destroy()), MAX_LIFE_MS);
  let done = false;
  const end = () => { if (done) return; done = true; open--; clearTimeout(life); socks.forEach((s) => s.destroy()); };
  for (const s of socks) { s.setTimeout(IDLE_MS, end); s.on("close", end); s.on("error", end); }
}
const refuse = (sock, code, why) => { try { sock.end(`HTTP/1.1 ${code} ${why}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch (e) {} };

const server = http.createServer({ headersTimeout: 10e3, requestTimeout: 0, connectionsCheckingInterval: 1000, maxHeaderSize: 16384 }, async (req, res) => {
  // plain http: absolute URI on port 80 only
  let u; try { u = new URL(req.url); } catch (e) { res.writeHead(400).end(); return; }
  const port = +(u.port || 80);
  if (u.protocol !== "http:" || port !== 80 || open >= MAX_CONN) { log("deny", req.method, u.host, "port/protocol"); res.writeHead(403).end(); return; }
  const ip = await resolvePublic(u.hostname);
  if (!net.isIP(ip)) { log("deny", u.hostname, ip); res.writeHead(403).end(); return; }
  const headers = { ...req.headers }; delete headers["proxy-connection"]; delete headers["proxy-authorization"];
  const up = http.request({ host: ip, port, method: req.method, path: u.pathname + u.search, headers, setHost: false, timeout: IDLE_MS }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
  up.on("error", () => { if (!res.headersSent) res.writeHead(502); res.end(); });
  up.on("timeout", () => up.destroy());
  req.pipe(up);
});
server.on("connect", async (req, client, head) => {
  client.on("error", () => client.destroy());
  const m = /^\[?([^\]\s/@]+?)\]?:(\d{1,5})$/.exec(req.url || "");
  const port = m ? +m[2] : 0;
  if (!m || !PORTS.has(port)) { log("deny CONNECT", req.url, "port"); return refuse(client, 403, "Forbidden"); }
  if (open >= MAX_CONN) return refuse(client, 503, "Busy");
  const ip = await resolvePublic(m[1]);
  if (!net.isIP(ip)) { log("deny CONNECT", m[1], ip); return refuse(client, 403, "Forbidden"); }
  const up = net.connect({ host: ip, port });
  track(client, up);
  up.once("connect", () => { client.write("HTTP/1.1 200 Connection Established\r\n\r\n"); if (head && head.length) up.write(head); up.pipe(client); client.pipe(up); });
  up.once("error", () => refuse(client, 502, "Bad Gateway"));
});
server.on("clientError", (e, sock) => refuse(sock, 400, "Bad Request"));
process.on("uncaughtException", (e) => log("uncaught:", e && e.message));
process.on("unhandledRejection", (e) => log("unhandled:", e && e.message));
server.headersTimeout = 10e3; server.requestTimeout = 0; server.maxHeadersCount = 64; server.maxConnections = MAX_CONN * 2;
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) refreshHome().then(() => server.listen(PORT, "0.0.0.0", () => log(`Quickscri.pt egress gate on :${PORT} (public addresses on ports 80/443 only; home address refused: ${[...homeIps].join(", ") || "none set"})`)));
