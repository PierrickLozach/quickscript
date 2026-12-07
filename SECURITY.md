# Security review – Quickscri.pt

Review done on 1 December 2026, before the first deployment, against **OWASP Top 10:2025**, the
**OWASP Top 10 for LLM Applications 2025** and the **OWASP Top 10 for Agentic Applications 2026**,
like the reviews of Quicktou.ch, Quickpho.to, Quickcli.ps and Tradeboard (29/11/2026).

## Reporting a vulnerability

Please report it privately through **[GitHub → Security → Report a vulnerability](https://github.com/PierrickLozach/quickscript/security/advisories/new)**
(also linked from `/.well-known/security.txt` on the site). Do not open a public issue.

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

**Speech recognition** (videos without subtitles) is done by the Worker, not the home machine:
`POST /api/asr` takes one MP3 piece (≤ 8 MB, `audio/mpeg` only, 10 minutes of audio) and streams it to
Whisper large-v3-turbo on Workers AI. It answers only the fetcher: the same 64-character token,
compared in constant time (SHA-256 then XOR); without it, 401 (tested, the site's own origin included),
so no visitor can use it to run up the AI bill. It counts against the same free daily Workers AI
allowance as the summaries; when that is spent, a fetcher without local Whisper reports `ai_quota`.

## The NAS stack (02/12/2026): threat model and what stops each attack

The fetcher downloads what strangers name and runs yt-dlp, ffmpeg and deno (which executes YouTube's
own JavaScript) on the owner's NAS. So the design assumes **one of those programs can be exploited**
and makes sure that even then nothing on the NAS or the home network is reachable.

```
  internet ── egress ──┐            egress: the only way out (public addresses, https 443 / http 80)
  Cloudflare ── tunnel ─┤ "inside":  internal Docker network, no gateway: no LAN, no internet, no NAS
               fetcher ─┘            fetcher: no published port, no DNS for outside names
```

| OWASP Docker Top 10 | What is done (tools/fetcher/compose.yaml, Dockerfile) |
|---|---|
| D01 user mapping | Every container runs as a non-root user (1000, cloudflared's 65532). |
| D02 patch management | Base images pinned by digest and rebuilt on purpose; `apt-get upgrade` at build; yt-dlp updated daily but only when signed (below). |
| D03 network segmentation | The fetcher is only on an `internal` network: no route to the LAN (192.168.x), the NAS, the router or the internet. Its only way out is the egress gate, which refuses private, loopback, link-local, CGNAT, multicast, reserved and IPv4-in-IPv6 addresses, single-label and local names, the home's own public address (hairpin to DSM), and every port but 443 (CONNECT) and 80 (plain http). It resolves names itself and connects to the checked address (no DNS rebinding). The fetcher cannot resolve outside names (`dns: 127.0.0.1`), so no DNS tunnel either. |
| D04 secure defaults | `read_only` root file system, `cap_drop: ALL`, `no-new-privileges`, Docker's default seccomp profile, no setuid/setgid program left in the image, no published port, no host network/PID/IPC, no Docker socket, no host folder mounted, `init` to reap killed child programs. |
| D05 security context | `/tmp` is a 64 MB tmpfs mounted `noexec,nosuid,nodev`; data in a Docker volume owned by the user (0700). |
| D06 secrets | `fetcher.env` (FETCHER_TOKEN, ASR_URL) and `tunnel.env` (TUNNEL_TOKEN) in `/volume1/docker/quickscript-secrets` (administrators only), never in the folder Synology Drive syncs, never in git; each container gets only its own. The fetcher removes its secret from its environment at start and starts yt-dlp/ffmpeg/deno with a minimal environment without it (checked on a real job: 0 of the programs observed could see it). Token rotated on 02/12/2026. |
| D07 resources | Memory (1 GB / 256 MB), processes (pids_limit 256 / 64, and `ulimit nproc` 1024 per user because Synology's kernel ignores pids_limit), file limits, low CPU priority (cpu_shares 512 / 256: DSM and the other containers come first; Synology's kernel has no hard CPU limit); job queue (40), new jobs (120 per 10 min), downloads capped while they stream (subtitles 20 MB, pictures 4 MB, audio 600 MB and a folder-size watchdog), cache capped (400 MB, 7 days). |
| D08 image integrity | `FROM` lines and the tunnel image pinned by SHA-256 digest; yt-dlp installed only if its release's SHA2-256SUMS carries a valid signature by yt-dlp's key (fingerprint AC0CBBE6848D6A873464AF4E57CF65933B5A7581, checked at build) and the binary matches. The signed checksum file is kept with the binary: a yt-dlp modified on the data volume is detected at the next start, and the fetcher refuses to start rather than run it. |
| D09 immutable | Code, node, ffmpeg and deno are read-only in the image; npm, npx, corepack and yarn removed. |
| D10 logging | At every start the fetcher checks its own protections on the machine it runs on and logs `self-check ok: …` or `SELF-CHECK WARNING: …` (non-root, no capabilities, no-new-privileges, seccomp, read-only, no direct internet, no LAN, no outside DNS, process limit). Logs rotated (3 × 10 MB); wrong tokens and every refusal of the egress gate are logged (destination and reason, never content). |

| OWASP API Security Top 10 2023 | |
|---|---|
| API1 object access | Job ids are 96-bit hashes, not counters; one tenant (the Worker). |
| API2 authentication | One 256-bit bearer token, hashed then compared in constant time; any other form refused (cookie, query, Basic, other scheme or spacing, look-alike characters); 20 wrong tokens a minute from one address → 429 for a minute (the right token still works). |
| API3 property level | Answers carry only listed fields; no stream or signed subtitle address, no path, no version. |
| API4 resource consumption | 2 KB bodies, 50 headers, 16 KB headers, 64 connections, headers within 10 s and the whole request within 15 s (checked every second: slowloris), 100 requests per connection, the job limits above. |
| API5 function level | Three routes (`GET /health`, `POST /jobs`, `GET /jobs/<id>`); everything else 404. |
| API6 sensitive flows | None (no account, no payment). |
| API7 SSRF | Link allowlist (listed sites, https, no user/port/control character, ≤ 600 characters), yt-dlp's generic extractor off, `--` before the link, and the egress gate behind it all (open redirects on an allowed site lead nowhere). |
| API8 misconfiguration | Errors are codes only (no stack trace, no path); `Content-Security-Policy: default-src 'none'`, `nosniff`, `DENY`, no server banner; a malformed request can no longer crash the process. |
| API9 inventory | Nothing else listens; no debug, metrics or admin route. |
| API10 unsafe consumption | What yt-dlp and the sites return is untrusted: sizes capped, parsed as text, pictures decoded by ffmpeg from memory with every protocol but `pipe` disabled, media files checked with ffprobe (local file only) before ffmpeg reads them, so a "media" file that is really a playlist cannot make ffmpeg open other files or addresses. YouTube's JavaScript runs in deno with no permission and with the JIT compiler off (`youtube-ejs:jitless=true`). |

The Worker also limits `/api/asr` to 30 audio pieces a minute, even with the fetcher's token.

**The home's own addresses are not in this repository.** The NAS's address on the home network and the home's
public DDNS name (which the gate must refuse) are read from `tests/local.env` (ignored by git) or the environment
(`NAS_IP`, `QS_HOME_HOSTS`), and the stack takes the name from the project's `.env` (`QS_HOME_HOSTS`). The checks
that name them are skipped, with a message, when they are not set; they never pass silently. Run with both set,
as below, the suite makes the same checks as before. The AWS account number is not published either: the
Bedrock role's address is a Worker secret (`tools/aws/README.md`).

**Attack suite** (`node tests/nas-attack.mjs`, 02/12/2026): builds a throwaway copy of the stack from
the real Dockerfile and compose file and runs 107 attacks from outside (what comes through the tunnel),
86 checks from inside the fetcher as if an attacker already ran code there (escape, LAN, NAS, DSM,
metadata, DNS rebinding, writes, privileges, secrets), the container settings, and the tampered-yt-dlp
scenario. It is part of `tests/run-all.sh` when Docker is running. Run of 02/12/2026 (latest yt-dlp
2026.11.23): outside 107/107, inside 86/86, config and tampering all pass. Two of its checks were wrong
and were fixed that day: the DNS-rebinding check now uses a public address that always answers, so a
"connected" result can only mean the gate used the address it checked; the JIT check now looks only at
`deno run` (yt-dlp also calls `deno --version`, which runs no outside code). It also found a real
start-up race: the fetcher could start before the egress gate listened, fail to fetch yt-dlp and be
restarted; it now waits for the gate to be healthy and retries a first download for a minute (an
installed copy that fails verification still stops it at once).

**Known limits on the NAS.** DSM's Container Manager shows each container's environment, so the
fetcher's key is visible to NAS administrators in Container → fetcher → General; they control the
NAS anyway. Docker logs use the rotated `json-file` driver (size-capped); DSM's Log tab only reads Synology's own
`db` driver, so it shows nothing: `docker logs` over SSH shows them. Synology's kernel ignores
`pids_limit` (warning at build time); `ulimit nproc` is the process cap that holds there, and the
fetcher's start-up self-check confirms it.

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
- The tunnel's own credential (TUNNEL_TOKEN) was not rotated (it never left the owner's Mac and NAS); rotating it means re-creating the tunnel (`cloudflared tunnel create`).
- The egress gate allows any public https address: a compromised fetcher could still send data to the internet (not to the LAN). A per-site allowlist would stop that but breaks whenever a video site changes CDN.
- DSM itself (port 5001 on the internet) is outside this project's scope; keep DSM updated and 2-factor sign-in on.
