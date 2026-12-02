# Quickscri.pt fetcher for an always-on machine (Synology NAS, Linux box). Hardened image:
#  - every base image pinned by digest (a replaced image on Docker Hub cannot slip in);
#  - yt-dlp's signing key pinned by fingerprint; yt-dlp itself is installed at start only when its
#    release is signed by that key and its checksum matches (update-ytdlp.sh);
#  - npm, npx and yarn removed (never used, less to attack); system packages upgraded at build;
#  - runs as the unprivileged "node" user; the code is read-only, owned by root.
# Speech recognition is done by the site's Worker (Cloudflare Workers AI): no Whisper here
# (local Whisper is for the Mac only). The same image runs the egress gate (egress.mjs). See README.md.
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e AS key
RUN apt-get update && apt-get install -y --no-install-recommends gnupg && rm -rf /var/lib/apt/lists/*
COPY ytdlp-public.key /k.asc
# yt-dlp's signing key (Simon Sawicki, yt-dlp signing key): refuse to build with any other key
RUN test "$(gpg --show-keys --with-colons /k.asc | awk -F: '/^fpr/{print $10; exit}')" = "AC0CBBE6848D6A873464AF4E57CF65933B5A7581" \
 && gpg --dearmor -o /ytdlp.gpg /k.asc

FROM denoland/deno:bin-2.9.8@sha256:b507583d3c68ba69f3ed2ce5969ae5b8b70f43421c781279c7aea06435263543 AS deno

FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
RUN apt-get update && apt-get upgrade -y && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl gpgv \
 && apt-get clean && rm -rf /var/lib/apt/lists/* \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg
COPY --from=deno /deno /usr/local/bin/deno
COPY --from=key /ytdlp.gpg /app/ytdlp.gpg
COPY fetcher.mjs subs.mjs platforms.mjs egress.mjs start.sh update-ytdlp.sh /app/
RUN chmod 0444 /app/*.mjs /app/ytdlp.gpg && chmod 0555 /app/start.sh /app/update-ytdlp.sh /usr/local/bin/deno \
 && mkdir -p /data && chown node:node /data && chmod 0700 /data
# no setuid/setgid program left in the image (nothing to escalate with, even without no-new-privileges)
RUN find / -xdev -perm /6000 -type f -exec chmod a-s {} + 2>/dev/null; test -z "$(find / -xdev -perm /6000 -type f 2>/dev/null)"
WORKDIR /app
USER node
ENV HOST=0.0.0.0 PORT=8790 FETCHER_DATA=/data YTDLP=/data/bin/yt-dlp YTDLP_SELF_UPDATE=1 LOCAL_WHISPER=0 \
    TMPDIR=/data/tmp XDG_CACHE_HOME=/data/tmp/cache DENO_DIR=/data/tmp/deno DENO_NO_UPDATE_CHECK=1 HOME=/data/tmp \
    NODE_ENV=production
EXPOSE 8790
# a raw socket, so the check never goes through the egress proxy (which refuses loopback, as it should)
HEALTHCHECK --interval=60s --timeout=5s --start-period=60s CMD node -e "const s=require('net').connect(8790,'127.0.0.1',()=>s.end('GET /health HTTP/1.0\\r\\n\\r\\n'));let d='';s.on('data',c=>d+=c);s.on('close',()=>process.exit(/ 401 /.test(d)?0:1));s.on('error',()=>process.exit(1))"
CMD ["/app/start.sh"]
