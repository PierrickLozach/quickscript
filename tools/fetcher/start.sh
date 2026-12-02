#!/bin/sh
# Docker start: a clean temporary folder, a yt-dlp signed by its maintainers (update-ytdlp.sh: the
# latest, or the installed one re-verified when GitHub cannot be reached; none at all = no start),
# then the fetcher. With local Whisper (LOCAL_WHISPER=1) the model is checked against its SHA-256.
set -eu
rm -rf /data/tmp; mkdir -p /data/tmp /data/bin /data/models
if ! /app/update-ytdlp.sh; then
  /app/update-ytdlp.sh verify || { rm -f /data/bin/yt-dlp; echo "no verified yt-dlp: stopping"; exit 1; }
fi
if [ "${LOCAL_WHISPER:-1}" != "0" ]; then
  [ -s "$WHISPER_MODEL" ] || { curl -fsSL --proto '=https' ${HTTPS_PROXY:+-x "$HTTPS_PROXY"} -o "$WHISPER_MODEL.part" https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin && mv -f "$WHISPER_MODEL.part" "$WHISPER_MODEL"; }
  echo "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2  $WHISPER_MODEL" | sha256sum -c - || { echo "Whisper model checksum mismatch"; rm -f "$WHISPER_MODEL"; exit 1; }
fi
exec node /app/fetcher.mjs
