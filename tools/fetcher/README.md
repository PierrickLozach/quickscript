# Quickscri.pt fetcher

Video sites (YouTube first) refuse requests from data-centre servers such as Cloudflare's: "Sign
in to confirm you're not a bot". Every transcript service works around this with home connections,
either paid residential proxies or its own machines. This is the free version: a small program on a
machine at home that the site's Worker calls through a Cloudflare Tunnel.

For each link it:
1. reads the video with [yt-dlp](https://github.com/yt-dlp/yt-dlp) (YouTube and the other sites of
   `platforms.mjs`; that file is a copy of `site/src/platforms.js`, and the build checks they match);
2. uses the video's own subtitles when there are some (typed first, else automatic ones in the
   original language);
3. otherwise downloads the audio and has it transcribed by Whisper large-v3-turbo on Cloudflare
   Workers AI, through the site's Worker (or on the machine with [whisper.cpp](https://github.com/ggml-org/whisper.cpp)
   when `ASR_URL` is not set and a model is present: the Mac), then deletes the audio.

Subtitles in about 3-5 s. Results are kept 7 days in the data folder.

## How it runs (since 02/12/2026): on the Synology NAS, hardened

Three containers (`compose.yaml`), project **quickscript** in Container Manager, folder
`Documents/Pierrick/Docker/quickscript-fetcher` (synced from this Mac by Synology Drive):

```
  internet ── egress ──┐            egress: the only way out (public addresses, https 443 / http 80)
  Cloudflare ── tunnel ─┤ "inside":  internal network, no gateway: no LAN, no internet, no NAS
               fetcher ─┘            fetcher: no published port
```

- **fetcher** (`Dockerfile`): node, ffmpeg, deno, and yt-dlp installed at start only when signed by
  its maintainers (`update-ytdlp.sh`, then once a day). Videos without subtitles: the audio is cut
  into 10-minute MP3 pieces and transcribed by the site's Worker (`/api/asr`, Whisper on Cloudflare
  Workers AI), so the NAS does almost no work.
- **egress** (`egress.mjs`, same image): an https proxy that refuses every private, local or
  reserved address and every port but 443/80. The fetcher's only way to the internet.
- **tunnel**: `cloudflare/cloudflared`, pinned by digest, tunnel `quickscript-fetcher` →
  `https://qs-fetcher.quicktou.ch`.

Every container: read-only, no capability, no privilege gain, non-root, resource limits, rotated
logs. Details and the attack suite: `../../SECURITY.md` ("The NAS stack").

### Secrets (never in the synced folder, never in git)

In `/volume1/docker/quickscript-secrets/` on the NAS (the `docker` share: administrators only); the
project's `.env` says where (`QS_SECRETS=/volume1/docker/quickscript-secrets`) and names your home's public
address, which the egress gate must refuse (`QS_HOME_HOSTS=myhome.synology.me`: your DDNS name, comma separated if
there are several; without it the gate still refuses every private address but not your own public one):
```
fetcher.env   FETCHER_TOKEN=<64 hex, the same as the Worker secret FETCHER_TOKEN>
              ASR_URL=https://quickscript.pierrick35.workers.dev/api/asr
tunnel.env    TUNNEL_TOKEN=<cloudflared tunnel token quickscript-fetcher>
```
The Mac keeps a copy of the fetcher's key in `~/.quickscript/fetcher.env` (0600).

**Rotating the key:** `openssl rand -hex 32`; put it in `fetcher.env` on the NAS (File Station →
docker → quickscript-secrets; or upload a new file there), `cd site && npx wrangler secret put
FETCHER_TOKEN`, then Container Manager → Project → quickscript → Action → Stop, Start.

### Updating the code

Change the files in this repository, copy them into the synced folder
(`~/Library/CloudStorage/SynologyDrive-PierrickDocs/Docker/quickscript-fetcher`), run
`node tests/nas-attack.mjs` (Docker on the Mac), check in File Station that the NAS copy has the new
size, then in Container Manager:
1. Project → quickscript → Action → **Clean** (stops and removes the containers; files and secrets stay);
2. Image → `quickscript-fetcher:latest` → Action → **Delete**. Without this step, **Build only reuses the
   old image** and the new code never runs (found 02/12/2026: the NAS ran the 17:55 image for hours);
3. Project → quickscript → Action → **Build** (compiles the image again, about 4 minutes, then starts);
4. Image: `quickscript-fetcher` must show the time of this build.
yt-dlp needs no rebuild: it updates itself, signed. A change to `compose.yaml` also needs the project
deleted and created again (Container Manager keeps its own copy of that file).

### Elsewhere (any machine with Docker)

Put `fetcher.env` and `tunnel.env` next to `compose.yaml` (no `.env`), then
`docker compose -p quickscript up -d --build`.

### The Mac services (before the NAS)

`ch.quicktou.quickscript.fetcher` and `.tunnel` in `~/Library/LaunchAgents` are stopped. Do not run
them and the NAS at the same time with different keys: Cloudflare would send requests to both.

## What it accepts

`POST /jobs {url, track?}` → `{id, status, stage, progress, …}`; `GET /jobs/<id>`; `GET /health`.
Every request needs `Authorization: Bearer <token>`. See `../../SECURITY.md` for the protections.
