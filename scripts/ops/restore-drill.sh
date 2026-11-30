#!/usr/bin/env bash
# Disposable restore drill for an existing TenantOps installation (see docs/backup-restore.md).
#
#   capture --source PROJECT --out NEW_DIR      run in the installation checkout; web and worker stopped
#   restore --capture DIR --project NEW_PROJECT [--port PORT] [--image-tag TAG]
#   verify  --capture DIR --project NEW_PROJECT
#   cleanup --capture DIR --project NEW_PROJECT
#
# The drill never touches the source database, never starts web or worker in the drill project
# (restored jobs, connector certificates and provider keys stay inert), uses new database
# passwords and a minimal .env, and removes only the project it created. Secret values are never
# printed. Secret files keep mode 0600 and are owned by the container user that reads them:
# APP_UID (web/worker image user, default 1000) and PG_UID (PostgreSQL, default 999). The operator
# needs sudo for reading owner-only source secrets and for setting that ownership; nothing is ever
# made readable by other users.
set -euo pipefail
umask 077

repo="$(cd "$(dirname "$0")/../.." && pwd)"
APP_UID="${APP_UID:-1000}"
PG_UID="${PG_UID:-999}"
[[ "$APP_UID" =~ ^[0-9]+$ && "$PG_UID" =~ ^[0-9]+$ ]] || { echo "restore-drill: invalid APP_UID or PG_UID" >&2; exit 1; }
as_root() { sudo "$@"; }
# install_secret SOURCE DEST UID: copy with mode 0600 and the given owner, without printing it.
install_secret() { as_root install -m 600 -o "$3" -g "$3" "$1" "$2"; }
die() { echo "restore-drill: $*" >&2; exit 1; }
valid_project() { [[ "$1" =~ ^[a-z0-9][a-z0-9_-]{0,62}$ ]] || die "not a valid Compose project name: $1"; }
project_in_use() {
  [ -n "$(docker ps -aq --filter "label=com.docker.compose.project=$1")" ] ||
    [ -n "$(docker volume ls -q --filter "label=com.docker.compose.project=$1")" ]
}

cmd="${1:-}"
[ -n "$cmd" ] && shift
source_project="" out="" capture="" project="" port="3093" image_tag="0.1.0"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --source) source_project="${2:-}"; shift 2 ;;
    --out) out="${2:-}"; shift 2 ;;
    --capture) capture="${2:-}"; shift 2 ;;
    --project) project="${2:-}"; shift 2 ;;
    --port) port="${2:-}"; shift 2 ;;
    --image-tag) image_tag="${2:-}"; shift 2 ;;
    *) die "unknown argument: $1" ;;
  esac
done

drill_compose() {
  # Base compose file only; the drill directory supplies secrets, .env and the init script.
  local work="$capture/drill-$project"
  docker compose -p "$project" --project-directory "$work" -f "$repo/compose.yaml" --env-file "$work/.env" "$@"
}

# source_file_state PATH: present, missing, notfile or denied. The operator usually cannot traverse
# the app-owned secrets directory, so a path the operator cannot see is checked with the same sudo
# helper that later copies it. A failed privileged check is "denied", never "missing" or "present".
source_file_state() {
  if [ -f "$1" ]; then echo present; return; fi
  if [ -e "$1" ]; then echo notfile; return; fi
  local state
  state="$(as_root sh -c 'if [ -f "$1" ]; then echo present; elif [ -e "$1" ]; then echo notfile; else echo missing; fi' state "$1" 2> /dev/null)" || state=""
  case "$state" in
    present | missing | notfile) echo "$state" ;;
    *) echo denied ;;
  esac
}

require_source_file() {
  case "$(source_file_state "$1")" in
    present) ;;
    missing) die "$1 does not exist; run capture in the installation checkout" ;;
    notfile) die "$1 is not a regular file" ;;
    *) die "cannot check $1: the privileged check (sudo) failed; nothing was changed" ;;
  esac
}

check_drill_dir() {
  [ -n "$capture" ] && [ -f "$capture/recovery-manifest.json" ] || die "--capture must name a capture directory"
  valid_project "$project"
  [ "$(cat "$capture/drill-$project/.tenantops-drill" 2>/dev/null)" = "$project" ] ||
    die "$capture/drill-$project was not created by 'restore' for project $project"
}

case "$cmd" in
  capture)
    valid_project "$source_project"
    [ -n "$out" ] || die "--out is required"
    [ ! -e "$out" ] || die "$out already exists; captures are never overwritten"
    [ -f compose.yaml ] || die "run capture in the installation checkout (compose.yaml not found)"
    require_source_file .env
    require_source_file secrets/keyring.json
    [ -n "$(docker compose -p "$source_project" ps -q --status running tenantops-postgres)" ] ||
      die "project $source_project has no running tenantops-postgres"
    for s in tenantops-web tenantops-worker; do
      [ -z "$(docker compose -p "$source_project" ps -q --status running "$s")" ] ||
        die "$s is running in $source_project. Stop web and worker first so the manifest and the dump describe the same data."
    done
    mkdir -p "$out"
    printf '%s\n' "$source_project" > "$out/source-project.txt"
    git rev-parse HEAD > "$out/source-commit.txt"
    docker compose -p "$source_project" run --rm --no-deps -T tenantops-web \
      node dist/cli.mjs recovery-manifest --out - > "$out/recovery-manifest.json"
    docker compose -p "$source_project" exec -T tenantops-postgres \
      pg_dump -U tenantops_owner -d tenantops -Fc > "$out/tenantops.dump"
    docker compose -p "$source_project" exec -T tenantops-postgres pg_restore -l < "$out/tenantops.dump" > "$out/restore-list.txt"
    test -s "$out/tenantops.dump" && test -s "$out/restore-list.txt"
    # Owner-only source files (key ring owned by the app user) are read with sudo into
    # operator-owned 0600 copies inside the 0700 capture directory.
    install_secret secrets/keyring.json "$out/keyring.json" "$(id -u)"
    install_secret .env "$out/env" "$(id -u)"
    chmod 600 "$out"/*
    echo "Capture written to $out. Start the installation again with:"
    echo "  docker compose -p \"$source_project\" up -d --no-build --wait --wait-timeout 120 tenantops-web tenantops-worker"
    ;;

  restore)
    [ -n "$capture" ] && [ -f "$capture/tenantops.dump" ] && [ -f "$capture/recovery-manifest.json" ] ||
      die "--capture must name a directory written by 'capture'"
    valid_project "$project"
    [[ "$port" =~ ^[0-9]{4,5}$ ]] || die "invalid port"
    [[ "$image_tag" =~ ^[A-Za-z0-9_.-]{1,64}$ ]] || die "invalid image tag"
    # The drill never builds: it uses an existing web image (the one the backup's release runs, or
    # a uniquely tagged disposable build on a test host).
    docker image inspect "tenantops-web:$image_tag" > /dev/null 2>&1 ||
      die "image tenantops-web:$image_tag not found; build it first (on a test host use a unique TENANTOPS_IMAGE_TAG)"
    src="$(cat "$capture/source-project.txt")"
    [ "$project" != "$src" ] || die "the drill project must differ from the source project $src"
    ! project_in_use "$project" || die "project $project already has containers or volumes; choose a new name"
    src_port="$(sed -n 's/^APP_PORT=//p' "$capture/env" | tail -1)"
    [ "$port" != "${src_port:-3080}" ] || die "port $port is the source installation's port"
    [ -z "$(ss -ltnH "sport = :$port" 2>/dev/null)" ] || die "port $port is in use"
    work="$capture/drill-$project"
    [ ! -e "$work" ] || die "$work already exists"
    mkdir -p "$work/secrets/connector" "$work/docker/postgres" "$work/staging"
    printf '%s\n' "$project" > "$work/.tenantops-drill"
    cp "$repo/docker/postgres/01-app-role.sh" "$work/docker/postgres/01-app-role.sh"
    # New database credentials, generated in an operator-only staging directory, then installed
    # with mode 0600 for the container user that reads each file. The captured key ring is
    # required to open encrypted values. No connector certificate is copied.
    stage="$work/staging"
    openssl rand -hex 32 > "$stage/postgres_password"
    openssl rand -hex 32 > "$stage/app_db_password"
    printf 'postgres://tenantops_app:%s@tenantops-postgres:5432/tenantops\n' "$(cat "$stage/app_db_password")" > "$stage/database_url"
    printf 'postgres://tenantops_owner:%s@tenantops-postgres:5432/tenantops\n' "$(cat "$stage/postgres_password")" > "$stage/migration_database_url"
    install_secret "$stage/postgres_password" "$work/secrets/postgres_password" "$PG_UID"
    install_secret "$stage/app_db_password" "$work/secrets/app_db_password" "$PG_UID"
    install_secret "$stage/database_url" "$work/secrets/database_url" "$APP_UID"
    install_secret "$stage/migration_database_url" "$work/secrets/migration_database_url" "$APP_UID"
    install_secret "$capture/keyring.json" "$work/secrets/keyring.json" "$APP_UID"
    rm -rf "$stage"
    # Minimal, inert configuration: loopback only, no trusted proxy, and none of the source's SSO,
    # AI, automation or other integration settings (their credentials are not copied).
    printf 'APP_PORT=%s\nAPP_BASE_URL=http://127.0.0.1:%s\nTRUST_PROXY_IP_HEADER=none\nLOG_LEVEL=info\nTENANTOPS_IMAGE_TAG=%s\n' \
      "$port" "$port" "$image_tag" > "$work/.env"
    drill_compose up -d --no-build --wait --wait-timeout 120 tenantops-postgres
    drill_compose exec -T tenantops-postgres \
      pg_restore -U tenantops_owner -d tenantops --clean --if-exists --exit-on-error < "$capture/tenantops.dump"
    drill_compose --profile tools run --rm tenantops-migrate
    echo "Restored into project $project. Next: $0 verify --capture \"$capture\" --project $project"
    ;;

  verify)
    check_drill_dir
    work="$capture/drill-$project"
    cp "$capture/recovery-manifest.json" "$work/expected.json" && chmod 644 "$work/expected.json"
    status=0
    verify_restore() {
      drill_compose run --rm --no-deps -T -v "$work/expected.json:/tmp/expected.json:ro" tenantops-web \
        node dist/cli.mjs verify-restore --expect /tmp/expected.json
    }
    verify_restore || { echo "FAIL restored data does not match the capture"; status=1; }
    read -r -p "Email of a local account with MFA in the restored data: " mfa_email
    read -r -s -p "Current authenticator code for that account: " mfa_code; echo
    printf '%s\n' "$mfa_code" | drill_compose run --rm --no-deps -T tenantops-web \
      node dist/cli.mjs check-mfa --email "$mfa_email" || status=1
    # Fail-closed check with a synthetic wrong key ring. Only exit status 0 together with the exact
    # result line counts; Docker, configuration, key-file or database errors, a missing result, no
    # encrypted values or values that open are all failures.
    printf '{"active":"1","keys":{"1":"%s"}}\n' "$(openssl rand -base64 32)" > "$work/wrong-keyring.json"
    chmod 644 "$work/wrong-keyring.json"
    wrong_status=0
    wrong_out="$(drill_compose run --rm --no-deps -T -v "$work/wrong-keyring.json:/tmp/wrong.json:ro" \
      -v "$work/expected.json:/tmp/expected.json:ro" -e TENANTOPS_ROOT_KEY_FILE=/tmp/wrong.json tenantops-web \
      node dist/cli.mjs check-wrong-key --expect /tmp/expected.json)" || wrong_status=$?
    if [ "$wrong_status" -eq 0 ] && printf '%s\n' "$wrong_out" | grep -qx 'WRONG_KEY_RESULT=fail-closed'; then
      echo "OK wrong key ring: the restored values exist and none opens"
    else
      echo "FAIL wrong key ring check (exit $wrong_status): $(printf '%s' "$wrong_out" | grep -m1 '^WRONG_KEY_RESULT=' || echo 'no result')"
      status=1
    fi
    # The checks must not have changed anything: compare again with the matching key ring.
    verify_restore > /dev/null || { echo "FAIL data or ciphertext changed during verification"; status=1; }
    rm -f "$work/wrong-keyring.json"
    [ "$status" -eq 0 ] && echo "Restore drill verified." || { echo "Restore drill NOT verified."; exit 1; }
    ;;

  cleanup)
    check_drill_dir
    drill_compose down -v
    as_root rm -rf "$capture/drill-$project"
    echo "Removed drill project $project and its directory. The capture in $capture is kept."
    ;;

  *)
    sed -n '2,11p' "$0"
    exit 2
    ;;
esac
