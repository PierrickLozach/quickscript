# Quickscri.pt

Free YouTube transcript and AI summary. Paste a link: the full transcript appears, then a short
summary in your language (12 languages), each point with a clickable timestamp that plays that
moment. Copy, or download as TXT (with or without timestamps) or SRT. No account, no cookies, no tracking.

Shortcut: in any YouTube link, replace `youtube.com` with the site's address (`/watch?v=…`,
`/shorts/…`, `/live/…`, `/embed/…` redirect to the tool).

Same family and conventions as Quicktou.ch, Quickpho.to and Quickcli.ps: Cloudflare Workers, a
Python build for the static pages (SEO, 12 languages, security headers), no framework.

## How it works

- `site/src/youtube.js` – the Worker reads the video's details and subtitle tracks from YouTube's
  app player API (Android, then iOS client; the watch page as a last resort) and the subtitles
  (`/api/timedtext`, json3). YouTube refuses these requests from a web page (no CORS), and its web
  client refuses Cloudflare's addresses, the app clients do not (tested 01/12/2026).
- `site/src/summary.js` – Workers AI, `@cf/google/gemma-4-26b-a4b-it` (256k context), thinking off,
  streamed. ~5 000 input tokens for a 12-minute talk, about 54 "neurons": the free allowance (10 000 a
  day) covers ~180 summaries a day; beyond, about $0.0006 each on the Paid plan. First words in
  ~0.7 s, a full summary in ~8 s.
- `site/src/worker.js` – `GET /api/transcript`, `POST /api/summary`, the shortcuts; origin checks,
  rate limits, caching by video (Cache API: active on a custom domain, not on workers.dev).
- `site/web/app.js` – the page: input (a pasted link opens at once), player loaded only on Play
  (youtube-nocookie, sandboxed), Summary / Transcript tabs, current line highlighted while the video
  plays, recent videos and their summaries kept in the browser (localStorage).
- `site/i18n/<lang>.json` – every word of the site. `en.json` is the source; `tools/translate.py`
  translates it with Claude on Amazon Bedrock and `tools/check_i18n.py` checks the result.
- `tools/build_site.py` – builds `site/public/`.

## Commands

```sh
cd site && npm install                 # once
npm run dev                            # build + local server on http://127.0.0.1:8788 (real YouTube, real AI)
sh tests/run-all.sh                    # every test (from the repository root)
npm run deploy                         # build + deploy (see site/DEPLOY.md)
```

See `SECURITY.md` for the security review.
