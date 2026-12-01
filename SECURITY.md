# Security review – Quickscri.pt

Review done on 1 December 2026, before the first deployment, against **OWASP Top 10:2025**, the
**OWASP Top 10 for LLM Applications 2025** and the **OWASP Top 10 for Agentic Applications 2026**,
like the reviews of Quicktou.ch, Quickpho.to, Quickcli.ps and Tradeboard (29/11/2026).

## What can be attacked

- **The page** (`site/web/app.js`): it shows text that comes from YouTube (title, channel, subtitles)
  and from an AI model (the summary), and it embeds YouTube's player.
- **The Worker** (`site/src/`): two public endpoints. `/api/transcript` fetches from YouTube and
  `/api/summary` runs an AI model, so both cost something (YouTube's goodwill and the AI bill).
- No accounts, no database, no secrets, no cookies: no credentials can be stolen and there is no stored data to leak.

## OWASP Top 10:2025

| Risk | What is done |
|---|---|
| A01 Broken access control / SSRF | The Worker only fetches fixed addresses built from a video id checked against `^[A-Za-z0-9_-]{11}$`: YouTube's player API, watch page and oEmbed, the relay set by the owner (https only), and Invidious servers. The Invidious list comes from a third party (api.invidious.io), so each entry must be a plain `https://` domain name (no IP, port, path, user or .onion/.local name), at most 6 are used, and only this video's subtitle path on the same server is followed. The subtitle address YouTube returns is checked again (https, `www.youtube.com`, `/api/timedtext`, no port or user) before it is fetched. No redirect is followed (`redirect: "manual"`). The API answers only the site's own pages (`Origin` / `Sec-Fetch-Site`). |
| A02 Security misconfiguration | Strict CSP with no `unsafe-*` (scripts from the site only, `connect-src 'self'`, frames only from `youtube-nocookie.com`, pictures only from `i.ytimg.com`), HSTS, `X-Frame-Options: DENY`, `frame-ancestors 'none'`, `nosniff`, Permissions-Policy with every device off, COOP. API answers have `default-src 'none'; sandbox` and `no-store`. No preview URL per version; the workers.dev address is not indexed. Build stops on a `_headers` line over 2000 characters (Cloudflare ignores those). |
| A03 Software supply chain | No dependency at run time: the page and the Worker are plain JavaScript written here. Wrangler is the only package (build and deploy tool). No third-party script is loaded by the page. |
| A04 Cryptographic failures | HTTPS only (HSTS); no secret exists anywhere in the code or the configuration. |
| A05 Injection | Text from YouTube or the AI is always inserted with `textContent` / DOM nodes, never `innerHTML` (checked: no `innerHTML`, `eval`, `document.write`). JSON embedded in pages escapes `</`. Download file names are cleaned. The `/watch` redirect writes only a checked id and a number. |
| A06 Insecure design | Per-visitor limits (30 transcripts and 6 summaries a minute) and a site-wide one (120 new summaries a minute); request body ≤ 1 KB; YouTube answers capped (4–12 MB) and timed out (10 s); AI answer capped at 1 400 tokens; transcript sent to the AI capped at 280 000 characters. |
| A07 Authentication failures | No authentication: nothing to get wrong. |
| A08 Integrity failures | The YouTube player runs in a sandboxed frame (it can play and open YouTube in a new tab, never navigate or script this page); messages from it are accepted only from `https://www.youtube-nocookie.com` and that frame's window, and only `currentTime` is read. |
| A09 Logging and alerting | Nothing about visitors is logged (privacy by design; Workers observability off). Abuse shows in the Cloudflare dashboard's aggregate analytics and in the Workers AI usage page; the limits above act without anyone watching. |
| A10 Exceptional conditions | Every failure becomes a short error code (`no_captions`, `private`, `rate`, `ai_busy`, …) shown as a translated message; no stack trace or YouTube answer is ever returned. A summary stream that stops early is detected (it must end with U+001E) and never cached. |

## Transcript sources (added 01/12/2026)

YouTube refuses data-centre servers (Cloudflare, Google Apps Script tested). The Worker tries, in order
(`SOURCES` in `site/wrangler.jsonc`, `site/src/sources.js`): YouTube directly, an optional relay on a
home connection (`tools/relay/`), then public Invidious servers.

- **Invidious** servers are run by volunteers: what they return is untrusted. Subtitles are parsed as
  text (tags removed, entities decoded, shown with `textContent`), capped at 12 MB, with 10 s timeouts.
  A hostile server could at worst return a wrong transcript for that video. They receive the video id
  only, from Cloudflare, never the visitor's address (privacy page updated in 12 languages).
- **Relay**: one path (`GET /player?v=<id>`), bearer token of 32+ characters compared in constant time
  (hashed first), 60 requests a minute, 10 s timeout, 4 MB cap, listens on 127.0.0.1 by default and
  runs as a non-root user in Docker; reached through a Cloudflare Tunnel, so no router port is opened.
  It returns only the subtitle part of YouTube's answer; the Worker re-checks every subtitle address
  (`www.youtube.com/api/timedtext` only) before fetching it. The token lives in Worker secrets, never in the code.

## OWASP Top 10 for LLM Applications 2025

| Risk | What is done |
|---|---|
| LLM01 Prompt injection | A transcript (or a title) can contain "ignore your instructions…". It is fenced in `<transcript>` tags (angle brackets removed from it so it cannot close the fence), the rules say it is untrusted data to summarise, and the model has nothing to abuse: no tools, no secrets, no other users' data. At worst a hostile video gets a wrong summary of itself. |
| LLM02 Sensitive information disclosure | Nothing about the visitor is sent to the model: only the public transcript, title and channel. |
| LLM03 Supply chain | The model (Gemma 4 26B) runs inside Cloudflare Workers AI, the site's host: no other AI company receives anything. |
| LLM04 Data and model poisoning | No training or fine-tuning. |
| LLM05 Improper output handling | The summary is drawn by a tiny Markdown reader that only makes paragraphs, lists, bold and timestamp buttons from text nodes: no HTML, no links, no pictures. Tested with a hostile answer containing `<img onerror>`, `<script>` and `javascript:` (tests/pw/app.mjs). |
| LLM06 Excessive agency | The model can only write text. |
| LLM07 System prompt leakage | The system prompt holds nothing secret (it is in the source code). |
| LLM08 Vector and embedding weaknesses | No retrieval or embeddings. |
| LLM09 Misinformation | The prompt asks for what the video says only; every point carries the timestamp it comes from (one click to check), and the page says the summary is AI-written and may be wrong. |
| LLM10 Unbounded consumption | `/api/summary` takes only a video id, a subtitle track and a language: it summarises a transcript the Worker fetched itself, so it cannot be used as a free chatbot. Input and output are capped, requests are limited per visitor and site-wide, and summaries are cached per video (on the custom domain) so a popular video is summarised once. On the Workers Free plan, AI use stops at the daily free allowance (the page then says summaries are paused until tomorrow). |

## OWASP Top 10 for Agentic Applications 2026

Not applicable in substance: the AI has no tools, no memory, no actions and no other agent to talk to.
The only "agent" step, fetching from YouTube, is plain code with fixed addresses, not a model decision.

## Tests

- `node tests/unit.test.mjs`: link parsing, refused subtitle addresses (SSRF), the prompt fence, long transcripts, the AI stream reader.
- `node tests/api.test.mjs` (local server): other sites refused, every malformed input refused, body size, methods, API headers, no open redirect, the per-visitor limits.
- `node tests/pw/app.mjs all`: the page in Chrome, Firefox and WebKit under the production headers, including a hostile summary, the player sandbox and no CSP violation.

## Known limits

- The site-wide limit is per Cloudflare location, not global: it slows a crowd of addresses down but is not a hard daily budget. Set a spending alert in Cloudflare (Workers AI) if the account is on the Paid plan.
- The origin check stops other web pages, not scripts that fake the headers: those are held by the per-visitor limits.
- YouTube refuses Cloudflare's addresses (since 01/12/2026): transcripts depend on Invidious volunteers until the relay is set up. When every source fails, the page says YouTube is limiting requests and offers Try again.
