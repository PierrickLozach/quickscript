#!/bin/sh
# Docker start: fetch the Whisper model and the voice detector the first time, then run the fetcher.
set -e
mkdir -p /data/models
[ -s "$WHISPER_MODEL" ] || curl -fsSL -o "$WHISPER_MODEL.part" https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo-q5_0.bin && mv -f "$WHISPER_MODEL.part" "$WHISPER_MODEL" 2>/dev/null || true
[ -s "$WHISPER_VAD" ] || curl -fsSL -o "$WHISPER_VAD" https://huggingface.co/ggml-org/whisper-vad/resolve/main/ggml-silero-v5.1.2.bin || true
echo "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2  $WHISPER_MODEL" | sha256sum -c - || { echo "Whisper model checksum mismatch"; rm -f "$WHISPER_MODEL"; exit 1; }
exec node fetcher.mjs
