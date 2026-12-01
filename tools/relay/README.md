# Quickscri.pt relay (optional, free)

YouTube refuses data-centre servers (Cloudflare, Google, AWS…) but not home connections. Today the
site falls back to public Invidious servers, run by volunteers: fine, but one can vanish any day. The
relay makes the site independent of them: a tiny program on your NAS or Mac asks YouTube for a video's
subtitle tracks (one request of a few KB per new video; the Worker downloads the subtitles itself).

Order used by the Worker: YouTube directly → relay → Invidious (`SOURCES` in `site/wrangler.jsonc`).

## 1. Run it

On a Synology NAS (Container Manager) or any machine with Docker, from this folder:

```sh
openssl rand -hex 32                      # the token: keep it for step 3
docker build -t quickscript-relay .
docker run -d --name quickscript-relay --restart unless-stopped -e RELAY_TOKEN=<token> -p 127.0.0.1:8790:8790 quickscript-relay
```

Or without Docker: `RELAY_TOKEN=<token> node relay.mjs` (Node 18+).

## 2. Reach it from Cloudflare (no port opened on the router)

Cloudflare Zero Trust (free) › Networks › Tunnels › Create a tunnel (cloudflared), install it on the
same machine (Synology: the `cloudflare/cloudflared` container), then add a **public hostname**, for
example `relay.quicktou.ch` → `http://localhost:8790` (`http://quickscript-relay:8790` from another container).

## 3. Tell the Worker

```sh
cd site
npx wrangler secret put RELAY_URL         # https://relay.quicktou.ch
npx wrangler secret put RELAY_TOKEN       # the token from step 1
```

Nothing to deploy: secrets apply at once. Check: a video's transcript loads in under a second.

## What it can and cannot do

Only `GET /player?v=<11-character id>` with the token; it only calls YouTube's player API and returns
the subtitle part of the answer (no video stream addresses). 60 requests a minute at most. If
YouTube ever shows a "confirm you're not a bot" check to your home connection, stop the container:
the site goes back to Invidious on its own.
