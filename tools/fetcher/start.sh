#!/bin/sh
# Docker start: a clean temporary folder, a yt-dlp signed by its maintainers (update-ytdlp.sh: the
# latest, or the installed one re-verified when GitHub cannot be reached; none at all = no start),
# then the fetcher. With local Whisper (LOCAL_WHISPER=1) the model is checked against its SHA-256.
set -eu
rm -rf /data/tmp; mkdir -p /data/tmp /data/bin /data/models
# No yt-dlp yet (first start): the egress gate may still be starting, so try again for a minute.
# A copy already installed is never waited on: if the update fails it is re-verified at once, and a
# copy that fails verification is deleted and the fetcher does not start.
n=0
until /app/update-ytdlp.sh; do
  if [ -e /data/bin/yt-dlp ]; then
    /app/update-ytdlp.sh verify || { rm -f /data/bin/yt-dlp; echo "no verified yt-dlp: stopping"; exit 1; }
    break
  fi
  n=$((n + 1)); [ "$n" -ge 12 ] && { echo "no verified yt-dlp: stopping (could not download it for a minute)"; exit 1; }
  echo "yt-dlp not downloaded yet: trying again in 5 s ($n/12)"; sleep 5
done
if [ "${LOCAL_WHISPER:-1}" != "0" ]; then
  [ -s "$WHISPER_MODEL" ] || { curl -fsSL --proto '=https' ${HTTPS_PROXY:+-x "$HTTPS_PROXY"} -o "$WHISPER_MODEL.part" https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin && mv -f "$WHISPER_MODEL.part" "$WHISPER_MODEL"; }
  echo "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2  $WHISPER_MODEL" | sha256sum -c - || { echo "Whisper model checksum mismatch"; rm -f "$WHISPER_MODEL"; exit 1; }
fi
exec node /app/fetcher.mjs
