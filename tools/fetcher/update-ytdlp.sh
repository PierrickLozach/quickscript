#!/bin/sh
# Quickscri.pt fetcher: yt-dlp, installed and kept only when signed by yt-dlp's maintainers.
#   update-ytdlp.sh          install the latest release if it is newer (at start and once a day)
#   update-ytdlp.sh verify   re-check the installed copy (used at start when the update fails)
# The signing key is built into the read-only image (fingerprint checked at build, see Dockerfile).
# The release's SHA2-256SUMS must carry a valid signature by that key and the binary must match its
# line; the signed SHA2-256SUMS is kept next to the binary, so a copy modified on the data volume
# is detected at the next start. Anything else leaves the installed copy in place or removes it.
set -eu
umask 022
BIN=/data/bin
KEY=/app/ytdlp.gpg
case "$(uname -m)" in aarch64|arm64) F=yt-dlp_linux_aarch64 ;; *) F=yt-dlp_linux ;; esac
installed_ok() {
  [ -x "$BIN/yt-dlp" ] && [ -s "$BIN/SHA2-256SUMS" ] && [ -s "$BIN/SHA2-256SUMS.sig" ] || return 1
  gpgv --keyring "$KEY" "$BIN/SHA2-256SUMS.sig" "$BIN/SHA2-256SUMS" >/dev/null 2>&1 || return 1
  grep -E "^[0-9a-f]{64}  $F\$" "$BIN/SHA2-256SUMS" | sed "s#  $F\$#  $BIN/yt-dlp#" | sha256sum -c - >/dev/null 2>&1
}
if [ "${1:-}" = verify ]; then
  installed_ok && { echo "installed yt-dlp verified (signature and checksum)"; exit 0; }
  echo "installed yt-dlp FAILED verification"; exit 1
fi
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
R=https://github.com/yt-dlp/yt-dlp/releases/latest/download
get() { curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 --max-time 300 --max-filesize 250000000 ${HTTPS_PROXY:+-x "$HTTPS_PROXY"} -o "$T/$1" "$R/$1"; }
get SHA2-256SUMS && get SHA2-256SUMS.sig || { echo "yt-dlp update: could not download the signed checksums"; exit 1; }
gpgv --keyring "$KEY" "$T/SHA2-256SUMS.sig" "$T/SHA2-256SUMS" >/dev/null 2>&1 || { echo "yt-dlp update: BAD SIGNATURE, refused"; exit 1; }
LINE=$(grep -E "^[0-9a-f]{64}  $F\$" "$T/SHA2-256SUMS") || { echo "yt-dlp update: $F not in the checksums"; exit 1; }
if installed_ok && grep -qxF "$LINE" "$BIN/SHA2-256SUMS"; then echo "yt-dlp is up to date ($("$BIN/yt-dlp" --version), signature verified)"; exit 0; fi
get "$F" || { echo "yt-dlp update: download failed"; exit 1; }
(cd "$T" && echo "$LINE" | sha256sum -c - >/dev/null) || { echo "yt-dlp update: CHECKSUM MISMATCH, refused"; exit 1; }
mkdir -p "$BIN"
cp "$T/$F" "$BIN/yt-dlp.new" && chmod 0555 "$BIN/yt-dlp.new"
cp "$T/SHA2-256SUMS" "$BIN/SHA2-256SUMS.new"; cp "$T/SHA2-256SUMS.sig" "$BIN/SHA2-256SUMS.sig.new"
mv -f "$BIN/yt-dlp.new" "$BIN/yt-dlp"; mv -f "$BIN/SHA2-256SUMS.new" "$BIN/SHA2-256SUMS"; mv -f "$BIN/SHA2-256SUMS.sig.new" "$BIN/SHA2-256SUMS.sig"
echo "yt-dlp installed: $("$BIN/yt-dlp" --version) (signature and checksum verified)"
