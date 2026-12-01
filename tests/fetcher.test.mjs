// Quickscri.pt - the fetcher from outside: what a hostile client may try. Starts its own fetcher on
// port 8799 with a test token (real yt-dlp, so one real YouTube video is read at the end).
// Usage: node tests/fetcher.test.mjs
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const PORT = 8799, B = `http://127.0.0.1:${PORT}`, TOKEN = "t".repeat(40);
const data = fs.mkdtempSync(path.join(os.tmpdir(), "qs-fetcher-test-"));
const proc = spawn(process.execPath, [new URL("../tools/fetcher/fetcher.mjs", import.meta.url).pathname], {
  env: { ...process.env, FETCHER_TOKEN: TOKEN, PORT: String(PORT), FETCHER_DATA: data, PATH: "/opt/homebrew/bin:" + process.env.PATH, WHISPER_MODEL: path.join(os.homedir(), ".quickscript/models/ggml-large-v3-turbo-q5_0.bin") },
  stdio: ["ignore", "pipe", "pipe"] });
let failed = 0, n = 0;
const ok = (c, m) => { n++; if (!c) { failed++; console.log("FAIL " + m); } else console.log("ok   " + m); };
const H = { authorization: "Bearer " + TOKEN, "content-type": "application/json" };
const post = (body, headers = H) => fetch(B + "/jobs", { method: "POST", headers, body: typeof body === "string" ? body : JSON.stringify(body) });
for (let i = 0; i < 50; i++) { try { await fetch(B + "/health"); break; } catch (e) { await new Promise((r) => setTimeout(r, 100)); } }

try {
  // no token, a wrong one, one in the wrong place
  for (const h of [{}, { authorization: "Bearer wrong" }, { authorization: "Basic " + btoa("x:" + TOKEN) }, { authorization: "Bearer " + TOKEN + "x" }]) {
    const r = await fetch(B + "/health", { headers: h }); ok(r.status === 401, "token refused: " + (Object.values(h)[0] || "none").slice(0, 20));
  }
  let r = await fetch(B + "/jobs?token=" + TOKEN, { method: "POST", body: "{}" }); ok(r.status === 401, "token in the address refused");
  r = await fetch(B + "/health", { headers: H }); ok(r.status === 200, "right token accepted");

  // links that are not a listed video site: refused before yt-dlp runs (SSRF)
  for (const url of ["http://127.0.0.1:8790/health", "http://169.254.169.254/latest/meta-data/", "file:///etc/passwd", "https://evil.example/video.mp4",
    "https://vimeo.com.evil.example/1", "https://192.168.1.1/", "--exec=touch /tmp/pwned", "ytsearch:hello", "https://u:p@youtube.com/watch?v=dQw4w9WgXcQ",
    "https://youtube.com:8443/watch?v=dQw4w9WgXcQ", " ", "x".repeat(700)]) {
    r = await post({ url }); const j = await r.json();
    ok(r.status === 400 && j.error === "unsupported", "link refused: " + url.slice(0, 45));
  }
  ok(!fs.existsSync("/tmp/pwned"), "no command run from a link");
  r = await post({ url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ", track: "../../etc" }); ok(r.status === 400, "bad track refused");
  r = await post("x".repeat(5000)); ok(r.status === 400, "body over 2 KB refused");
  r = await post("{not json"); ok(r.status === 400, "broken JSON refused");
  r = await post({ link: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" }); ok(r.status === 400, "missing url refused");
  r = await fetch(B + "/jobs/../../etc/passwd", { headers: H }); ok(r.status === 404, "job path traversal: 404");
  r = await fetch(B + "/jobs/" + "a".repeat(24), { headers: H }); ok(r.status === 404, "unknown job: 404");
  r = await fetch(B + "/anything", { headers: H }); ok(r.status === 404, "unknown path: 404");
  r = await fetch(B + "/health", { method: "DELETE", headers: H }); ok(r.status === 404, "other methods: 404");

  // a real video: the job is created once and returned again (no duplicate work), then finishes
  const url = "https://www.youtube.com/watch?v=jNQXAC9IVRw";
  const a = await (await post({ url })).json(), b = await (await post({ url: "youtu.be/jNQXAC9IVRw".replace(/^/, "https://www.youtube.com/watch?v=jNQXAC9IVRw&x=") })).json();
  const c = await (await post({ url })).json();
  ok(/^[0-9a-f]{24}$/.test(a.id) && a.id === c.id, "the same link gives the same job");
  let j = c;
  for (let i = 0; i < 60 && (j.status === "queued" || j.status === "working"); i++) { await new Promise((res) => setTimeout(res, 1000)); j = await (await fetch(B + "/jobs/" + a.id, { headers: H })).json(); }
  ok(j.status === "done" && j.result.title === "Me at the zoo" && j.result.segments.length > 2 && !j.result.transcribed, "real video read from its subtitles");
  ok(!JSON.stringify(j).includes("googlevideo") && !JSON.stringify(j).includes("timedtext"), "no stream or subtitle address leaves the fetcher");
  ok(fs.readdirSync(path.join(data, "work")).length === 0, "temporary files deleted");
  ok((fs.statSync(path.join(data, "cache")).mode & 0o077) === 0, "cache folder readable by its owner only");
  void b;
} finally { proc.kill(); fs.rmSync(data, { recursive: true, force: true }); }
console.log(failed ? `${failed}/${n} FAILED` : `all ${n} fetcher tests passed`);
process.exit(failed ? 1 : 0);
