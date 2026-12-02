// Quickscri.pt - the API from outside: what a hostile client may try. Needs the local server
// (wrangler dev on QS_SITE, default http://127.0.0.1:8788). The rate-limit checks run last.
// Usage: node tests/api.test.mjs            (QS_LIVE=1 also asks YouTube for a real video)
const SITE = process.env.QS_SITE || "http://127.0.0.1:8788";
let failed = 0, n = 0;
const ok = (c, m) => { n++; if (!c) { failed++; console.log("FAIL " + m); } else console.log("ok   " + m); };
const SAME = { "sec-fetch-site": "same-origin" };
const get = (path, headers = SAME) => fetch(SITE + path, { headers, redirect: "manual" });
const post = (body, headers = {}) => fetch(SITE + "/api/summary", { method: "POST", headers: { "content-type": "application/json", ...SAME, ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
const err = async (r) => (await r.json().catch(() => ({}))).error;

// other sites' pages may not use the API (their visitors' browsers would say so)
let r = await get("/api/transcript?v=dQw4w9WgXcQ", { origin: "https://evil.example" });
ok(r.status === 403 && (await err(r)) === "origin", "transcript: another site's page refused");
r = await post({ v: "dQw4w9WgXcQ", out: "en" }, { origin: "https://evil.example" });
ok(r.status === 403, "summary: another site's page refused");
r = await get("/api/transcript?v=dQw4w9WgXcQ", { "sec-fetch-site": "cross-site" });
ok(r.status === 403, "transcript: cross-site request refused");

// input checks
for (const v of ["", "short", "dQw4w9WgXcQx", "../../../etc", "dQw4w9WgXc%3C", "https://www.youtube.com/watch?v=dQw4w9WgXcQ"]) {
  r = await get("/api/transcript?v=" + encodeURIComponent(v));
  ok(r.status === 400 && (await err(r)) === "invalid", `transcript: id ${JSON.stringify(v)} refused`);
}
// links of other sites: only the listed ones (the fetcher could otherwise be sent anywhere)
for (const u of ["https://evil.example/video", "http://127.0.0.1:8790/health", "http://169.254.169.254/latest/meta-data/", "file:///etc/passwd", "https://vimeo.com.evil.example/1", "https://youtube.com/@channel"]) {
  r = await get("/api/transcript?url=" + encodeURIComponent(u));
  ok(r.status === 400 && ["unsupported", "invalid"].includes(await err(r)), "link refused: " + u);
}
r = await get("/api/transcript?url=" + encodeURIComponent("https://vimeo.com/" + "1".repeat(700)));
ok(r.status === 400, "link over 600 characters refused");
r = await post({ url: "https://evil.example/video", out: "en" });
ok(r.status === 400, "summary: link of an unlisted site refused");
// speech recognition: only for the fetcher (its token), never for a visitor or another site
r = await fetch(SITE + "/api/asr", { method: "POST", headers: { "content-type": "audio/mpeg" }, body: new Uint8Array(1000) });
ok(r.status === 401, "asr without the fetcher's token refused (401)");
r = await fetch(SITE + "/api/asr", { method: "POST", headers: { "content-type": "audio/mpeg", origin: SITE, authorization: "Bearer " + "x".repeat(64) }, body: new Uint8Array(1000) });
ok(r.status === 401, "asr from the site's own page with a made-up token refused (401)");
r = await fetch(SITE + "/api/asr?engine=voxtral", { method: "POST", headers: { "content-type": "audio/mpeg" }, body: new Uint8Array(1000) });
ok(r.status === 401, "Voxtral (Bedrock) speech recognition without the fetcher's token refused (401)");
// the Worker's OpenID Connect documents (for AWS STS): public, and never the private key
r = await fetch(SITE + "/.well-known/jwks.json");
const jw = await r.text();
ok(r.status === 200 && /"kty":"RSA"/.test(jw) && !/"(d|p|q|dp|dq|qi)":/.test(jw), "JWKS published, public parts only");
r = await fetch(SITE + "/.well-known/openid-configuration");
const oc = await r.json().catch(() => ({}));
ok(r.status === 200 && /\/\.well-known\/jwks\.json$/.test(oc.jwks_uri || "") && oc.issuer, "OIDC discovery document");
r = await fetch(SITE + "/.well-known/anything-else");
ok(r.status === 404, "other /.well-known paths: 404");
r = await fetch(SITE + "/api/asr");
ok(r.status === 405, "asr: GET refused");
r = await get("/api/transcript?v=dQw4w9WgXcQ&track=" + encodeURIComponent("https://evil.example/"));
ok(r.status === 400, "transcript: track that is not a track key refused");
r = await fetch(SITE + "/api/transcript?v=dQw4w9WgXcQ", { method: "POST", headers: SAME });
ok(r.status === 405, "transcript: POST refused");
r = await get("/api/summary");
ok(r.status === 405, "summary: GET refused");
r = await post("v=dQw4w9WgXcQ&out=en", { "content-type": "application/x-www-form-urlencoded" });
ok(r.status === 400, "summary: form body refused (JSON only)");
r = await post({ v: "dQw4w9WgXcQ", out: "en", pad: "x".repeat(5000) });
ok(r.status === 400, "summary: body over 1 KB refused");
r = await post({ v: "dQw4w9WgXcQ", out: "klingon" });
ok(r.status === 400, "summary: unknown output language refused");
r = await post([1, 2]);
ok(r.status === 400, "summary: JSON that is not an object refused");
r = await post("{broken");
ok(r.status === 400, "summary: broken JSON refused");
r = await get("/api/anything");
ok(r.status === 404, "unknown API address: 404");

// headers of the API's answers
r = await get("/api/transcript?v=short");
ok(r.headers.get("x-content-type-options") === "nosniff" && /sandbox/.test(r.headers.get("content-security-policy") || "") && /no-store/.test(r.headers.get("cache-control") || ""),
  "API answers: nosniff, sandboxed CSP, no-store");

// the youtube.com-style shortcut: always to this site, only a checked id and a number of seconds
r = await get("/watch?v=dQw4w9WgXcQ&t=90s", {});
ok(r.status === 302 && r.headers.get("location") === "/?v=dQw4w9WgXcQ&t=90", "/watch?v=…&t=90s redirects to the home page");
r = await get("/watch?v=%22%3E%3Cscript%3E&t=javascript:alert(1)", {});
ok(r.status === 302 && r.headers.get("location") === "/", "/watch with a bad id and time: plain home page");
r = await get("/shorts/dQw4w9WgXcQ", {});
ok(r.status === 302 && r.headers.get("location") === "/?v=dQw4w9WgXcQ", "/shorts/<id> redirects");
r = await get("/watch?v=dQw4w9WgXcQ&next=//evil.example", {});
ok(!/evil/.test(r.headers.get("location") || ""), "no open redirect");

// static pages: security headers
r = await get("/", {});
const csp = r.headers.get("content-security-policy") || "";
ok(r.status === 200 && /script-src 'self'/.test(csp) && /frame-ancestors 'none'/.test(csp) && !/unsafe/.test(csp) && /connect-src 'self';/.test(csp), "home page: strict CSP, no unsafe-*");
ok(r.headers.get("x-frame-options") === "DENY" && r.headers.get("x-content-type-options") === "nosniff", "home page: frame and sniffing protection");
const page = await r.text();
ok(!/<script>(?!\s*$)/.test(page.replace(/<script type="application\/(ld\+)?json"[^>]*>[\s\S]*?<\/script>/g, "")), "no inline script on the page");

if (process.env.QS_LIVE) {
  r = await get("/api/transcript?v=jNQXAC9IVRw");
  const j = await r.json();
  ok(r.status === 200 && j.title === "Me at the zoo" && j.segments.length > 2, "live: a real transcript from YouTube");
  r = await get("/api/transcript?v=aaaaaaaaaaa");
  ok(r.status === 404 && (await err(r)) === "unavailable", "live: a video that does not exist");
}

// per-visitor limits (last: they leave the limit used up for a minute)
let limited = false;
for (let i = 0; i < 10 && !limited; i++) { r = await post({ v: "bad" }); limited = r.status === 429; }
ok(limited, "summary: more than 6 requests a minute refused (429)");
limited = false;
for (let i = 0; i < 75 && !limited; i++) { r = await get("/api/transcript?v=bad"); limited = r.status === 429; }
ok(limited, "transcript: more than 60 requests a minute refused (429)");

console.log(failed ? `${failed}/${n} FAILED` : `all ${n} API tests passed`);
process.exit(failed ? 1 : 0);
