# Putting Quickscri.pt online and attaching a domain

The site is static pages plus one small Worker (`src/worker.js`) for `/api/*`. Hosted on Cloudflare
Workers, same account as Quicktou.ch, Quickpho.to and Quickcli.ps.

## Deploy

```sh
cd site
npm install             # the first time
npm run deploy          # builds the site (tools/build_site.py) and uploads it
```

The first time on a computer: `npx wrangler login`.
Address until a domain is attached: https://quickscript.pierrick35.workers.dev

## Costs

- Pages and transcripts: free (Workers Free plan: 100 000 requests a day).
- Summaries: Workers AI. Free plan: 10 000 neurons a day (~180 summaries), then summaries pause
  until the next day (the page says so; transcripts keep working). Workers Paid ($5/month): beyond
  the free allowance about $0.011 per 1 000 neurons (~$0.0006 per summary). With the Paid plan, set
  a usage notification in the dashboard (Workers AI).
- On a custom domain, transcripts (6 h) and summaries (30 days) are cached per video, so a video
  asked for again costs nothing. The Cache API does nothing on workers.dev.

## Attach a domain (quickscri.pt)

1. Buy `quickscri.pt` (.pt registry: dns.pt or any registrar selling .pt). No DNS record existed for it on 01/12/2026.
2. Cloudflare: **Add a domain** (free plan), set the registrar's nameservers to Cloudflare's, wait for *Active*.
3. `site/wrangler.jsonc`:
   ```jsonc
   "routes": [
     { "pattern": "quickscri.pt", "custom_domain": true },
     { "pattern": "www.quickscri.pt", "custom_domain": true }
   ],
   ```
4. `site/site.json`: `"url": "https://quickscri.pt"` and `publisher.email` (e.g. `contact@quickscri.pt`
   with Cloudflare Email Routing). `src/worker.js` already accepts requests from `https://quickscri.pt`
   and `https://www.quickscri.pt`.
5. `npm run deploy`.
6. In the zone: **Always Use HTTPS** on, and a Redirect Rule `www.quickscri.pt/*` → `https://quickscri.pt/${1}` (301).
7. Keep `workers_dev` on (old links keep working; that address is never indexed).
8. Google Search Console: a **Domain** property for `quickscri.pt`, then submit `https://quickscri.pt/sitemap.xml`.

## Languages

12 languages: en (default, at `/`), fr, es, pt, de, nl, it, pl, ar, he (right to left), zh, ja.
Change an English text in `site/i18n/en.json`, then `QS_FORCE=1 python3 tools/translate.py` (or edit
each file by hand) and `python3 tools/check_i18n.py`.
