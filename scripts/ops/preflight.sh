#!/usr/bin/env bash
# Host preflight for a TenantOps checkout (see docs/deployment.md). Read-only: checks that secret
# files exist, are not empty, are not readable by other users and belong to the container users;
# and that .env has a usable base URL, proxy header and SSO setting. Never prints file contents.
# Usage: scripts/ops/preflight.sh [checkout directory]   (default: current directory)
# PG_UID and APP_UID override the expected container users (defaults 999 and 1000).
set -uo pipefail

dir="${1:-.}"
pg_uid="${PG_UID:-999}"
app_uid="${APP_UID:-1000}"
fail=0
ok() { echo "OK   $*"; }
bad() { echo "FAIL $*"; fail=$((fail + 1)); }
warn() { echo "WARN $*"; }

check_secret() { # path expected-owner
  local f="$dir/secrets/$1" owner mode
  if [ ! -f "$f" ]; then bad "secrets/$1 is missing"; return; fi
  [ -s "$f" ] || bad "secrets/$1 is empty"
  owner="$(stat -c %u "$f")"
  mode="$(stat -c %a "$f")"
  [ "$owner" = "$2" ] || bad "secrets/$1 is owned by UID $owner; the container user is UID $2"
  [ "${mode: -1}" = "0" ] && [ "${mode: -2:1}" = "0" ] || bad "secrets/$1 has mode $mode; use 600"
  [ "$owner" = "$2" ] && [ "${mode: -2}" = "00" ] && [ -s "$f" ] && ok "secrets/$1 present, mode $mode, owner $owner"
}

[ -f "$dir/compose.yaml" ] || { echo "FAIL $dir is not a TenantOps checkout"; exit 1; }
[ -d "$dir/secrets" ] || { echo "FAIL secrets/ is missing; see docs/installation.md"; exit 1; }
check_secret postgres_password "$pg_uid"
check_secret app_db_password "$pg_uid"
check_secret database_url "$app_uid"
check_secret migration_database_url "$app_uid"
check_secret keyring.json "$app_uid"
if [ -d "$dir/secrets/connector" ]; then
  others="$(find "$dir/secrets/connector" -type f -perm /o+r 2>/dev/null | wc -l)"
  [ "$others" -eq 0 ] && ok "connector certificates are not readable by other users" ||
    bad "$others connector file(s) are readable by other users"
fi
[ -r "$dir/docker/postgres/01-app-role.sh" ] && ok "database init script present" || bad "docker/postgres/01-app-role.sh is missing"

envf="$dir/.env"
if [ ! -f "$envf" ]; then
  bad ".env is missing"
else
  val() { sed -n "s/^$1=//p" "$envf" | tail -1 | sed -e 's/^"//' -e 's/"$//'; }
  base="$(val APP_BASE_URL)"
  case "$base" in
    https://*) ok "APP_BASE_URL uses HTTPS" ;;
    http://127.0.0.1:* | http://localhost:*) warn "APP_BASE_URL is a loopback HTTP address (test installations only)" ;;
    "") bad "APP_BASE_URL is not set" ;;
    *) bad "APP_BASE_URL must be an https:// address (or loopback for a test installation)" ;;
  esac
  case "${base#*://}" in */*) bad "APP_BASE_URL must not contain a path" ;; esac
  proxy="$(val TRUST_PROXY_IP_HEADER)"
  case "${proxy:-none}" in
    none) ok "TRUST_PROXY_IP_HEADER=none (no forwarded client addresses are trusted)" ;;
    cf-connecting-ip | x-real-ip | x-forwarded-for)
      warn "TRUST_PROXY_IP_HEADER=$proxy: only correct if every request reaches the web port through that proxy" ;;
    *) bad "TRUST_PROXY_IP_HEADER has an unsupported value" ;;
  esac
  files="$(val COMPOSE_FILE)"
  if [[ "$files" == *compose.sso.yaml* ]]; then
    check_secret entra_sso_client_secret "$app_uid"
    [ -n "$(val ENTRA_SSO_TENANT_ID)" ] && [ -n "$(val ENTRA_SSO_CLIENT_ID)" ] ||
      bad "compose.sso.yaml is enabled but ENTRA_SSO_TENANT_ID or ENTRA_SSO_CLIENT_ID is empty"
  elif [ -n "$(val ENTRA_SSO_CLIENT_ID)" ]; then
    bad "ENTRA_SSO_CLIENT_ID is set but compose.sso.yaml is not in COMPOSE_FILE"
  fi
  grep -qiE '^[A-Z_]*(SECRET|PASSWORD|API_KEY)=.+' "$envf" &&
    bad ".env contains a secret-looking value; secrets belong in files under secrets/" || true
fi

echo
[ "$fail" -eq 0 ] && echo "Preflight passed." || { echo "Preflight failed: $fail problem(s)."; exit 1; }
