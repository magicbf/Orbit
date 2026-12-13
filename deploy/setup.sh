#!/usr/bin/env bash
# Writes deploy/.env once, with fresh secrets. Usage: setup.sh <domain> | --local
set -euo pipefail

usage() {
  echo "usage: setup.sh <domain> | --local" >&2
  exit 2
}

[ "$#" -eq 1 ] || usage

if [ "$1" = "--local" ]; then
  domain=localhost
else
  domain="$(printf '%s' "$1" | tr '[:upper:]' '[:lower:]')"
  re='^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'
  [[ "$domain" =~ $re ]] || usage
fi

dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
env_file="$dir/.env"

if [ -e "$env_file" ]; then
  echo "deploy/.env already exists; refusing to overwrite it" >&2
  exit 1
fi

umask 077
master_key="$(head -c 32 /dev/urandom | base64 | tr '+/' '-_' | tr -d '=\n')"
password="$(head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n')"

tmp="$(mktemp "$dir/.env.XXXXXX")"
trap 'rm -f "$tmp"' EXIT
printf 'ORBIT_DOMAIN=%s\nPOSTGRES_PASSWORD=%s\nORBIT_MASTER_KEY=%s\n' \
  "$domain" "$password" "$master_key" >"$tmp"
mv "$tmp" "$env_file"

echo "Wrote $env_file"
echo "Next: docker compose up -d --build"
