#!/usr/bin/env bash
# Tests deploy/setup.sh in throwaway folders. Prints "ok - name" or "not ok - name".
set -uo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
script="$here/../setup.sh"
fail=0
dirs=()
trap 'rm -rf "${dirs[@]}"' EXIT

check() { # name, command...
  local name=$1
  shift
  if "$@"; then echo "ok - $name"; else echo "not ok - $name"; fail=1; fi
}

fresh() { # prints a new folder holding a copy of setup.sh
  local d
  d="$(mktemp -d)"
  dirs+=("$d")
  cp "$script" "$d/setup.sh"
  echo "$d"
}

val() { grep "^$2=" "$1/.env" | cut -d= -f2-; }

d1="$(fresh)"
out1="$(cd "$d1" && bash setup.sh orbit.example.com 2>&1)"
rc1=$?
key1="$(val "$d1" ORBIT_MASTER_KEY)"
pw1="$(val "$d1" POSTGRES_PASSWORD)"

t_writes_env() {
  [ "$rc1" -eq 0 ] || return 1
  local keys
  keys="$(cut -d= -f1 "$d1/.env" | paste -sd, -)"
  [ "$keys" = "ORBIT_DOMAIN,POSTGRES_PASSWORD,ORBIT_MASTER_KEY" ] &&
    [ "$(val "$d1" ORBIT_DOMAIN)" = "orbit.example.com" ]
}
check "writes env" t_writes_env

check "mode 600" test "$(stat -c %a "$d1/.env")" = 600

t_master_key() {
  [[ "$key1" =~ ^[A-Za-z0-9_-]+$ ]] || return 1
  local b64
  b64="$(printf '%s' "$key1" | tr '_-' '/+')"
  while [ $((${#b64} % 4)) -ne 0 ]; do b64="$b64="; done
  [ "$(printf '%s' "$b64" | base64 -d | wc -c)" -eq 32 ]
}
check "master key" t_master_key

check "password" bash -c '[[ "$1" =~ ^[0-9a-f]{64}$ ]]' _ "$pw1"

d2="$(fresh)"
(cd "$d2" && bash setup.sh orbit.example.com >/dev/null 2>&1)
t_fresh() {
  [ "$key1" != "$(val "$d2" ORBIT_MASTER_KEY)" ] && [ "$pw1" != "$(val "$d2" POSTGRES_PASSWORD)" ]
}
check "fresh secrets" t_fresh

t_no_echo() {
  case "$out1" in *"$key1"* | *"$pw1"*) return 1 ;; esac
}
check "no echo" t_no_echo

t_refuse() {
  cp "$d1/.env" "$d1/.env.bak"
  local out rc
  out="$(cd "$d1" && bash setup.sh orbit.example.com 2>&1)"
  rc=$?
  [ "$rc" -eq 1 ] && cmp -s "$d1/.env" "$d1/.env.bak" &&
    case "$out" in *"deploy/.env already exists; refusing to overwrite it"*) true ;; *) false ;; esac
}
check "refuses overwrite" t_refuse

d3="$(fresh)"
(cd "$d3" && bash setup.sh --local >/dev/null 2>&1)
check "local" test "$(val "$d3" ORBIT_DOMAIN)" = localhost

t_bad() {
  local d rc
  for arg in 'bad domain' 'https://x.com' ''; do
    d="$(fresh)"
    (cd "$d" && bash setup.sh "$arg" >/dev/null 2>&1)
    rc=$?
    [ "$rc" -eq 2 ] && [ ! -e "$d/.env" ] || return 1
  done
  d="$(fresh)"
  (cd "$d" && bash setup.sh >/dev/null 2>&1)
  rc=$?
  [ "$rc" -eq 2 ] && [ ! -e "$d/.env" ]
}
check "bad domain" t_bad

exit "$fail"
