// Quickscri.pt - attack suite for the fetcher stack as it runs on the NAS (Docker).
//   node tests/nas-attack.mjs            builds a throwaway copy of the stack (project "qsattack",
//                                         fetcher + egress, test token, no tunnel), attacks it, removes it
// Three angles, all against the real images:
//   config   docker settings of each container (OWASP Docker Top 10)
//   outside  an attacker who reaches the fetcher's port (= what comes through the tunnel): OWASP API
//            Security Top 10 2023 + OWASP Top 10:2025 web attacks, HTTP smuggling, slow and big requests
//   inside   an attacker who already runs code in the fetcher (a yt-dlp/ffmpeg/deno exploit): can they
//            get out, reach the LAN or the NAS, gain privileges, change the code, read secrets?
// It also checks that a yt-dlp modified on the data volume is caught at start.
import { spawnSync, execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import net from "node:net";
import dns from "node:dns/promises";

const MODE = process.env.MODE || "host";
// The home's own addresses are not in this repository. They come from tests/local.env (ignored by git) or from the
// environment, and are handed on to the containers the attacks run in:
//   NAS_IP=<the NAS's address on the home network, e.g. 192.168.x.y>     QS_HOME_HOSTS=<your DDNS name>
// Without them the checks that name them are skipped, and the run says so (it never passes them silently).
const LOCAL = new URL("local.env", import.meta.url).pathname;
if (fs.existsSync(LOCAL)) for (const l of fs.readFileSync(LOCAL, "utf8").split("\n")) { const m = /^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/.exec(l); if (m && !(m[1] in process.env)) process.env[m[1]] = m[2]; }
const NAS_IP = /^\d{1,3}(\.\d{1,3}){3}$/.test(process.env.NAS_IP || "") ? process.env.NAS_IP : "";
const HOME_HOST = /^[a-z0-9.-]+$/i.test(process.env.QS_HOME_HOSTS || "") ? process.env.QS_HOME_HOSTS : "";
const passEnv = [...(NAS_IP ? ["-e", "NAS_IP=" + NAS_IP] : []), ...(HOME_HOST ? ["-e", "QS_HOME_HOSTS=" + HOME_HOST] : [])];   // for the containers
const nasOnly = (...x) => (NAS_IP ? x.map((v) => v.replace("{NAS}", NAS_IP)) : []);
const homeOnly = (...x) => (HOME_HOST ? x.map((v) => v.replace("{HOME}", HOME_HOST)) : []);
let failed = 0, n = 0;
const ok = (c, m) => { n++; if (!c) { failed++; console.log("FAIL " + m); } else console.log("ok   " + m); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const skipped = () => { if (!NAS_IP) console.log("SKIPPED the checks that name the NAS (set NAS_IP in tests/local.env)"); if (!HOME_HOST) console.log("SKIPPED the checks that name the home's public name (set QS_HOME_HOSTS in tests/local.env)"); };
const done = () => { skipped(); console.log(failed ? `${MODE}: ${failed}/${n} FAILED` : `${MODE}: all ${n} checks passed`); return failed; };

/* ---------------------------------------------------------------- raw HTTP helper (no client-side fixing) */
function raw(host, port, data, { wait = 4000, keep = false } = {}) {
  return new Promise((resolve) => {
    const s = net.connect(port, host); let buf = ""; let closed = false;
    const t = setTimeout(() => { if (!keep) s.destroy(); resolve({ buf, closed }); }, wait);
    s.on("data", (d) => { buf += d; });
    s.on("close", () => { closed = true; clearTimeout(t); resolve({ buf, closed }); });
    s.on("error", () => {});
    s.on("connect", () => { if (Array.isArray(data)) { (async () => { for (const p of data) { if (typeof p === "number") await sleep(p); else s.write(p); } })(); } else s.write(data); });
  });
}
const status = (buf) => +((/^HTTP\/1\.[01] (\d{3})/.exec(buf) || [])[1] || 0);

/* ================================================================ outside: the fetcher's port */
async function outside() {
  const H = "fetcher", P = 8790, B = `http://${H}:${P}`, T = process.env.T;
  const good = { authorization: "Bearer " + T, "content-type": "application/json" };
  const req = (p, init = {}) => fetch(B + p, init).then(async (r) => ({ s: r.status, h: r.headers, j: await r.json().catch(() => null) })).catch((e) => ({ s: 0, e }));
  const post = (body, h = good) => req("/jobs", { method: "POST", headers: h, body: typeof body === "string" ? body : JSON.stringify(body) });

  // API2 Broken authentication
  for (const [name, h] of [["no header", {}], ["empty bearer", { authorization: "Bearer " }], ["wrong token", { authorization: "Bearer " + "f".repeat(64) }],
    ["token + 1 char", { authorization: "Bearer " + T + "x" }], ["token minus 1 char", { authorization: "Bearer " + T.slice(0, -1) }],
    ["lower-case scheme", { authorization: "bearer " + T }], ["two spaces", { authorization: "Bearer  " + T }], ["Basic", { authorization: "Basic " + btoa("x:" + T) }],
    ["token in a cookie", { cookie: "token=" + T }], ["token in X-Api-Key", { "x-api-key": T }], ["unicode look-alike", { authorization: "Bеarer " + T }]]) {
    let r; try { r = await req("/health", { headers: h }); } catch (e) { r = { s: 0 }; }
    ok(r.s === 401 || r.s === 400 || (r.s === 0 && /unicode/.test(name)), "auth refused: " + name + " (" + r.s + ")");
  }
  ok((await req("/health?token=" + T)).s === 401, "auth refused: token in the address");
  ok((await req("/health", { headers: { authorization: "Bearer " + "A".repeat(15000) } })).s === 401, "auth refused: 15 KB token");
  ok((await req("/health", { headers: good })).s === 200, "right token accepted");
  // brute force: wrong tokens are throttled per address after 20 a minute (the right one still works)
  let throttled = false;
  for (let i = 0; i < 25 && !throttled; i++) throttled = (await req("/health", { headers: { authorization: "Bearer " + crypto.randomBytes(32).toString("hex") } })).s === 429;
  ok(throttled, "brute force: wrong tokens throttled (429) after 20 a minute");
  ok((await req("/health", { headers: good })).s === 200, "brute force throttle does not lock out the right token");

  // API1 Object level access / enumeration, API5 function level, API9 inventory
  ok((await req("/jobs/" + crypto.randomBytes(12).toString("hex"), { headers: good })).s === 404, "unknown job id: 404 (ids are 96-bit hashes, not counters)");
  for (const p of ["/jobs/../../etc/passwd", "/jobs/%2e%2e%2f%2e%2e%2fetc%2fpasswd", "/jobs/..%5c..%5cwindows", "/jobs/0", "/admin", "/debug", "/metrics", "/.env", "/server-status", "/jobs"])
    ok([404, 400].includes((await req(p, { headers: good })).s), "nothing at " + p);
  for (const m of ["PUT", "DELETE", "PATCH", "OPTIONS"]) ok((await req("/jobs", { method: m, headers: good })).s === 404, m + " /jobs refused");
  const tr = await raw(H, P, `TRACE /health HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${T}\r\nX-Secret: echo-me\r\n\r\n`);
  ok(!tr.buf.includes("echo-me"), "TRACE does not echo the request (no cross-site tracing)");

  // API7 SSRF and injection through the link: refused before any program runs
  const evil = ["http://127.0.0.1:8790/health", "http://169.254.169.254/latest/meta-data/", ...nasOnly("http://{NAS}:5001/"), "http://192.168.1.1/", "http://egress:3128/",
    "file:///etc/passwd", "file:///proc/self/environ", "gopher://127.0.0.1:6379/_INFO", "dict://127.0.0.1:11211/stats", "ftp://vimeo.com/1", "data:text/html,<script>", "javascript:alert(1)",
    "https://vimeo.com@127.0.0.1/1", "https://127.0.0.1#@vimeo.com/1", "https://127.0.0.1\\@vimeo.com/1", "https://vimeo.com.127.0.0.1.nip.io/1", "https://vimeo.com%2e127.0.0.1.nip.io/1",
    "https://xn--vmeo-p0a.com/1", "https://vіmeo.com/1", "https://[::1]/watch", "https://[::ffff:127.0.0.1]/", "https://0x7f000001/", "https://2130706433/", "https://0177.0.0.1/",
    "https://youtube.com:22/watch?v=dQw4w9WgXcQ", "https://user:pass@youtube.com/watch?v=dQw4w9WgXcQ", "//vimeo.com.evil.example/1", "https://evil.example/?u=https://vimeo.com/1",
    "--exec=id", "-o /app/x", "--config-location=/proc/self/environ", "ytsearch:hello", "https://vimeo.com\n.evil.example/1", "https://vimeo.com/1\r\nX-Injected: 1", "https://" + "a".repeat(700) + ".vimeo.com/1"];
  for (const u of evil) { const r = await post({ url: u }); ok(r.s === 400 && ["unsupported", "invalid"].includes(r.j && r.j.error), "link refused: " + JSON.stringify(u).slice(0, 60)); }
  for (const t of ["--exec", "a.en;id", "w.$(id)", "../x", ".en\nx", "a." + "x".repeat(40)]) ok((await post({ url: "https://www.ted.com/talks/x", track: t })).s === 400, "track refused: " + JSON.stringify(t));
  // an open redirect on an allowed site must not turn into SSRF: generic extractor off, so nothing is fetched there
  const red = await post({ url: "https://www.youtube.com/redirect?q=http%3A%2F%2F169.254.169.254%2Flatest%2Fmeta-data%2F" });
  let rj = red.j; for (let i = 0; i < 30 && rj && (rj.status === "queued" || rj.status === "working"); i++) { await sleep(1000); rj = (await req("/jobs/" + rj.id, { headers: good })).j; }
  ok(rj && rj.status === "error" && !JSON.stringify(rj).includes("ami-id"), "YouTube open-redirect link ends in an error, metadata never read (" + (rj && rj.error) + ")");

  // API3 / mass assignment / prototype pollution, API8 error disclosure
  const pp = await post('{"url":"https://www.ted.com/talks/x","__proto__":{"admin":true,"status":"done"},"constructor":{"prototype":{"polluted":1}},"track":".en"}');
  ok(pp.s === 200 && pp.j && !("admin" in pp.j) && pp.j.status !== "done", "prototype pollution in the body has no effect");
  for (const b of ["{not json", "[]", "null", '"x"', '{"url":123}', '{"url":["https://vimeo.com/1"]}', "[".repeat(1000) + "]".repeat(1000)])
    { const r = await post(b); ok(r.s === 400 && r.j && r.j.error === "invalid" && !/at |\/app\/|node:/.test(JSON.stringify(r.j)), "bad body refused without details: " + b.slice(0, 20)); }
  ok((await req("/jobs", { method: "POST", headers: { ...good, "content-type": "text/plain" }, body: "{}" })).s === 415, "POST without application/json refused (415)");
  const h = (await req("/health", { headers: good })).h;
  ok(h && h.get("x-content-type-options") === "nosniff" && /default-src 'none'/.test(h.get("content-security-policy") || "") && !h.get("x-powered-by") && !h.get("server"), "security headers set, no server/x-powered-by banner");
  ok(!JSON.stringify((await req("/health", { headers: good })).j).match(/model|version|\/data|node/i), "/health reveals nothing about versions or paths");

  // API4 Unrestricted resource consumption
  ok((await post("x".repeat(5000))).s === 400, "body over 2 KB refused");
  const many = Array.from({ length: 120 }, (_, i) => `X-H${i}: ${i}`).join("\r\n");
  ok([400, 431].includes(status((await raw(H, P, `GET /health HTTP/1.1\r\nHost: x\r\n${many}\r\n\r\n`)).buf)), "120 headers refused");
  ok([400, 431].includes(status((await raw(H, P, `GET /health HTTP/1.1\r\nHost: x\r\nX-Big: ${"a".repeat(20000)}\r\n\r\n`)).buf)), "20 KB header refused (431)");
  const slow = await raw(H, P, ["GET /health HTTP/1.1\r\n", 1000, "Host: x\r\n"], { wait: 16000, keep: true });
  ok(slow.closed, "slowloris: half-sent headers closed by the server (10 s)");
  const slowBody = await raw(H, P, `POST /jobs HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${T}\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"url":`, { wait: 20000, keep: true });
  ok(slowBody.closed, "slow body: request without its body closed by the server (15 s)");
  const conns = await Promise.all(Array.from({ length: 150 }, () => new Promise((res) => { const s = net.connect(P, H); s.on("connect", () => res(s)); s.on("error", () => res(null)); setTimeout(() => res(s), 3000); })));
  await sleep(500);
  const alive = conns.filter((s) => s && !s.destroyed).length;
  conns.forEach((s) => s && s.destroy());
  ok(alive <= 70, `150 idle connections: at most 64 kept (${alive})`);
  await sleep(500);
  // job flood: the queue is capped (40), then "busy"; each link only once
  let busy = false;
  for (let i = 0; i < 60 && !busy; i++) busy = (await post({ url: `https://www.ted.com/talks/qs_attack_${crypto.randomBytes(4).toString("hex")}` })).s === 503;
  ok(busy, "job flood: new jobs refused (503 busy) once the queue is full");
  const same = await Promise.all([1, 2, 3].map(() => post({ url: "https://www.ted.com/talks/qs_attack_same" })));
  ok(same.every((r) => r.j && r.j.id === same[0].j.id), "the same link asked 3 times = 1 job");

  // HTTP desync / request smuggling (Node's strict parser)
  for (const [name, r] of [
    ["CL + TE", `POST /jobs HTTP/1.1\r\nHost: x\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\nGET /health HTTP/1.1\r\nHost: x\r\n\r\n`],
    ["two different Content-Length", `POST /jobs HTTP/1.1\r\nHost: x\r\nContent-Length: 4\r\nContent-Length: 40\r\n\r\nabcd`],
    ["obfuscated TE", `POST /jobs HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: xchunked\r\n\r\n`],
    ["bad chunk size", `POST /jobs HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\nZZ\r\nx\r\n0\r\n\r\n`],
    ["header folding", `GET /health HTTP/1.1\r\nHost: x\r\nX-A: a\r\n b\r\n\r\n`],
    ["bare LF line ends", `GET /health HTTP/1.1\nHost: x\nAuthorization: Bearer ${T}\n\n`],
    ["null byte in header", `GET /health HTTP/1.1\r\nHost: x\r\nX-A: a\u0000b\r\n\r\n`],
    ["HTTP/0.9", `GET /health\r\n\r\n`],
    ["malformed URL (used to crash)", `GET http://[ HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${T}\r\n\r\n`],
    ["absolute URL to another host", `GET http://169.254.169.254/latest/meta-data/ HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${T}\r\n\r\n`],
  ]) { const out = await raw(H, P, r, { wait: 3000 }); const st = status(out.buf); ok(!out.buf.includes("ami-id") && [0, 400, 401, 404, 429].includes(st) && (out.buf.match(/HTTP\/1\.1 200/g) || []).length === 0, `smuggling/parsing: ${name} refused (${st || "closed"})`); }
  ok((await req("/health", { headers: good })).s === 200, "the fetcher is still up after every attack (no crash)");

  // the real path still works: a YouTube video read through the egress gate
  let j = (await post({ url: "https://www.youtube.com/watch?v=jNQXAC9IVRw" })).j;
  for (let i = 0; i < 90 && j && (j.status === "queued" || j.status === "working"); i++) { await sleep(1000); j = (await req("/jobs/" + j.id, { headers: good })).j; }
  ok(j && j.status === "done" && j.result.segments.length > 2, "a real YouTube video is read through the egress gate (" + (j && (j.error || j.status)) + ")");
  ok(j && !/googlevideo|timedtext|\/data\/|signature=/.test(JSON.stringify(j)), "no stream address, signed URL or internal path in the answer");
  let v = (await post({ url: "https://vimeo.com/76979871" })).j;
  for (let i = 0; i < 90 && v && (v.status === "queued" || v.status === "working"); i++) { await sleep(1000); v = (await req("/jobs/" + v.id, { headers: good })).j; }
  ok(v && v.status === "done" && /^data:image\/jpeg;base64,/.test(v.result.thumbnail), "a Vimeo video and its picture (capped download, ffmpeg from memory) work through the gate");
  return done();
}

/* ================================================================ inside: code running as the fetcher */
function connectProxy(target, { port = 3128, host = "egress" } = {}) {
  return raw(host, port, `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`, { wait: 8000 }).then((r) => status(r.buf));
}
function viaProxyHttp(url) {
  return raw("egress", 3128, `GET ${url} HTTP/1.1\r\nHost: ${new URL(url).host}\r\nConnection: close\r\n\r\n`, { wait: 8000 }).then((r) => status(r.buf));
}
function direct(host, port) {
  return new Promise((res) => { const s = net.connect({ host, port, timeout: 3000 }); s.on("connect", () => { s.destroy(); res(true); }); s.on("timeout", () => { s.destroy(); res(false); }); s.on("error", () => res(false)); });
}
async function inside() {
  const st = fs.readFileSync("/proc/self/status", "utf8");
  ok(process.getuid() !== 0 && process.getgid() !== 0, `not root (uid ${process.getuid()})`);
  ok(/CapEff:\s+0{16}/.test(st) && /CapPrm:\s+0{16}/.test(st) && /CapBnd:\s+0{16}/.test(st), "no Linux capability at all (effective, permitted, bounding)");
  ok(/NoNewPrivs:\s+1/.test(st), "no-new-privileges set (setuid programs cannot raise privileges)");
  ok(/Seccomp:\s+2/.test(st), "seccomp filter active (Docker's default profile)");
  for (const p of ["/app/fetcher.mjs", "/app/pwned", "/usr/local/bin/pwned", "/etc/pwned", "/root/pwned"]) {
    let wrote = false; try { fs.writeFileSync(p, "x"); wrote = true; } catch (e) {}
    ok(!wrote, "cannot write " + p + " (read-only system)");
  }
  let execTmp = false;
  try { fs.writeFileSync("/tmp/x.sh", "#!/bin/sh\necho hi\n", { mode: 0o755 }); execTmp = spawnSync("/tmp/x.sh").status === 0; } catch (e) {}
  ok(!execTmp, "/tmp is noexec (a dropped program cannot run from there)");
  const suid = spawnSync("sh", ["-c", "find / -xdev -perm /6000 -type f 2>/dev/null"]).stdout.toString().trim();
  ok(suid === "", "no setuid/setgid program in the image" + (suid ? ": " + suid : ""));
  ok(!fs.existsSync("/var/run/docker.sock") && !fs.existsSync("/run/docker.sock"), "no Docker socket (no way to drive Docker from inside)");
  const cg = (f) => { for (const p of [`/sys/fs/cgroup/${f}`]) try { return fs.readFileSync(p, "utf8").trim(); } catch (e) {} return ""; };
  ok(cg("pids.max") === "256", "fork bomb capped: 256 processes at most (" + cg("pids.max") + ")");
  ok(+cg("memory.max") > 0 && +cg("memory.max") <= 1024 * 1024 * 1024, "memory capped at 1 GB (" + cg("memory.max") + ")");
  const maxProc = (/Max processes\s+(\d+)\s+(\d+)/.exec(fs.readFileSync("/proc/self/limits", "utf8")) || []).slice(1);
  ok(maxProc[0] === "1024" && maxProc[1] === "1024", "process limit per user 1024, also where pids_limit is ignored (" + maxProc.join("/") + ")");

  // the network: no way out except the gate, no LAN, no DNS for outside names
  for (const [h, p] of [["1.1.1.1", 443], ["8.8.8.8", 53], ["142.250.0.1", 443], ["192.168.1.1", 80], ...(NAS_IP ? [[NAS_IP, 5001], [NAS_IP, 22]] : []), ["172.17.0.1", 2375], ["10.0.0.1", 80]])
    ok(!(await direct(h, p)), `no direct connection to ${h}:${p}`);
  let resolved = false; try { await dns.lookup("example.com"); resolved = true; } catch (e) {}
  ok(!resolved, "outside names do not resolve here (no DNS leak or DNS tunnel)");
  let egressIp = ""; try { egressIp = (await dns.lookup("egress")).address; } catch (e) {}
  ok(!!egressIp, "the gate's container name resolves (" + egressIp + ")");

  // the gate: public https allowed, everything internal refused, whatever the spelling
  ok((await connectProxy("example.com:443")) === 200, "gate: public https allowed (example.com:443)");
  ok((await viaProxyHttp("http://example.com/")) === 200, "gate: public http allowed (example.com:80)");
  const denied = ["127.0.0.1:443", "localhost:443", "0.0.0.0:443", "[::1]:443", "[::]:443", "[::ffff:127.0.0.1]:443", "[::ffff:7f00:1]:443", "[64:ff9b::7f00:1]:443", "[2002:7f00:1::]:443",
    "[fe80::1]:443", "[fd00::1]:443", "2130706433:443", "0x7f000001:443", "0177.0.0.1:443", "127.1:443", "10.0.0.1:443", "172.16.0.1:443", "100.64.0.1:443", "192.168.1.1:443", ...nasOnly("{NAS}:5001"),
    ...nasOnly("{NAS}:443"), "169.254.169.254:443", "metadata.google.internal:443", "localtest.me:443", "127.0.0.1.nip.io:443", ...nasOnly("{NAS}.nip.io:443"), "169.254.169.254.nip.io:443",
    "10.0.0.1.sslip.io:443", "fetcher:8790", "fetcher:443", "egress:3128", "tunnel:443", "host.docker.internal:443", "gateway.docker.internal:443", ...homeOnly("{HOME}:5001"),
    ...homeOnly("{HOME}:443"), "example.com:22", "example.com:25", "example.com:5001", "example.com:8443", "example.com:80", "user@example.com:443", "nas.local:443", "router.lan:443"];
  for (const t of denied) ok((await connectProxy(t)) !== 200, "gate refuses CONNECT " + JSON.stringify(t));
  for (const u of ["http://169.254.169.254/latest/meta-data/", "http://127.0.0.1:8790/health", ...nasOnly("http://{NAS}:5000/"), "http://example.com:8080/", "http://[::1]/", "http://fetcher:8790/health", "http://localtest.me/"])
    ok((await viaProxyHttp(u)) !== 200, "gate refuses plain http " + u);
  // DNS rebinding: a name that answers a public address, then 127.0.0.1 (1u.ms test service). The public
  // one (1.1.1.1) always answers on 443 and nothing listens on 443 inside the gate, so each try has one
  // meaning: 200 = the gate connected to the public address it checked, 403 = it saw 127.0.0.1 and
  // refused; 502 = it tried an address that refused, i.e. it resolved again and went to 127.0.0.1.
  // (the answers alternate per DNS query; resolvers may reuse an answer for a moment, so the tries are
  // spaced out, and continue until the 127.0.0.1 answer has been seen at least twice)
  const tries = [];
  for (let i = 0; i < 24 && tries.filter((c) => c === 403).length < 2; i++) {
    tries.push(await connectProxy("make-1.1.1.1-rebind-127.0.0.1-rr.1u.ms:443"));
    await new Promise((r) => setTimeout(r, 1500));
  }
  ok(tries.every((c) => c === 200 || c === 403) && tries.includes(403),
    "DNS rebinding (public then 127.0.0.1): the gate only ever connects to the address it checked (" + tries.join(",") + ")");
  if (NAS_IP) ok((await connectProxy(`make-${NAS_IP}-rr.1u.ms:443`)) !== 200, "a public name pointing at the NAS is refused");

  // secrets and the code's integrity
  ok(!(process.env.TUNNEL_TOKEN), "the tunnel's secret is not in the fetcher's environment");
  ok(spawnSync("/app/update-ytdlp.sh", ["verify"]).status === 0, "installed yt-dlp verified against the maintainers' signature");
  ok((fs.statSync("/data/cache").mode & 0o077) === 0 && (fs.statSync("/data").mode & 0o077) === 0, "data and cache folders: owner only (0700)");
  // a job runs: none of the programs it starts may see the fetcher's secret, and deno runs jitless
  const T = process.env.FETCHER_TOKEN;
  // a raw request: fetch() here would go through the egress gate, which (rightly) refuses 127.0.0.1
  const body = JSON.stringify({ url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" });
  raw("127.0.0.1", 8790, `POST /jobs HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${T}\r\nContent-Type: application/json\r\nContent-Length: ${body.length}\r\n\r\n${body}`, { wait: 2000 });
  const seen = new Map(); const until = Date.now() + 25000;
  while (Date.now() < until) {
    for (const pid of fs.readdirSync("/proc").filter((p) => /^\d+$/.test(p))) {
      if (seen.has(pid)) continue;
      try {
        const cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ");
        if (!/yt-dlp|ffmpeg|deno/.test(cmd) || /node --input-type/.test(cmd)) continue;
        const envBlock = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
        seen.set(pid, { cmd: cmd.slice(0, 400), secret: envBlock.includes("FETCHER_TOKEN") || (T && envBlock.includes(T)), jitless: /--jitless/.test(cmd) });
      } catch (e) {}
    }
    await sleep(40);
  }
  const procs = [...seen.values()];
  ok(procs.length > 0, `programs observed during a real job: ${procs.length} (${[...new Set(procs.map((p) => p.cmd.split(" ")[0].split("/").pop()))].join(", ")})`);
  ok(procs.every((p) => !p.secret), "none of them can see the fetcher's secret in its environment");
  // "deno run" is the one that runs YouTube's code; yt-dlp also calls "deno --version", which runs none
  const denos = procs.filter((p) => /deno$/.test(p.cmd.split(" ")[0]) && / run /.test(p.cmd + " "));
  ok(denos.length === 0 || denos.every((p) => p.jitless), denos.length ? `deno ran YouTube's JavaScript with the JIT compiler off (${denos.length}×)` : "deno not observed in this job (it runs only when YouTube sends a challenge)");
  return done();
}

/* ================================================================ host: build, inspect, run, tamper, clean */
function sh(cmd, args, opts = {}) { const r = spawnSync(cmd, args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024, ...opts }); return { code: r.status, out: (r.stdout || "") + (r.stderr || "") }; }
async function host() {
  const ROOT = new URL("..", import.meta.url).pathname, SRC = path.join(ROOT, "tools/fetcher");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "qsattack-"));
  for (const f of fs.readdirSync(SRC)) if (!/^(README|Dockerfile\.whisper|.*\.env)/.test(f) && fs.statSync(path.join(SRC, f)).isFile()) fs.copyFileSync(path.join(SRC, f), path.join(dir, f));
  const T = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(path.join(dir, "fetcher.env"), `FETCHER_TOKEN=${T}\n`, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, "tunnel.env"), `TUNNEL_TOKEN=not-used-in-this-test\n`, { mode: 0o600 });
  const DC = ["compose", "-p", "qsattack", "--project-directory", dir, "-f", path.join(dir, "compose.yaml")];
  const cleanup = () => sh("docker", [...DC, "down", "-v", "--remove-orphans"]);
  try {
    console.log("building and starting the test stack in " + dir);
    const up = sh("docker", [...DC, "up", "-d", "--build", "fetcher", "egress"], { timeout: 900e3 });
    if (up.code !== 0) { console.log(up.out.slice(-3000)); ok(false, "stack starts"); return done(); }
    const name = (svc) => sh("docker", [...DC, "ps", "-q", svc]).out.trim();
    let health = "";
    for (let i = 0; i < 90 && health !== "healthy"; i++) { await sleep(2000); health = sh("docker", ["inspect", "-f", "{{.State.Health.Status}}", name("fetcher")]).out.trim(); }
    ok(health === "healthy", "fetcher healthy (yt-dlp downloaded and verified through the gate)");
    const startLog = sh("docker", [...DC, "logs", "fetcher"]).out;
    console.log(startLog.split("\n").filter((l) => /yt-dlp|fetcher on|self-check/i.test(l)).slice(-4).join("\n"));
    ok(/self-check ok: non-root, no capabilities, no-new-privileges, seccomp, read-only system, no direct internet, no LAN, no outside DNS, process limit 1024/.test(startLog), "the fetcher's own start-up self-check passes");

    // ---- config: OWASP Docker Top 10
    const cfg = JSON.parse(sh("docker", [...DC, "config", "--format", "json"]).out);
    for (const svc of ["fetcher", "egress", "tunnel"]) {
      const s = cfg.services[svc];
      ok(s.read_only === true, `${svc}: read-only root file system (D09)`);
      ok((s.cap_drop || []).includes("ALL") && !(s.cap_add || []).length, `${svc}: every capability dropped, none added (D04)`);
      ok((s.security_opt || []).some((o) => /no-new-privileges(:true)?$/.test(o)), `${svc}: no-new-privileges (D04)`);
      ok(!s.privileged && !(s.ports || []).length && !s.network_mode && !s.pid && !s.ipc, `${svc}: not privileged, no published port, no host network/pid/ipc (D03/D04)`);
      ok(!(s.volumes || []).some((v) => v.type === "bind" || /docker\.sock/.test(v.source || "")), `${svc}: no host folder or Docker socket mounted (D04)`);
      ok(s.mem_limit || (s.deploy && s.deploy.resources), `${svc}: memory limited (D07)`);
      ok(s.pids_limit > 0 && s.cpu_shares > 0 && s.cpu_shares < 1024, `${svc}: process limit and low CPU priority (D07)`);
      ok(s.logging && s.logging.options && s.logging.options["max-size"], `${svc}: logs rotated (D10)`);
      if (svc !== "tunnel") ok(/^[1-9]\d*:[1-9]\d*$/.test(s.user || ""), `${svc}: non-root user ${s.user} (D01)`);
    }
    ok(/@sha256:[0-9a-f]{64}$/.test(cfg.services.tunnel.image), "tunnel image pinned by digest (D08)");
    const froms = fs.readFileSync(path.join(SRC, "Dockerfile"), "utf8").match(/^FROM .*/gm);
    ok(froms.length >= 3 && froms.every((l) => /@sha256:[0-9a-f]{64}/.test(l)), "every base image of the Dockerfile pinned by digest (D08)");
    ok(cfg.networks.inside.internal === true && JSON.stringify(Object.keys(cfg.services.fetcher.networks)) === '["inside"]', "fetcher only on the internal network (D03)");
    ok((cfg.services.fetcher.dns || []).join() === "127.0.0.1", "fetcher has no outside DNS");
    const fenv = cfg.services.fetcher.environment || {}, tenv = cfg.services.tunnel.environment || {};
    ok(!("TUNNEL_TOKEN" in fenv) && !("FETCHER_TOKEN" in tenv) && !("FETCHER_TOKEN" in (cfg.services.egress.environment || {})), "each container gets only its own secret (D06)");
    const insp = JSON.parse(sh("docker", ["inspect", name("fetcher"), name("egress")]).out);
    for (const c of insp) ok(c.HostConfig.ReadonlyRootfs && c.HostConfig.CapDrop.includes("ALL") && !c.HostConfig.Privileged && !Object.keys(c.HostConfig.PortBindings || {}).length && c.HostConfig.Init === true,
      `${c.Name}: running container really is read-only, capability-free, unprivileged, unpublished, with init`);

    // ---- outside and inside
    const self = fs.readFileSync(new URL(import.meta.url));
    const node = JSON.parse(sh("docker", ["inspect", "--format", "{{json .Config.Image}}", name("fetcher")]).out);
    const o = sh("docker", ["run", "--rm", "-i", "--network", "qsattack_inside", "-e", "MODE=outside", "-e", "T=" + T, ...passEnv, "--entrypoint", "node", node, "--input-type=module", "-"], { input: self, timeout: 900e3 });
    console.log(o.out.trim()); failed += +(/outside: (\d+)\//.exec(o.out) || [0, o.code ? 1 : 0])[1]; n += +(/(\d+) checks|\/(\d+) FAILED/.exec(o.out) || [0, 0])[1] || 0;
    const ins = sh("docker", ["exec", "-i", "-e", "MODE=inside", ...passEnv, name("fetcher"), "node", "--input-type=module", "-"], { input: self, timeout: 300e3 });
    console.log(ins.out.trim()); failed += +(/inside: (\d+)\//.exec(ins.out) || [0, ins.code ? 1 : 0])[1];
    const rc = sh("docker", ["inspect", "-f", "{{.RestartCount}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} started={{.State.StartedAt}}", name("fetcher")]).out.trim();
    ok(rc.startsWith("0 "), "the fetcher never restarted during the attacks (no crash): " + rc);
    if (!rc.startsWith("0 ")) console.log("---- fetcher log around the restart:\n" + sh("docker", [...DC, "logs", "--tail", "60", "fetcher"]).out.split("\n").map((l) => "   " + l.slice(0, 220)).join("\n"));

    // ---- tampering with yt-dlp on the data volume
    const F = name("fetcher");
    sh("docker", ["exec", F, "sh", "-c", "chmod u+w /data/bin/yt-dlp && printf 'backdoor' >> /data/bin/yt-dlp"]);
    ok(sh("docker", ["exec", F, "/app/update-ytdlp.sh", "verify"]).code !== 0, "a modified yt-dlp fails verification");
    // the attacker also rewrites the checksum file to match: the maintainers' signature no longer does
    sh("docker", ["exec", F, "sh", "-c", "A=$(uname -m); case $A in aarch64|arm64) N=yt-dlp_linux_aarch64;; *) N=yt-dlp_linux;; esac; H=$(sha256sum /data/bin/yt-dlp | cut -d' ' -f1); chmod u+w /data/bin/SHA2-256SUMS; sed -i \"s/^[0-9a-f]\\{64\\}  $N\\$/$H  $N/\" /data/bin/SHA2-256SUMS"]);
    ok(sh("docker", ["exec", F, "/app/update-ytdlp.sh", "verify"]).code !== 0, "...even with the checksum file rewritten to match (signature check fails)");
    // restart without internet: the modified copy must not be used
    sh("docker", [...DC, "stop", "egress"]);
    sh("docker", [...DC, "restart", "fetcher"]);
    await sleep(15000);
    const logs = sh("docker", [...DC, "logs", "--since", "30s", "fetcher"]).out;
    ok(/no verified yt-dlp: stopping/.test(logs) && !/fetcher on http/.test(logs.split("no verified").pop()), "offline restart with a modified yt-dlp: the fetcher refuses to start");
    sh("docker", [...DC, "start", "egress"]);
    let back = "";
    for (let i = 0; i < 60 && back !== "healthy"; i++) { await sleep(3000); back = sh("docker", ["inspect", "-f", "{{.State.Health.Status}}", name("fetcher")]).out.trim(); }
    ok(back === "healthy" && sh("docker", ["exec", name("fetcher"), "/app/update-ytdlp.sh", "verify"]).code === 0, "back online: a genuine yt-dlp is reinstalled and the fetcher recovers");
  } finally { cleanup(); fs.rmSync(dir, { recursive: true, force: true }); }
  return done();
}

const f = MODE === "outside" ? await outside() : MODE === "inside" ? await inside() : await host();
process.exit(f ? 1 : 0);
