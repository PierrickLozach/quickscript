# Quickscri.pt fetcher, for an always-on machine without macOS (a Synology NAS, a Linux box).
# docker build -t quickscript-fetcher . ; see README.md
FROM debian:bookworm-slim AS whisper
RUN apt-get update && apt-get install -y --no-install-recommends git cmake build-essential ca-certificates && rm -rf /var/lib/apt/lists/*
RUN git clone --depth 1 https://github.com/ggml-org/whisper.cpp /src && cmake -S /src -B /build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DWHISPER_BUILD_TESTS=OFF -DGGML_NATIVE=OFF \
 && cmake --build /build -j --target whisper-cli

FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg ca-certificates curl python3 unzip && rm -rf /var/lib/apt/lists/* \
 && curl -fsSL -o /usr/local/bin/yt-dlp https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux$( [ "$(uname -m)" = "aarch64" ] && echo _aarch64 ) \
 && chmod 755 /usr/local/bin/yt-dlp \
 && curl -fsSL https://deno.land/install.sh | DENO_INSTALL=/usr/local sh -s -- -y --no-modify-path
COPY --from=whisper /build/bin/whisper-cli /usr/local/bin/whisper-cli
WORKDIR /app
COPY fetcher.mjs subs.mjs platforms.mjs start.sh ./
RUN chmod 755 start.sh && mkdir -p /data && chown node:node /data
USER node
ENV HOST=0.0.0.0 PORT=8790 FETCHER_DATA=/data WHISPER_MODEL=/data/models/ggml-large-v3-turbo-q5_0.bin WHISPER_VAD=/data/models/ggml-silero-v5.1.2.bin
EXPOSE 8790
CMD ["./start.sh"]
