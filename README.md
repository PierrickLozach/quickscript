# Quickscri.pt

Free YouTube transcript and AI summary. Paste a link: the full transcript appears, then a short
summary in your language (12 languages), each point with a clickable timestamp that plays that
moment. Copy, or download as TXT (with or without timestamps) or SRT. No account, no cookies, no tracking.

Shortcut: in any YouTube link, replace `youtube.com` with the site's address (`/watch?v=…`,
`/shorts/…`, `/live/…`, `/embed/…` redirect to the tool).

Same family and conventions as Quicktou.ch, Quickpho.to and Quickcli.ps: Cloudflare Workers, a
Python build for the static pages (SEO, 12 languages, security headers), no framework.

## How it works

- `site/src/sources.js` – where transcripts come from, in order: YouTube directly (`youtube.js`), an
  optional relay on a home connection (`tools/relay/`, see its README), then public Invidious servers.
  YouTube refuses every data-centre server ("Sign in to confirm you're not a bot": Cloudflare and
  Google Apps Script tested on 01/12/2026), but only for the subtitle track list: the signed subtitle
  files themselves download from anywhere.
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
