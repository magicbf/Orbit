#!/usr/bin/env bash
# Checks a running Orbit the way a browser reaches it: ./smoke.sh https://your-domain
# Prints "ok - <check>" or "not ok - <check>" per check; exits non-zero if any check fails.
set -euo pipefail

base="${1:?usage: smoke.sh <base-url>}"
base="${base%/}"
host="${base#*://}"
case "$base" in https://*) ws="wss://$host" ;; *) ws="ws://$host" ;; esac
failed=0
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

check() { # name, then a command that succeeds when the check passes
  local name="$1"
  shift
  if "$@" >/dev/null 2>&1; then echo "ok - $name"; else echo "not ok - $name"; failed=1; fi
}
fetch() { # path, name: body to $tmp/name.body, headers (lowercased names) to $tmp/name.head
  curl -sS --max-time 15 -D "$tmp/$2.head" -o "$tmp/$2.body" "$base$1" || true
  tr -d '\r' <"$tmp/$2.head" | sed -E 's/^([^:]+):/\L\1:/' >"$tmp/$2.h"
}
header() { # name, header -> value
  grep -i "^$2: " "$tmp/$1.h" | tail -1 | cut -d' ' -f2-
}
status() { head -1 "$tmp/$1.h" | cut -d' ' -f2; }

fetch /v1/health health
check 'health' grep -qx '{"ok":true}' "$tmp/health.body"

fetch / index
csp="$(header index content-security-policy)"
meta="$(grep -o '<meta http-equiv="Content-Security-Policy" content="[^"]*"' "$tmp/index.body" | sed -E 's/.*content="([^"]*)"/\1/; s/&#39;/'"'"'/g')"
check 'index 200' test "$(status index)" = 200
check 'csp header equals meta plus frame-ancestors' test -n "$meta" -a "$csp" = "$meta; frame-ancestors 'none'"
check 'csp allows only the same origin' grep -q "connect-src 'self';" <<<"$csp"
check 'referrer-policy' test "$(header index referrer-policy)" = 'no-referrer'
check 'x-content-type-options' test "$(header index x-content-type-options)" = 'nosniff'
check 'permissions-policy' test "$(header index permissions-policy)" = 'camera=(), microphone=(), geolocation=()'
check 'index no-cache' test "$(header index cache-control)" = 'no-cache'

fetch /chats/alice deep
check 'deep link serves the app' cmp -s "$tmp/deep.body" "$tmp/index.body"

fetch /v1/nope nope
check 'unknown /v1/ path is the API 404' grep -qx '{"error":"invalid_request"}' "$tmp/nope.body"

fetch /sw.js sw
check 'sw.js no-cache' test "$(header sw cache-control)" = 'no-cache'
asset="$(grep -o '/assets/[^"]*\.js' "$tmp/index.body" | head -1)"
fetch "$asset" asset
check 'assets immutable' test "$(header asset cache-control)" = 'public, max-age=31536000, immutable'

ws_status="$(curl -sS --http1.1 -o /dev/null -w '%{http_code}' --max-time 3 \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
  -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' "$base/v1/messages/ws" 2>/dev/null || true)"
check "websocket upgrade ($ws/v1/messages/ws)" test "$ws_status" = 101

exit "$failed"
