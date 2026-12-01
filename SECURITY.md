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

## Transcript sources and the fetcher (updated 01/12/2026)

Video sites refuse data-centre servers (Cloudflare and Google Apps Script tested: "Sign in to confirm
you're not a bot"), and a public Invidious server rate-limits after a few videos (8 of 15 in a row,
then nothing). The Worker therefore asks, in order (`SOURCES` in `site/wrangler.jsonc`, `site/src/sources.js`):
the **fetcher** (`tools/fetcher/`, on a home connection, reached through a Cloudflare Tunnel), YouTube
directly, then Invidious.

The fetcher is the most exposed part: a program on the owner's own machine that downloads what a
visitor names. What protects it:

| Risk | What is done |
|---|---|
| Anyone calling it | Reachable only through the tunnel (no port opened on the router; it listens on 127.0.0.1). One bearer token of 64 hex characters, kept in a 0600 file on the machine and in Worker secrets, compared in constant time after hashing; nothing answers without it, `/health` included (tested). |
| SSRF: making it fetch an internal address | Links must be `https://` (http upgraded) on a host of `platforms.js` or a subdomain, with no user, password or port, at most 600 characters; checked in the page, the Worker and the fetcher. yt-dlp runs with `--use-extractors default,-generic` (its "generic" extractor, which opens any address, is off), `--ignore-config`, `--no-playlist`. Tested with 127.0.0.1, 169.254.169.254, 192.168.x, file://, look-alike hosts. |
| Command injection | Programs are started without a shell (`spawn` with an argument list), the link always after `--`, so a link can never be read as an option (`--exec=…` tested). |
| Resource abuse | 3 subtitle jobs at a time, one transcription at a time, 40 jobs queued at most, 120 new jobs per 10 minutes; one job per link (asking again returns the same job); timeouts on every program; audio ≤ 600 MB and ≤ 4 hours; subtitles ≤ 20 MB; request bodies ≤ 2 KB. Per-visitor limits in the Worker as well. |
| Data on the machine | Audio is deleted as soon as it is transcribed (temporary folder removed in a `finally`, tested); transcripts kept 7 days in `~/.quickscript/cache` (mode 0700); the fetcher never sees visitors' addresses, only links. No stream or subtitle address is returned. |
| A compromised fetcher | The Worker treats its answers as untrusted: only known fields, sizes capped, track keys checked, thumbnails accepted only as a JPEG `data:` address (no outside picture can be loaded), text shown with `textContent`. |
| Tools | yt-dlp, ffmpeg, whisper.cpp and cloudflared come from Homebrew; keep them updated (`brew upgrade yt-dlp` when a site changes). Whisper's model and the voice detector come from the whisper.cpp project on Hugging Face (SHA-256 of the model: 394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2). |

Other sites in the list: when they require a sign-in (some Instagram, Facebook, Vimeo videos), the
fetcher says so (`login`); it holds no account and no cookies, by design.

- **Invidious** answers are untrusted too: parsed as text, capped at 12 MB, 10 s timeouts; they
  receive the video id only, from Cloudflare.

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
- Transcripts depend on the fetcher's machine being on and connected. When it is off, YouTube links fall back to Invidious (unreliable) and other sites fail with "The transcript server is unreachable".
- The fetcher runs on the owner's Mac for now: put it on an always-on machine (NAS) for 24/7 service (tools/fetcher/README.md).
