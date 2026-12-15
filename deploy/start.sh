#!/bin/bash
# Container start. The image runs as the unprivileged user 1000 (`node`), which hosts that refuse
# root containers require. If a host starts it as root anyway, it makes the photo folder writable
# and drops to `node` first. Startup errors are also appended to orbit-errors.log on the data volume,
# for hosts whose panels do not show a container's own output. The server never writes secrets there.
set -eu
dir="${ORBIT_BLOB_DIR:-/data/blobs}"
if [ "$(id -u)" = 0 ]; then
  mkdir -p "$dir"
  chown -R node:node "$dir" "$(dirname "$dir")" 2>/dev/null || true
  exec setpriv --reuid=node --regid=node --init-groups "$0" "$@"
fi
log="$(dirname "$dir")/orbit-errors.log"
mkdir -p "$dir" 2>/dev/null || true
if touch "$log" 2>/dev/null; then
  echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) container started as uid $(id -u)" >>"$log"
else
  log=/dev/null
fi
if [ ! -w "$dir" ]; then
  echo "orbit server failed to start: the photo folder $dir is not writable for uid $(id -u) (check the /data volume)" | tee -a "$log" >&2
  exit 1
fi
exec node_modules/.bin/tsx src/main.ts 2> >(tee -a "$log" >&2)
