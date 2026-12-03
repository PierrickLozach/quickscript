/* Quickscri.pt - Amazon Bedrock from the Worker, with no AWS key stored anywhere.
 *
 * The AWS organisation forbids IAM users (so no access keys). Instead the Worker is its own OpenID
 * Connect identity provider: it publishes a public key at /.well-known/jwks.json (AWS_OIDC_PUBLIC_JWK,
 * a plain variable) and signs a 5-minute token with the private key (AWS_OIDC_KEY, a Worker secret).
 * STS trades that token for 15-minute credentials of the role AWS_ROLE_ARN, which may only invoke the
 * models listed in its policy (tools/aws/). If the private key ever leaked, it would only let someone
 * call those two models, until the key is replaced or the role deleted.
 *
 * No SDK: SigV4 signing and Bedrock's binary event stream are implemented here (Web Crypto only). */

const enc = new TextEncoder(), dec = new TextDecoder();
const b64url = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const b64urlStr = (s) => b64url(enc.encode(s));
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
const sha256 = async (data) => hex(await crypto.subtle.digest("SHA-256", typeof data === "string" ? enc.encode(data) : data));
async function hmac(key, data) {
  const k = await crypto.subtle.importKey("raw", typeof key === "string" ? enc.encode(key) : key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(data));
}

/** Whether Bedrock is set up for this Worker (secret and variables present). */
export const awsReady = (env) => !!(env && env.AWS_OIDC_KEY && env.AWS_OIDC_PUBLIC_JWK && env.AWS_ROLE_ARN && env.AWS_OIDC_ISSUER);

/* ---------------------------------------------------------------- the Worker as an OIDC issuer */
export function publicJwk(env) {
  const j = JSON.parse(env.AWS_OIDC_PUBLIC_JWK);
  // only the public parts, whatever the variable holds
  return { kty: "RSA", n: j.n, e: j.e, kid: j.kid, alg: "RS256", use: "sig" };
}
export function discovery(env) {
  const iss = env.AWS_OIDC_ISSUER;
  return { issuer: iss, jwks_uri: iss + "/.well-known/jwks.json", response_types_supported: ["id_token"],
           subject_types_supported: ["public"], id_token_signing_alg_values_supported: ["RS256"], claims_supported: ["sub", "aud", "exp", "iat", "iss"] };
}
export const SUBJECT = "quickscript-worker";
export async function identityToken(env, now = Date.now()) {
  const jwk = JSON.parse(env.AWS_OIDC_KEY);
  const key = await crypto.subtle.importKey("jwk", { ...jwk, alg: "RS256", ext: false }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const iat = Math.floor(now / 1000);
  const head = b64urlStr(JSON.stringify({ alg: "RS256", typ: "JWT", kid: publicJwk(env).kid }));
  const body = b64urlStr(JSON.stringify({ iss: env.AWS_OIDC_ISSUER, sub: SUBJECT, aud: "sts.amazonaws.com", iat, nbf: iat - 30, exp: iat + 300,
                                          jti: crypto.randomUUID() }));
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, enc.encode(head + "." + body));
  return head + "." + body + "." + b64url(sig);
}

/* ---------------------------------------------------------------- temporary credentials (cached) */
let cached = null;
const tag = (xml, name) => { const m = xml.match(new RegExp(`<${name}>([^<]+)</${name}>`)); return m ? m[1] : ""; };
export async function credentials(env) {
  if (cached && cached.expires - Date.now() > 120e3 && cached.role === env.AWS_ROLE_ARN) return cached;
  const region = env.AWS_REGION || "us-west-2";
  const form = new URLSearchParams({ Action: "AssumeRoleWithWebIdentity", Version: "2011-06-15", RoleArn: env.AWS_ROLE_ARN,
                                     RoleSessionName: "quickscript", DurationSeconds: "900", WebIdentityToken: await identityToken(env) });
  const r = await fetch(`https://sts.${region}.amazonaws.com/`, { method: "POST", body: form.toString(), redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded" }, signal: AbortSignal.timeout(10e3) });
  const xml = await r.text();
  if (!r.ok) throw new Error("aws_sts " + r.status + " " + (tag(xml, "Code") || "") + " " + (tag(xml, "Message") || "").slice(0, 200));
  cached = { role: env.AWS_ROLE_ARN, id: tag(xml, "AccessKeyId"), secret: tag(xml, "SecretAccessKey"), token: tag(xml, "SessionToken"),
             expires: Date.parse(tag(xml, "Expiration")) || Date.now() + 600e3 };
  if (!cached.id || !cached.secret || !cached.token) { cached = null; throw new Error("aws_sts no credentials"); }
  return cached;
}
export const forgetCredentials = () => { cached = null; };

/* ---------------------------------------------------------------- SigV4 */
const rfc3986 = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
/** Signs a request (headers returned). creds: { id, secret, token? }. */
export async function sign({ method, url, headers = {}, body = "", region, service, creds, now = new Date() }) {
  const u = new URL(url);
  const amz = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const day = amz.slice(0, 8);
  const payloadHash = await sha256(body);
  const h = { ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()])), host: u.host, "x-amz-date": amz };
  if (creds.token) h["x-amz-security-token"] = creds.token;
  const names = Object.keys(h).sort();
  // non-S3 services: each path segment is URI-encoded once more
  const path = u.pathname.split("/").map((s) => rfc3986(decodeURIComponent(s))).map((s) => (service === "s3" ? s : rfc3986(s))).join("/") || "/";
  const query = [...u.searchParams].map(([k, v]) => [rfc3986(k), rfc3986(v)]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : 1)).map((p) => p.join("=")).join("&");
  const canonical = [method, path, query, names.map((n) => `${n}:${h[n]}\n`).join(""), names.join(";"), payloadHash].join("\n");
  const scope = `${day}/${region}/${service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amz, scope, await sha256(canonical)].join("\n");
  const kDate = await hmac("AWS4" + creds.secret, day), kRegion = await hmac(kDate, region), kService = await hmac(kRegion, service), kSign = await hmac(kService, "aws4_request");
  const signature = hex(await hmac(kSign, toSign));
  return { ...h, authorization: `AWS4-HMAC-SHA256 Credential=${creds.id}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}` };
}

async function bedrock(env, path, payload, accept) {
  const region = env.AWS_REGION || "us-west-2";
  const url = `https://bedrock-runtime.${region}.amazonaws.com${path}`;
  const body = JSON.stringify(payload);
  for (let attempt = 0; attempt < 2; attempt++) {
    const creds = await credentials(env);
    const headers = await sign({ method: "POST", url, body, region, service: "bedrock", creds, headers: { "content-type": "application/json", accept } });
    delete headers.host;
    const r = await fetch(url, { method: "POST", body, headers, redirect: "manual", signal: AbortSignal.timeout(120e3) });
    if (r.ok) return r;
    const txt = (await r.text()).slice(0, 500);
    if ((r.status === 403 || r.status === 401) && attempt === 0 && /expired|security token/i.test(txt)) { forgetCredentials(); continue; }
    throw new Error(`aws_bedrock ${r.status} ${r.headers.get("x-amzn-errortype") || ""} ${txt}`);
  }
}

/* ---------------------------------------------------------------- Bedrock's binary event stream */
const MAX_FRAME = 1024 * 1024;
function headersOf(bytes) {
  const out = {}; const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); let i = 0;
  while (i < bytes.length) {
    const n = bytes[i]; const name = dec.decode(bytes.subarray(i + 1, i + 1 + n)); i += 1 + n;
    const type = bytes[i++];
    if (type === 7 || type === 6) { const len = dv.getUint16(i); const v = bytes.subarray(i + 2, i + 2 + len); out[name] = type === 7 ? dec.decode(v) : v; i += 2 + len; }
    else if (type === 0 || type === 1) out[name] = type === 0;
    else i += { 2: 1, 3: 2, 4: 4, 5: 8, 8: 8, 9: 16 }[type] ?? bytes.length;   // numbers, dates, ids: not needed
  }
  return out;
}
/** Frames of application/vnd.amazon.eventstream as { headers, payload } (payload: parsed JSON). */
export function eventFrames() {
  let buf = new Uint8Array(0);
  return new TransformStream({
    transform(chunk, ctl) {
      const joined = new Uint8Array(buf.length + chunk.length); joined.set(buf); joined.set(chunk, buf.length); buf = joined;
      while (buf.length >= 12) {
        const dv = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
        const total = dv.getUint32(0), hlen = dv.getUint32(4);
        if (total < 16 || total > MAX_FRAME || hlen > total - 16) throw new Error("aws_stream bad frame");
        if (buf.length < total) break;
        const headers = headersOf(buf.subarray(12, 12 + hlen));
        let payload = null; try { payload = JSON.parse(dec.decode(buf.subarray(12 + hlen, total - 4))); } catch (e) {}
        ctl.enqueue({ headers, payload });
        buf = buf.slice(total);
      }
    },
  });
}

/** ConverseStream -> the reply's text as it is written; ends with U+001E when the model finished. */
export async function converseText(env, modelId, system, user, { maxTokens = 1400, temperature = 0.3 } = {}) {
  const r = await bedrock(env, `/model/${encodeURIComponent(modelId)}/converse-stream`, {
    system: [{ text: system }], messages: [{ role: "user", content: [{ text: user }] }],
    // newer Claude models refuse "temperature" (they choose it themselves)
    inferenceConfig: /anthropic\.claude/.test(modelId) ? { maxTokens } : { maxTokens, temperature },
  }, "application/vnd.amazon.eventstream");
  let wrote = 0, done = false;
  return r.body.pipeThrough(eventFrames()).pipeThrough(new TransformStream({
    transform({ headers, payload }, ctl) {
      if (headers[":message-type"] === "exception" || headers[":message-type"] === "error") {
        throw new Error("aws_stream " + (headers[":exception-type"] || headers[":error-code"] || "") + " " + String(payload && payload.message || "").slice(0, 200));
      }
      const t = headers[":event-type"];
      if (t === "contentBlockDelta" && payload && payload.delta && typeof payload.delta.text === "string" && wrote < 20000) {
        wrote += payload.delta.text.length; ctl.enqueue(enc.encode(payload.delta.text));
      }
      if (t === "messageStop") done = !(payload && /max_tokens|model_context_window_exceeded/.test(String(payload.stopReason)));   // cut off by the limit = not complete
    },
    flush(ctl) { if (done && wrote) ctl.enqueue(enc.encode("\u001e")); },
  }));
}

/** Speech to text with Voxtral (InvokeModel, OpenAI-style body): one short MP3 piece -> plain text. */
const langName = (code) => { try { return new Intl.DisplayNames(["en"], { type: "language" }).of(code) || code; } catch (e) { return code; } };
/** lang: the video's language when known (ISO code): without it, Voxtral sometimes translates a piece into English. */
export async function voxtralText(env, modelId, mp3, lang = "") {
  const bytes = new Uint8Array(mp3);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  const r = await bedrock(env, `/model/${encodeURIComponent(modelId)}/invoke`, {
    messages: [{ role: "user", content: [
      { type: "input_audio", input_audio: { data: btoa(bin), format: "mp3" } },
      { type: "text", text: (/^[a-z]{2,3}$/.test(lang) ? `The speech is in ${langName(lang)}. Transcribe it verbatim in ${langName(lang)}, even where a few words are in another language. ` : "Transcribe this audio verbatim, in the language that is spoken. ") +
          "Never translate. Do not summarise, comment or add anything. If there is no speech, output exactly: [no speech]" },
    ] }], max_tokens: 1500, temperature: 0,
  }, "application/json");
  const j = await r.json();
  return String((j && j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content) || "").replace(/\s+/g, " ").trim().slice(0, 8000);
}
