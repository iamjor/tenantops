# Deployment

Status: single-host Docker Compose deployment. An owner-operated test installation runs the current release; see [publication readiness](publication-readiness.md) for what is and is not verified.

For a new installation follow [First installation](installation.md). This page covers pre-flight checks, topologies and updates.

## Pre-flight on the host (read-only checks)

| Check                       | Command                                                                 | Expected                                     |
| --------------------------- | ----------------------------------------------------------------------- | -------------------------------------------- |
| Docker and Compose versions | `docker version`, `docker compose version`                              | Compose v2.24 or newer (needed for `!reset`) |
| CPU architecture            | `uname -m`                                                              | x86_64 (arm64 images are not built yet)      |
| Free memory                 | `free -h`                                                               | About 3 GB free for the default limits       |
| Free disk                   | `df -h /var/lib/docker`                                                 | 10 GB or more                                |
| Host port free              | `ss -ltn` and look for `:3080`                                          | Not in use. Pick another `APP_PORT` if taken |
| cloudflared topology        | `systemctl status cloudflared` or `docker ps --filter name=cloudflared` | Host service or container                    |
| Existing apps               | `docker ps --format '{{.Names}} {{.Ports}}'`                            | TenantOps names and ports do not collide     |

Do not stop, restart or reconfigure other containers or the tunnel during this check.

## First installation and secrets

Use [First installation](installation.md) in order: build images, create fresh protected secrets, verify container user IDs, assign the PostgreSQL password files correctly, start PostgreSQL, migrate and start web/worker. Host Node is not required for key generation.

Do not reuse development secrets, regenerate an existing keyring, overwrite secret files or remove persistent volumes. On a standard rootful Docker host, web uses UID 1000 and PostgreSQL uses UID 999; check the mappings on other runtimes.

After configuring the HTTPS hostname, bootstrap the first admin privately and enroll MFA. Create a demo workspace through the documented CLI and load fixtures before local feature UAT.

Configuration rules: empty or whitespace-only values (`KEY=`) count as not set, so `.env.example` works unchanged once `APP_BASE_URL` and the secret files are in place. Required values still fail startup when missing. Optional integrations must be complete or absent: Entra sign-in needs tenant ID, client ID and client secret together, and email needs `SMTP_URL` and `SMTP_FROM` together. Any `MCP_OAUTH_*` setting is rejected because MCP OAuth is not available in this release. Normal local configuration/startup was exercised on the host; malformed and partial integration settings remain synthetic-test evidence.

## Cloudflare Tunnel topologies

| Topology                   | Compose files                                                              | Tunnel origin                  | Notes                                            |
| -------------------------- | -------------------------------------------------------------------------- | ------------------------------ | ------------------------------------------------ |
| cloudflared on the host    | `compose.yaml`                                                             | `http://127.0.0.1:${APP_PORT}` | Web binds to loopback only                       |
| cloudflared in a container | `compose.yaml` + `compose.cloudflared.yaml` with `CLOUDFLARED_NETWORK` set | `http://tenantops-web:3000`    | No host port. Joins the existing network by name |

- Set `APP_BASE_URL` to the tunnel hostname. Secure cookies follow automatically.
- Set `TRUST_PROXY_IP_HEADER=cf-connecting-ip` only when the web service cannot be reached except through the tunnel. Otherwise keep `none`.
- Cloudflare Access in front is recommended. TenantOps authentication still applies.
- Adding the public hostname and DNS route is an owner action in the Cloudflare dashboard. The initial UAT hostname was arranged by the owner; its dashboard edits were not independently inspected.

- `/api/branding/logo`, `/api/branding/logo-dark` and `/api/branding/icon` are intentionally public (they serve the admin-saved organization logo for the sign-in page). Everything else under `/api` still requires a session or returns an error.

## Optional Entra sign-in

Entra SSO is off unless configured. Follow the operator checklist in [connector-setup.md](connector-setup.md#4-entra-sso-optional). It uses the `compose.sso.yaml` override, which mounts `secrets/entra_sso_client_secret` read-only into the web service only. The worker always receives blank SSO settings, so a missing secret never affects jobs, and installations without SSO need no change.

## Update an existing installation

Follow these steps after a fix or feature has been pushed. Run the blocks in order in the same Bash/SSH session. Stop on any failed command. These instructions update an existing installation; do not repeat initial secret generation.

Use the existing Compose overrides selected by `COMPOSE_FILE` in `.env`. Commands target only this installation's Compose project; keep neighboring applications, Cloudflare mappings and persistent volumes in place.

### 0. Select the installation's Compose project

Compose keys containers, networks and volumes by project name. A different name would start a separate, empty stack next to the existing one instead of updating it, so every command below uses the project you select here through `tenantops_project`. There is no default: enter the name the installation was created with (a new installation from [First installation](installation.md) uses `tenantops`; an older one may use another name).

```bash
cd ~/tenantops
docker compose ls --all
read -r -p "Compose project name of this installation (NAME column above): " tenantops_project
(
  set -eu
  case "${tenantops_project:?Project name is required}" in
    [!a-z0-9]* | *[!a-z0-9_-]*) echo "Not a valid Compose project name."; exit 1 ;;
  esac
  for tenantops_service in tenantops-postgres tenantops-web tenantops-worker; do
    tenantops_container="$(docker compose -p "$tenantops_project" ps -q "$tenantops_service")"
    if [ -z "$tenantops_container" ]; then
      echo "Project $tenantops_project has no running $tenantops_service. Stop and check the name."
      exit 1
    fi
    test "$(docker inspect --format '{{ index .Config.Labels "com.docker.compose.project.working_dir" }}' "$tenantops_container")" = "$PWD" \
      || { echo "$tenantops_service of $tenantops_project was started from another directory. Stop."; exit 1; }
  done
  printf 'Using Compose project: %s\n' "$tenantops_project"
)
```

The check stops before any change when the project is unknown, misses a service or belongs to another checkout. It reads only container metadata; it does not print configuration or secrets. If you reconnect during the update, set `tenantops_project` again and rerun this check.

### 1. Check the current installation and target release

Read the implementer's handoff for the target commit, migrations, configuration changes and acceptance checks. Wait for running and continuation jobs to finish in TenantOps, and avoid scheduling new work during the maintenance window.

```bash
cd ~/tenantops
git branch --show-current
git rev-parse --short HEAD
git status --short
docker compose -p "${tenantops_project:?}" ps
df -h .
```

Expected branch: `feat/foundation-mvp`. Git status must be empty. Record this baseline commit. Do not discard local changes to make the check pass.

Enter the new commit from the release handoff (prefer its full SHA):

```bash
read -r -p "Target commit from the release handoff: " tenantops_target_sha
(
  set -eu
  test "$(git branch --show-current)" = "feat/foundation-mvp"
  test -z "$(git status --porcelain)"
  case "$tenantops_target_sha" in
    ""|*[!0-9a-fA-F]*) echo "Enter a hexadecimal commit SHA."; exit 1 ;;
  esac
  test "${#tenantops_target_sha}" -ge 7
  test "${#tenantops_target_sha}" -le 40
)
```

### 2. Create and check a protected backup

Create a fresh recovery directory. Keep the printed path; later blocks use the same shell variable. The matching database, keyring, secrets and configuration form one recovery point.

```bash
tenantops_backup_dir="$(
  set -eu
  umask 077
  mkdir -p "$HOME/tenantops/backup"
  chmod 700 "$HOME/tenantops/backup"
  mktemp -d "$HOME/tenantops/backup/tenantops-backup-$(git rev-parse --short HEAD)-XXXXXXXX"
)"
(
  set -eu
  umask 077
  test -n "${tenantops_backup_dir:?Backup directory is required}"
  test -f .env
  test -f secrets/keyring.json
  git rev-parse HEAD > "$tenantops_backup_dir/baseline-commit.txt"
  printf '%s\n' "${tenantops_target_sha:?}" > "$tenantops_backup_dir/requested-target.txt"
  docker compose -p "${tenantops_project:?}" exec -T tenantops-postgres \
    pg_dump -U tenantops_owner -d tenantops -Fc > "$tenantops_backup_dir/tenantops.dump"
  test -s "$tenantops_backup_dir/tenantops.dump"
  docker compose -p "${tenantops_project:?}" exec -T tenantops-postgres \
    pg_restore -l < "$tenantops_backup_dir/tenantops.dump" > "$tenantops_backup_dir/restore-list.txt"
  test -s "$tenantops_backup_dir/restore-list.txt"
  cp .env "$tenantops_backup_dir/env.backup"
  for tenantops_compose_file in compose*.yaml compose*.yml; do
    if [ -f "$tenantops_compose_file" ]; then
      cp "$tenantops_compose_file" "$tenantops_backup_dir/"
    fi
  done
  sudo tar -czf "$tenantops_backup_dir/secrets.tar.gz" -C "$PWD" secrets
  sudo chown "$(id -u):$(id -g)" "$tenantops_backup_dir/secrets.tar.gz"
  chmod 600 "$tenantops_backup_dir/"*
  tar -tzf "$tenantops_backup_dir/secrets.tar.gz" > /dev/null
  printf 'Backup index verified: %s\n' "$tenantops_backup_dir"
  ls -lh "$tenantops_backup_dir"
)
```

The archive includes all files under `secrets/`, including the keyring, database credentials, SSO secret and connector certificates. `sudo` permits reading PostgreSQL-owned password files without changing their original ownership. Copy any active override or secret stored outside these locations into this protected recovery point too.

`pg_restore -l` checks the dump index; it is not a restore test. This local copy is access-restricted, not encrypted by these commands. Keep an encrypted copy in the organization's protected backup storage. Never commit or share backup contents.

### 3. Preserve the images actually running

Capture IDs from the running containers before building. Unique rollback tags avoid replacing an older recovery point.

```bash
(
  set -eu
  test -s "${tenantops_backup_dir:?}/restore-list.txt"
  tenantops_rollback_id="$(basename "$tenantops_backup_dir")"
  tenantops_web_container="$(docker compose -p "${tenantops_project:?}" ps -q tenantops-web)"
  tenantops_worker_container="$(docker compose -p "${tenantops_project:?}" ps -q tenantops-worker)"
  test -n "$tenantops_web_container"
  test -n "$tenantops_worker_container"
  tenantops_web_image="$(docker inspect --format '{{.Image}}' "$tenantops_web_container")"
  tenantops_worker_image="$(docker inspect --format '{{.Image}}' "$tenantops_worker_container")"
  docker tag "$tenantops_web_image" "tenantops-web:rollback-$tenantops_rollback_id"
  docker tag "$tenantops_worker_image" "tenantops-worker:rollback-$tenantops_rollback_id"
  printf '%s\n' "$tenantops_web_image" > "$tenantops_backup_dir/web-image-id.txt"
  printf '%s\n' "$tenantops_worker_image" > "$tenantops_backup_dir/worker-image-id.txt"
  printf '%s\n' "tenantops-web:rollback-$tenantops_rollback_id" > "$tenantops_backup_dir/web-rollback-tag.txt"
  printf '%s\n' "tenantops-worker:rollback-$tenantops_rollback_id" > "$tenantops_backup_dir/worker-rollback-tag.txt"
  chmod 600 "$tenantops_backup_dir/"*.txt
  printf 'Web rollback: %s\nWorker rollback: %s\n' "$tenantops_web_image" "$tenantops_worker_image"
)
```

### 4. Pull, verify the target commit and build

```bash
(
  set -eu
  test -s "${tenantops_backup_dir:?}/web-image-id.txt"
  test -s "$tenantops_backup_dir/worker-image-id.txt"
  test "$(git branch --show-current)" = "feat/foundation-mvp"
  test -z "$(git status --porcelain)"
  git pull --ff-only
  tenantops_expected_full="$(git rev-parse --verify "${tenantops_target_sha:?}^{commit}")"
  test "$(git rev-parse HEAD)" = "$tenantops_expected_full"
  git rev-parse HEAD > "$tenantops_backup_dir/deployed-source-commit.txt"
  chmod 600 "$tenantops_backup_dir/deployed-source-commit.txt"
  docker compose -p "${tenantops_project:?}" build tenantops-web tenantops-worker
)
```

Both builds must succeed. If the branch has advanced beyond the requested commit, stop and review the newer handoff before building; do not reset automatically. Apply any explicitly required configuration changes before the next step. Preserve existing secrets and the keyring.

Then run the host preflight from the updated checkout (available from the release that adds `scripts/ops/preflight.sh`). It reads only file metadata and `.env` settings and never prints secret values:

```bash
scripts/ops/preflight.sh
```

Run it as the host operator. It only reads metadata (owners, modes, sizes) and never opens secret files; if it reports that a path cannot be inspected, rerun it with `sudo` rather than loosening permissions. Stop on any `FAIL` line and fix it before migrating: missing or empty secret files, a path that cannot be inspected, secret files or the `secrets/` and connector directories with any group or other access, PostgreSQL password files not owned by UID 999 or the other secret files not owned by the web/worker user (UID 1000), a base URL that is not HTTPS (loopback HTTP only for test installations), an unsupported proxy header, or SSO settings without the `compose.sso.yaml` override and its secret. `WARN` lines need a conscious decision, for example a trusted proxy header that is only correct when every request passes through that proxy.

### 5. Stop application services, migrate and restart

Recheck that no job is running. This creates a short outage. Stop both application services so old web/worker code cannot access the database during migration. PostgreSQL stays running.

```bash
(
  set -eu
  test "$(git rev-parse HEAD)" = "$(cat "${tenantops_backup_dir:?}/deployed-source-commit.txt")"
  docker compose -p "${tenantops_project:?}" stop tenantops-web tenantops-worker
  docker compose -p "${tenantops_project:?}" --profile tools run --rm tenantops-migrate
  docker compose -p "${tenantops_project:?}" up -d --wait --wait-timeout 120 tenantops-web tenantops-worker
)
```

When a release changes the PostgreSQL service definition in `compose.yaml` (the release that installs the init script through the service entrypoint does), these commands also recreate the PostgreSQL container: a short database restart inside the same outage. The data volume is kept, and initialization scripts never run again on an existing database.

Run the migrator even when no new migration is expected. For the report-row/member-count/logo release, it applies `0005_report_rows_admin_storage`. Continue only after migration and startup succeed.

### 6. Verify readiness and sign-in

```bash
docker compose -p "${tenantops_project:?}" ps
curl -fsS http://127.0.0.1:3080/api/ready
printf '\n'
```

Expected response:

```json
{ "status": "ready" }
```

Web, worker and PostgreSQL should be healthy. This loopback URL applies to the host-tunnel topology on port 3080. Use the configured port or approved HTTPS endpoint for another topology.

Then check the database grants and the key ring from inside the new web container (read-only: privilege probes run in rolled-back transactions; encrypted values are only counted):

```bash
docker compose -p "${tenantops_project:?}" exec -T tenantops-web node dist/cli.mjs check-deployment
```

Expected: every line `OK` and `Deployment checks passed.` A `FAIL` for a privilege probe means the runtime role can change the schema or audit history: stop and rerun the migrator, which reapplies the grants. A `FAIL` for encrypted values means the mounted key ring does not match the database: stop, restore the matching key ring from the backup, and do not re-enroll users or re-enter keys.

Open the normal HTTPS address, sign in, and verify MFA or Entra SSO as configured. Check saved workspaces, settings, branding and earlier records. Readiness confirms service prerequisites; it does not prove Microsoft integration results.

### 7. Validate the changed feature

Follow the release acceptance checks. For a collection fix, refresh the affected module once, wait for completion and inspect the final job details. Let continuation jobs resume rather than queuing duplicates. Record the deployed commit, correlation ID and outcome.

For the report-row/member-count/logo release:

- Confirm the uploaded logo replaces the T mark in the header and sign-in page; reset restores the default.
- Refresh Groups and Teams once. Verify the groups step/member counts, then inspect Teams activity and its report-row view separately.
- Refresh SharePoint once. Check sites, usage and report rows. Optional admin storage stays out of module refreshes while its dedicated credential is unset.
- Run file-version, library or recycle-bin scans only when needed, with the selected scope and budget.

A Partial collection stays Partial until its coverage issue is understood. Builds and readiness do not establish that every live defect is fixed.

### Recovery point and rollback

Keep the backup and rollback tags until acceptance is complete. After reconnecting, recover the directory variable using the exact path printed in step 2, set the project name again and rerun the check in step 0:

```bash
read -r -p "Absolute backup directory for this update: " tenantops_backup_dir
test -s "$tenantops_backup_dir/baseline-commit.txt"
read -r -p "Compose project name of this installation: " tenantops_project
```

Review migration compatibility before rollback. Additive schema changes in 0003-0005 do not by themselves require restoring the database if the previous application is compatible. A database restore discards changes after the backup; it is a separate recovery decision that needs the dump, key ring and `.env` of the same backup directory (see [Backup and restore](backup-restore.md#rollback-after-an-update)).

For an image rollback with a compatible database, restore baseline source/Compose files and images together. The clean checkout is detached so branch history remains intact:

```bash
(
  set -eu
  test -z "$(git status --porcelain)"
  tenantops_baseline="$(cat "${tenantops_backup_dir:?}/baseline-commit.txt")"
  tenantops_old_web="$(cat "$tenantops_backup_dir/web-rollback-tag.txt")"
  tenantops_old_worker="$(cat "$tenantops_backup_dir/worker-rollback-tag.txt")"
  docker image inspect "$tenantops_old_web" "$tenantops_old_worker" > /dev/null
  docker compose -p "${tenantops_project:?}" stop tenantops-web tenantops-worker
  git switch --detach "$tenantops_baseline"
  docker tag "$tenantops_old_web" tenantops-web:0.1.0
  docker tag "$tenantops_old_worker" tenantops-worker:0.1.0
  docker compose -p "${tenantops_project:?}" up -d --no-build --wait --wait-timeout 120 tenantops-web tenantops-worker
)
curl -fsS http://127.0.0.1:3080/api/ready
printf '\n'
```

If local configuration changed, review the saved settings before restarting the baseline. Do not overwrite current secrets blindly. See [Backup and restore](backup-restore.md) for separately planned database recovery. Before a later update, return with `git switch feat/foundation-mvp` and repeat these steps with a fresh backup.

Never use `docker compose down -v`, global pruning, key generation or host-wide restarts for a normal update.

## Historical release notes

The notes below describe individual releases. Follow the complete [update procedure](#update-an-existing-installation) above for current commands.

## Branding and sign-in release

Migration `0003_branding_assets` added the branding table, refreshed sign-in page, favicons and optional SSO override. Use the [update procedure](#update-an-existing-installation); preserve the keyring and verify sign-in, saved branding and earlier records afterwards.

## Updating to the memory and automation release

Adds migration `0004_memory_and_automation` (five new tables, two new columns with defaults on `ai_provider_settings`, one nullable column on `chat_messages`; nothing altered or dropped) and two optional settings. Follow the same sequence as the [previous update](#update-an-existing-installation): backup and key ring copy, rollback image tags, `git pull --ff-only`, build, stop the worker, `tenantops-migrate`, start web and worker.

- Optional `.env` settings: `AUTOMATION_ALLOWED_ORIGINS` and `AUTOMATION_PRIVATE_ORIGINS` (see [Automations](guides/automations.md)). Leave both empty to keep automations unreachable; the page then refuses every connection.
- Verify after the update: sign-in and MFA; Assistant answers as before with "Memory off"; Workspace > Automations opens for administrators; no automation runs exist until someone creates and activates a binding.
- Rollback: retag the previous images. Older code ignores the new tables and columns, so no database restore is needed unless data must be rolled back. Memories and automation runs created meanwhile stay in the database unused.

A real n8n connection and restore with memory and automation rows have not been confirmed.

## Updating to the Intune collection fix

No migration and no new setting. Follow the same sequence as the [previous update](#update-an-existing-installation) (backup with key ring, keep the running image IDs for rollback, `git pull --ff-only`, build, stop the worker, `tenantops-migrate` (no pending migration expected), start web and worker). Let running refresh jobs finish before stopping the worker; an interrupted refresh resumes into its snapshot after the restart.

Verify: sign-in and MFA, branding, Documentation pages, Assistant "Memory off", Automations without connections; then refresh the Intune module and open the job: managed devices "Succeeded", policy states "Succeeded", "Partial" or "Continuing later", each with "View details".

## Updating to the SharePoint inventory and PowerShell diagnostics fix

No migration and no new setting. Same sequence as the [Intune collection fix](#updating-to-the-intune-collection-fix). The worker image includes the changed PowerShell modules; rebuild both images.

After the update the Sites tab lists Graph sites at once from existing `sharepoint.sites` inventory; storage detail appears after the next SharePoint refresh (usage report) and, only if granted, the admin source. The first complete usage refresh marks usage records stored under concealed placeholder URLs as missing; nothing is deleted. Older job steps show "Executions: Not recorded".

## Updating to the read-only SharePoint deep scans

No migration, no new setting and no new permission (the scans use the existing read app's `Sites.Read.All`). Same sequence as the [Intune collection fix](#updating-to-the-intune-collection-fix); rebuild both images. After the update the SharePoint page has "File versions" and "Recycle bin (Graph beta)" tabs, empty until an operator queues a scan from the Sites tab. Capability discovery shows both sources as "unknown" (verified at scan); it never calls them.

## Updating to the Groups, report identity and capability fix

No migration and no new setting. Same sequence as the [Intune collection fix](#updating-to-the-intune-collection-fix); rebuild both images. After the update: the next groups refresh may take several runs; usage report and Teams steps show identifier counts by reason; the Connection page shows product support, this connection and the last collection separately; "Create version storage report" requires the write app.

## Updating to the report rows, member count and logo release

Migration `0005_report_rows_admin_storage` is additive (one new table, three nullable connection columns): stop the worker, run `tenantops-migrate`, start web and worker, as in the [earlier update](#update-an-existing-installation). No new setting. After the update: module refreshes leave admin storage out until its optional credential is configured; Groups and SharePoint pages have report-row tabs; a saved organization logo replaces the T mark (reset restores it).

## Resource limits

Defaults in `compose.yaml`: postgres 768 MB, web 768 MB, worker 1.5 GB, json-file logs 3 x 10 MB per container. These are estimates and were not measured.
