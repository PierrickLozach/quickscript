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
3. otherwise downloads the audio and transcribes it with [whisper.cpp](https://github.com/ggml-org/whisper.cpp)
   (large-v3-turbo model, plus Silero voice detection so it does not invent words over music or
   silence), then deletes the audio.

On an Apple M5 Pro: subtitles in about 3 s; 20 minutes of speech transcribed in about 27 s (plus
the audio download). Results are kept 7 days in `~/.quickscript/cache`.

## Running now (this Mac)

Two launchd services start at login and restart if they stop:

| Service | What | Log |
|---|---|---|
| `ch.quicktou.quickscript.fetcher` | `~/.quickscript/run-fetcher.sh` → `node fetcher.mjs` on 127.0.0.1:8790 | `~/.quickscript/logs/fetcher.log` |
| `ch.quicktou.quickscript.tunnel` | `cloudflared tunnel run` (tunnel `quickscript-fetcher`, `https://qs-fetcher.quicktou.ch`) | `~/.quickscript/logs/tunnel.log` |

- Token: `~/.quickscript/fetcher.env` (mode 0600), also in the Worker's secrets `FETCHER_TOKEN` and `FETCHER_URL`.
- Check: `. ~/.quickscript/fetcher.env; curl -H "Authorization: Bearer $FETCHER_TOKEN" https://qs-fetcher.quicktou.ch/health`
- Stop: `launchctl bootout gui/$(id -u)/ch.quicktou.quickscript.fetcher` (and `.tunnel`).
- Start again: `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/ch.quicktou.quickscript.fetcher.plist` (and `.tunnel`).
- Update the tools when a site changes: `brew upgrade yt-dlp` (then restart the fetcher).

While the Mac sleeps or is offline, YouTube links fall back to public Invidious servers (unreliable)
and other sites say the transcript server is unreachable.

## Moving it to an always-on machine (Synology NAS)

1. On the NAS (Container Manager, or `docker` over SSH), from this folder:
   ```sh
   docker build -t quickscript-fetcher .
   docker run -d --name quickscript-fetcher --restart unless-stopped \
     -e FETCHER_TOKEN=<the token from ~/.quickscript/fetcher.env> \
     -v /volume1/docker/quickscript:/data quickscript-fetcher
   ```
   The first start downloads the Whisper model (550 MB) into the volume and checks its SHA-256.
   Tested on 01/12/2026 in Docker on the Mac (CPU only, no Metal): subtitles as fast as natively;
   audio transcription much slower (10 s of audio in 34 s, model loading included). On a NAS
   processor expect slower still: fine for subtitles, slow for long videos without subtitles.
2. Tunnel: on the Mac, `cloudflared tunnel token quickscript-fetcher` prints a token. On the NAS:
   ```sh
   docker run -d --name quickscript-tunnel --restart unless-stopped --network container:quickscript-fetcher \
     cloudflare/cloudflared:latest tunnel --no-autoupdate run --token <that token> --url http://127.0.0.1:8790
   ```
   (`--url` sends every request to the fetcher.) Same tunnel, same address: the Worker needs no change.
3. Stop the two services on the Mac (see above), or both machines will answer for the same tunnel.

## What it accepts

`POST /jobs {url, track?}` → `{id, status, stage, progress, …}`; `GET /jobs/<id>`; `GET /health`.
Every request needs `Authorization: Bearer <token>`. See `../../SECURITY.md` for the protections.
