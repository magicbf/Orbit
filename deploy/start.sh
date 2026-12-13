#!/bin/sh
# Container start: make the photo folder writable, then run the server as the unprivileged `node`
# user. Works whether the host starts the container as root or already as a non-root user.
set -eu
dir="${ORBIT_BLOB_DIR:-/data/blobs}"
if [ "$(id -u)" = 0 ]; then
  mkdir -p "$dir"
  chown -R node:node "$dir" 2>/dev/null || true
  set -- setpriv --reuid=node --regid=node --init-groups
else
  set --
fi
exec "$@" sh -c '
  mkdir -p "$1" 2>/dev/null || true
  if [ ! -w "$1" ]; then
    echo "orbit server failed to start: the photo folder $1 is not writable (check the /data volume)" >&2
    exit 1
  fi
  exec node_modules/.bin/tsx src/main.ts
' sh "$dir"
