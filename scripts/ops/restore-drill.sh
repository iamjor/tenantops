#!/usr/bin/env bash
# Disposable restore drill for an existing TenantOps installation (see docs/backup-restore.md).
#
#   capture --source PROJECT --out NEW_DIR      run in the installation checkout; web and worker stopped
#   restore --capture DIR --project NEW_PROJECT [--port PORT]
#   verify  --capture DIR --project NEW_PROJECT
#   cleanup --capture DIR --project NEW_PROJECT
#
# The drill never touches the source database, never starts web or worker in the drill project
# (restored jobs, connector certificates and provider keys stay inert), uses new database
# passwords, and removes only the project it created. Secret values are never printed.
set -euo pipefail
umask 077

repo="$(cd "$(dirname "$0")/../.." && pwd)"
die() { echo "restore-drill: $*" >&2; exit 1; }
valid_project() { [[ "$1" =~ ^[a-z0-9][a-z0-9_-]{0,62}$ ]] || die "not a valid Compose project name: $1"; }
project_in_use() {
  [ -n "$(docker ps -aq --filter "label=com.docker.compose.project=$1")" ] ||
    [ -n "$(docker volume ls -q --filter "label=com.docker.compose.project=$1")" ]
}

cmd="${1:-}"
[ -n "$cmd" ] && shift
source_project="" out="" capture="" project="" port="3093"
while [ "$#" -gt 0 ]; do
  case "$1" in
    --source) source_project="${2:-}"; shift 2 ;;
    --out) out="${2:-}"; shift 2 ;;
    --capture) capture="${2:-}"; shift 2 ;;
    --project) project="${2:-}"; shift 2 ;;
    --port) port="${2:-}"; shift 2 ;;
    *) die "unknown argument: $1" ;;
  esac
done

drill_compose() {
  # Base compose file only; the drill directory supplies secrets, .env and the init script.
  local work="$capture/drill-$project"
  docker compose -p "$project" --project-directory "$work" -f "$repo/compose.yaml" --env-file "$work/.env" "$@"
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
    [ -f .env ] && [ -f secrets/keyring.json ] || die "run capture in the installation checkout"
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
    cp secrets/keyring.json "$out/keyring.json"
    cp .env "$out/env"
    chmod 600 "$out"/*
    echo "Capture written to $out. Start the installation again with:"
    echo "  docker compose -p \"$source_project\" up -d --no-build --wait --wait-timeout 120 tenantops-web tenantops-worker"
    ;;

  restore)
    [ -n "$capture" ] && [ -f "$capture/tenantops.dump" ] && [ -f "$capture/recovery-manifest.json" ] ||
      die "--capture must name a directory written by 'capture'"
    valid_project "$project"
    [[ "$port" =~ ^[0-9]{4,5}$ ]] || die "invalid port"
    src="$(cat "$capture/source-project.txt")"
    [ "$project" != "$src" ] || die "the drill project must differ from the source project $src"
    ! project_in_use "$project" || die "project $project already has containers or volumes; choose a new name"
    src_port="$(sed -n 's/^APP_PORT=//p' "$capture/env" | tail -1)"
    [ "$port" != "${src_port:-3080}" ] || die "port $port is the source installation's port"
    [ -z "$(ss -ltnH "sport = :$port" 2>/dev/null)" ] || die "port $port is in use"
    work="$capture/drill-$project"
    [ ! -e "$work" ] || die "$work already exists"
    mkdir -p "$work/secrets/connector" "$work/docker/postgres"
    printf '%s\n' "$project" > "$work/.tenantops-drill"
    cp "$repo/docker/postgres/01-app-role.sh" "$work/docker/postgres/01-app-role.sh"
    # New database credentials; the captured key ring is required to open encrypted values.
    openssl rand -hex 32 > "$work/secrets/postgres_password"
    openssl rand -hex 32 > "$work/secrets/app_db_password"
    printf 'postgres://tenantops_app:%s@tenantops-postgres:5432/tenantops\n' "$(cat "$work/secrets/app_db_password")" > "$work/secrets/database_url"
    printf 'postgres://tenantops_owner:%s@tenantops-postgres:5432/tenantops\n' "$(cat "$work/secrets/postgres_password")" > "$work/secrets/migration_database_url"
    cp "$capture/keyring.json" "$work/secrets/keyring.json"
    grep -v -E '^(APP_PORT|APP_BASE_URL|COMPOSE_FILE)=' "$capture/env" > "$work/.env"
    printf 'APP_PORT=%s\nAPP_BASE_URL=http://127.0.0.1:%s\n' "$port" "$port" >> "$work/.env"
    sudo chown 999:999 "$work/secrets/postgres_password" "$work/secrets/app_db_password"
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
    drill_compose run --rm --no-deps -T -v "$work/expected.json:/tmp/expected.json:ro" tenantops-web \
      node dist/cli.mjs verify-restore --expect /tmp/expected.json || status=1
    read -r -p "Email of a local account with MFA in the restored data: " mfa_email
    read -r -s -p "Current authenticator code for that account: " mfa_code; echo
    printf '%s\n' "$mfa_code" | drill_compose run --rm --no-deps -T tenantops-web \
      node dist/cli.mjs check-mfa --email "$mfa_email" || status=1
    # Fail-closed check with a synthetic wrong key ring: nothing may open, nothing may change.
    printf '{"active":"1","keys":{"1":"%s"}}\n' "$(openssl rand -base64 32)" > "$work/wrong-keyring.json"
    chmod 644 "$work/wrong-keyring.json"
    if drill_compose run --rm --no-deps -T -v "$work/wrong-keyring.json:/tmp/wrong.json:ro" \
      -e TENANTOPS_ROOT_KEY_FILE=/tmp/wrong.json tenantops-web \
      node dist/cli.mjs recovery-manifest --out - > /dev/null; then
      echo "FAIL encrypted values opened with a wrong key ring"; status=1
    else
      echo "OK wrong key ring: encrypted values do not open"
    fi
    [ "$status" -eq 0 ] && echo "Restore drill verified." || { echo "Restore drill NOT verified."; exit 1; }
    ;;

  cleanup)
    check_drill_dir
    drill_compose down -v
    sudo rm -rf "$capture/drill-$project"
    echo "Removed drill project $project and its directory. The capture in $capture is kept."
    ;;

  *)
    sed -n '2,11p' "$0"
    exit 2
    ;;
esac
