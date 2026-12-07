#!/bin/sh
# Every test of Quickscri.pt: translations, build, unit tests, the API against the local server, and
# the page in Chrome, Firefox and WebKit. From the repository: sh tests/run-all.sh
# (QS_LIVE=1 also asks YouTube for a real video.) Run it as a background process from tools that
# wait for every child process: the local server keeps running.
set -e
cd "$(dirname "$0")/.."
echo "== translations"; python3 tools/check_i18n.py | tail -1
echo "== build"; python3 tools/build_site.py | tail -1
echo "== what's new (dates, languages, footer link)"; node tests/whatsnew.test.mjs | tail -1
echo "== unit"; node tests/unit.test.mjs | tail -1
echo "== fetcher (attacks, then one real video)"; node tests/fetcher.test.mjs | tail -1
pkill -f "wrangler dev --port 8788" 2>/dev/null || true
(cd site && ./node_modules/.bin/wrangler dev --port 8788 --ip 127.0.0.1 > /tmp/qs-wrangler.log 2>&1 &)
for i in $(seq 1 60); do sleep 1; curl -s -o /dev/null http://127.0.0.1:8788/ && break; done
echo "== page ($(echo ${QS_BROWSERS:-chrome firefox webkit}))"
for b in ${QS_BROWSERS:-chrome firefox webkit}; do node tests/pw/app.mjs $b | tail -1; done
echo "== phone width, 12 languages"; node tests/pw/overflow.mjs | tail -1
# the API test last: it uses up the per-visitor limits for a minute
echo "== API"; node tests/api.test.mjs | tail -1
pkill -f "wrangler dev --port 8788" 2>/dev/null || true
echo "== NAS stack attacks (Docker: config, outside, inside, tampering)"; if docker info >/dev/null 2>&1; then node tests/nas-attack.mjs | tail -1; else echo "skipped: Docker is not running"; fi
