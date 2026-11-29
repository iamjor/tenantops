#!/usr/bin/env bash
# Host preflight for a TenantOps checkout (see docs/deployment.md). Read-only and metadata only:
# checks that secret files exist, are not empty, belong to the container user that reads them and
# have no group or other access, that the secrets directories have no group or other access, and
# that .env has a usable base URL, proxy header and SSO setting. Never opens or prints secret files.
#
# Privilege model: run as the host operator. Secret files belong to the container users (APP_UID,
# PG_UID), so the operator usually cannot read them, which is not needed; it must be able to stat
# them (search permission on the directories). A path that cannot be inspected is a FAIL, never an
# OK. If that happens, rerun with sudo; the script still only reads metadata.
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
no_group_other() { [ $(( 8#$1 & 8#077 )) -eq 0 ]; }

# inspectable DIR: the operator can list and stat entries below DIR.
inspectable() { [ -d "$1" ] && [ -x "$1" ] && [ -r "$1" ]; }

check_dir() { # relative path
  local d="$dir/$1" mode
  if ! mode="$(stat -c %a "$d" 2>/dev/null)"; then bad "$1/ cannot be inspected (missing or permission denied)"; return 1; fi
  no_group_other "$mode" && ok "$1/ has no group or other access (mode $mode)" ||
    bad "$1/ has mode $mode; group and others must have no access (use 700)"
  inspectable "$d" || { bad "$1/ cannot be inspected by this user; rerun with sudo (metadata only)"; return 1; }
}

check_secret() { # file below secrets/, expected owner
  local f="$dir/secrets/$1" owner mode size
  if ! read -r owner mode size < <(stat -c '%u %a %s' "$f" 2>/dev/null); then
    if inspectable "$dir/secrets"; then bad "secrets/$1 is missing"; else bad "secrets/$1 cannot be inspected (permission denied)"; fi
    return
  fi
  [ -f "$f" ] || { bad "secrets/$1 is not a regular file"; return; }
  local problems=0
  [ "$size" -gt 0 ] || { bad "secrets/$1 is empty"; problems=1; }
  [ "$owner" = "$2" ] || { bad "secrets/$1 is owned by UID $owner; the container user is UID $2"; problems=1; }
  no_group_other "$mode" || { bad "secrets/$1 has mode $mode; group and others must have no access (use 600)"; problems=1; }
  [ "$problems" -eq 0 ] && ok "secrets/$1 present, mode $mode, owner $owner"
}

[ -f "$dir/compose.yaml" ] || { echo "FAIL $dir is not a TenantOps checkout"; exit 1; }
if check_dir secrets; then
  check_secret postgres_password "$pg_uid"
  check_secret app_db_password "$pg_uid"
  check_secret database_url "$app_uid"
  check_secret migration_database_url "$app_uid"
  check_secret keyring.json "$app_uid"
  if [ -e "$dir/secrets/connector" ] && check_dir secrets/connector; then
    # Every entry is listed; a listing error is a failure, not an empty result.
    if entries="$(find "$dir/secrets/connector" -mindepth 1 -printf '%U %m %y %P\n' 2>/dev/null)"; then
      bad_entries=0
      while read -r owner mode type path; do
        [ -n "$path" ] || continue
        if ! no_group_other "$mode"; then bad "secrets/connector/$path has mode $mode; group and others must have no access"; bad_entries=1; fi
        if [ "$type" = f ] && [ "$owner" != "$app_uid" ]; then bad "secrets/connector/$path is owned by UID $owner; the worker is UID $app_uid"; bad_entries=1; fi
      done <<< "$entries"
      [ "$bad_entries" -eq 0 ] && ok "connector certificates: owner UID $app_uid, no group or other access"
    else
      bad "secrets/connector cannot be listed completely (permission denied); rerun with sudo (metadata only)"
    fi
  fi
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
