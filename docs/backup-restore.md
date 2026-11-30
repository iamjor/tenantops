# Backup and restore

Status (30 November 2026): **restore verification is automated against synthetic data, and the Docker restore drill and the key rotation procedure were executed by the owner on a disposable test installation with synthetic data.** The production installation has not had a restore drill. Listing a dump with `pg_restore -l` is not a restore test.

| Evidence                                                                  | Scope                                                                                                                                                                                                                                                                                                                                                                                             | Status                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/integration/recovery-drill.test.ts`                                | Populated synthetic database copied into an independent database; row counts, schema, organization images, encrypted values, runtime-role privileges, MFA sign-in, scope holds, lease recovery, no resubmission of a submitted change, wrong key ring fails closed. The test database has no `pg_dump`, so the copy uses `CREATE DATABASE ... TEMPLATE`; dump and restore fidelity is not covered | Passing                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `tests/integration/schema-upgrade.test.ts`                                | Populated database at the previous schema (derived from the migration journal) upgraded to the current one; rows, encrypted values and application reads preserved                                                                                                                                                                                                                                | Passing                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `tests/integration/key-rotation.test.ts`, `key-rotation-protocol.test.ts` | Every encrypted column survives `rekey` and retirement of the old key; key changes refuse while a writer with a cached key ring is connected; a stale writer's values block retirement until a quiet rekey; a missing older key is merged from a backup ring without replacing newer keys; exit statuses checked through the real CLI                                                             | Passing                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `scripts/ops/restore-drill.sh` (Docker)                                   | Real `pg_dump`/`pg_restore` into a disposable Compose project with new database credentials                                                                                                                                                                                                                                                                                                       | Owner-executed on a disposable test installation (uniquely tagged images, synthetic data): capture as the unprivileged operator through sudo, restore, `Restore drill verified.` (data comparison, eight privilege probes, restored MFA, wrong key ring fails closed). Script paths also tested with stub `docker` and `sudo`                                                                                                                           |
| Key rotation procedure (Docker)                                           | Rotation, retirement of the old key, recovery of a missing key with `merge-key`, a later rotation; services recreated and checked from inside                                                                                                                                                                                                                                                     | Owner-executed on the same test installation: every quiet check `remaining=0 unreadable=0 writers=0` where expected, missing key reported with exit 2 and merged in the restored copy, checks inside recreated web and worker, MFA sign-in afterwards. Covers one populated encrypted value (a TOTP seed); the other five encrypted column types were empty in that fixture and are covered with populated data only by the automated integration tests |

Limits of the owner-executed Docker evidence: one populated encrypted value (a TOTP seed); the other five encrypted column types were empty in that fixture and are covered with populated data only by the automated integration tests. The checks inside the containers ran fresh CLI processes against the mounted key ring; a populated provider or automation secret was not decrypted by a long-running worker. Image layers were not fully inspected. No production installation, real tenant or AI provider was involved.

## What to back up

| Item                   | Location                  | Method                                |
| ---------------------- | ------------------------- | ------------------------------------- |
| Database               | volume `tenantops-pgdata` | `pg_dump` custom format               |
| Key ring               | `secrets/keyring.json`    | Copy to a separate protected location |
| Other secrets          | `secrets/`                | Copy with the key ring                |
| Connector certificates | `secrets/connector/`      | Organization vault (can be reissued)  |
| Configuration          | `.env`                    | Copy                                  |

The key ring and the database belong together. Encrypted columns: TOTP seeds (enrolled and pending), AI provider keys, assistant memories, automation connection secrets and OIDC verifiers. Without the matching key ring none of them opens: decryption fails with an error (AES-GCM authentication), MFA sign-in and AI provider use fail, and nothing is reset, re-enrolled or deleted. Restoring the matching key ring makes them readable again. This is checked by the restore drill test.

The protected backup taken before every update is in [Update an existing installation](deployment.md#2-create-and-check-a-protected-backup). Store backups encrypted. They contain tenant inventory (organization data), audit events and hashed credentials.

## Recovery manifest

A manifest records what a recovery point must contain, without any secret or row content: row counts per table, a schema fingerprint, jobs and reservations by state, SHA-256 of organization images, and per encrypted column the number of values and how many open with the key ring. It is created as the runtime role:

```bash
docker compose -p "${tenantops_project:?}" exec -T tenantops-web node dist/cli.mjs recovery-manifest --out - > recovery-manifest.json
```

`verify-restore --expect <manifest>` compares a restored database with it and probes the runtime role: creating or altering tables, writing migration metadata and updating or deleting audit events must be refused; ordinary reads and writes and appending audit events must be allowed. Probes run in transactions that are rolled back. Sessions, rate-limit buckets and OIDC transactions change while an installation is idle; they are counted but not compared. For an exact comparison the manifest and the dump must describe the same data, so the drill captures both with web and worker stopped.

## Restore drill (disposable, Docker)

Run on the installation host during a maintenance window. The drill never touches the source database, never starts web or worker in the drill project (restored jobs, provider keys and connector certificates stay inert; no certificate is copied), generates new database passwords, writes a minimal `.env` (loopback address, no trusted proxy, none of the source's SSO, AI or automation settings) and removes only the project it created. It never builds: it uses an existing web image, by default the installation's (`--image-tag` selects a uniquely tagged disposable build on a test host). No global prune.

Permissions: run as the host operator with sudo. Source secrets are owned by the container users and are copied with sudo into operator-owned 0600 files inside the 0700 capture directory. In the drill, generated database URLs and the key ring are installed for the web/worker user (`APP_UID`, default 1000) and the PostgreSQL password files for `PG_UID` (default 999), all mode 0600. Set `APP_UID` and `PG_UID` if the images run as other users. Nothing is made readable by group or others.

```bash
cd ~/tenantops
scripts/ops/preflight.sh
# 1. Quiet point: stop web and worker of the installation (short outage), capture, start again.
docker compose -p "${tenantops_project:?}" stop tenantops-web tenantops-worker
scripts/ops/restore-drill.sh capture --source "$tenantops_project" --out "$HOME/tenantops-drill-$(date -u +%Y%m%dT%H%M%SZ)"
docker compose -p "$tenantops_project" up -d --no-build --wait --wait-timeout 120 tenantops-web tenantops-worker
# 2. Restore into a new project on a free loopback port, verify, clean up.
scripts/ops/restore-drill.sh restore --capture <capture dir> --project tenantops-restore-drill --port 3093
scripts/ops/restore-drill.sh verify  --capture <capture dir> --project tenantops-restore-drill
scripts/ops/restore-drill.sh cleanup --capture <capture dir> --project tenantops-restore-drill
```

Expected results and stops:

| Step    | Expected                                                                                                                                                                                                              | Stop when                                                                                           |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| capture | Manifest, dump, index listing, key ring and `.env` copy in a new mode-700 directory                                                                                                                                   | Web or worker still running; the directory exists; the manifest reports unreadable encrypted values |
| restore | PostgreSQL healthy in the drill project; `pg_restore` without errors; migrator reports applied                                                                                                                        | The drill project or port equals the source or is already in use; any restore or migration error    |
| verify  | `Restore verified.` from `verify-restore` (row counts, schema, images, ciphertext digests, privileges); `OK second factor` for an enrolled local account; `OK wrong key ring`; a second `verify-restore` still passes | Any `MISMATCH` or `FAIL` line; `Restore drill NOT verified.`                                        |
| cleanup | Drill containers and volume removed; the capture directory is kept                                                                                                                                                    | The drill directory marker does not name the project                                                |

The wrong-key step runs `check-wrong-key` with a synthetic key ring and passes only on exit status 0 together with the exact line `WRONG_KEY_RESULT=fail-closed`, which requires the database to hold the backed-up data (same row counts and ciphertext digests), at least one encrypted value, and no value that opens. A Docker or configuration error, a missing key file, a database error, no result, no encrypted values or any value that opens fails the drill.

`check-mfa` reads one authenticator code from standard input, opens the restored seed and validates the code without creating a session or changing the database. Keep the capture as a recovery point or delete it like any other protected backup.

## Rollback after an update

Two different operations:

- **Application-only rollback** (the database stays): restore the baseline source and the rollback image tags recorded in the update's backup directory ([rollback](deployment.md#recovery-point-and-rollback)). Possible only when the previous application works with the current schema. All migrations so far are additive; an older release ignores new tables and columns. Do not assume this for future migrations: check the release notes.
- **Rollback with a database restore**: needed when the previous application cannot use the current schema or data must return to the backup point. It replaces everything written after the backup. Restore the update's dump together with the key ring and `.env` from the same backup directory, with web and worker stopped, after the restore drill has passed for that kind of dump. This is a separate, deliberate recovery decision; never restore over a running installation as a test.

## Jobs after restore

Jobs that were `running` at backup time keep their lease until it expires, then are reclaimed. Mutating jobs in `submitted_external` or `verifying` resume by reading status from their checkpoint and are never submitted again; a scope reservation stays held until reconciliation sees completion evidence. Review any `unknown_external_outcome` jobs by hand. A restored installation that should not act on its jobs (a drill) must not run the worker.

## Key rotation

Web and worker load the key ring once when they start and keep it. A running process does not see a key added later and keeps encrypting with the key that was active at its start. Rotation therefore happens in a maintenance window with web and worker stopped, in fresh one-shot processes, and the services start again with the new key ring. `rekey` and `retire-key` refuse while any other application session (web, worker or another non-CLI process) is connected to the database. There is no hot reload.

Exit status of `rekey`, `rekey --check`, `retire-key` and `merge-key`: 0 healthy or done; 2 values remain under another key, values do not open, or the change was refused; 3 web or worker sessions are still connected. `rekey --check` prints one summary line, `REKEY_CHECK remaining=N unreadable=N writers=N`.

Select the installation's web image once (`tenantops_project` selected as in [step 0](deployment.md#0-select-the-installations-compose-project)). The one-shot key commands must run the exact image the installation runs, never a default tag that may be missing or belong to something else, and never a pulled image. This works for default installations (`tenantops-web:0.1.0`) and for test installations with their own `TENANTOPS_IMAGE_TAG`:

```bash
cd ~/tenantops
tenantops_web_container="$(docker compose -p "${tenantops_project:?}" ps -aq tenantops-web)"
tenantops_image="$(docker inspect --format '{{.Image}}' "$tenantops_web_container" 2> /dev/null || true)"
tenantops_configured_image="$(docker compose -p "$tenantops_project" config --images | grep -m1 '^tenantops-web:' || true)"
(
  set -eu
  case "$tenantops_image" in
    sha256:*) ;;
    *) echo "No web container in project $tenantops_project; stop."; exit 1 ;;
  esac
  docker image inspect "$tenantops_image" > /dev/null
  test -n "$tenantops_configured_image"
  test "$(docker image inspect --format '{{.Id}}' "$tenantops_configured_image" 2> /dev/null)" = "$tenantops_image" ||
    { echo "Compose would use $tenantops_configured_image, which is not the image the installation runs; stop."; exit 1; }
  printf 'Key commands use %s (%s)\n' "$tenantops_configured_image" "$tenantops_image"
)
```

Stop if the check fails: the configured tag is missing, points to another image, or the project has no web container. Do not build or pull to make it pass during a maintenance window. Raw `docker run` commands below use the image ID with `--pull never`; `docker compose run` commands use the configured tag, which the check proved to be the same image.

Add a key and re-encrypt:

```bash
# 1. Protected backup of database and key ring first (deployment.md, step 2).
# 2. Stop every writer.
docker compose -p "${tenantops_project:?}" stop tenantops-web tenantops-worker
# 3. Add and activate a new key in the key-ring file (one-shot container, no network).
docker run --rm --pull never --network none --user 0 --mount "type=bind,src=$PWD/secrets,dst=/out" \
  "${tenantops_image:?}" node dist/cli.mjs generate-key --file /out/keyring.json
# 4. Re-encrypt in a fresh process that loads the new key ring, then confirm at the quiet point.
docker compose -p "${tenantops_project:?}" run --rm --no-deps tenantops-web node dist/cli.mjs rekey
docker compose -p "${tenantops_project:?}" run --rm --no-deps tenantops-web node dist/cli.mjs rekey --check --require-quiet
# 5. Recreate the services so they start with fresh mounts of the new key ring, then check from inside.
docker compose -p "${tenantops_project:?}" up -d --no-build --force-recreate --wait --wait-timeout 120 tenantops-web tenantops-worker
docker compose -p "${tenantops_project:?}" exec -T tenantops-web node dist/cli.mjs rekey --check
```

Expected: step 4 reports `REKEY remaining=0 unreadable=0` and `REKEY_CHECK remaining=0 unreadable=0 writers=0` with exit status 0; step 5 reports `REKEY_CHECK remaining=0 unreadable=0` from inside the running web container (its mounted key ring opens everything) and sign-in with MFA works. Stop on exit status 3 (a writer is still connected: stop it, do not continue), and on exit status 2 (keep every key; find out which values do not open before going further). Back up the new key ring. Recreating instead of only starting the containers is the conservative choice after a key-file change: it guarantees fresh file mounts; whether a plain start also sees a replaced file has not been verified.

Retire the old key later, in another window, after a verified backup with the new key ring (select the image as above first):

```bash
docker compose -p "${tenantops_project:?}" stop tenantops-web tenantops-worker
docker compose -p "${tenantops_project:?}" run --rm --no-deps tenantops-web node dist/cli.mjs rekey --check --require-quiet
docker compose -p "${tenantops_project:?}" run --rm --no-deps --user 0 --cap-add CHOWN --cap-add DAC_OVERRIDE \
  -v "$PWD/secrets:/out" tenantops-web \
  node dist/cli.mjs retire-key --file /out/keyring.json --id <old key id>
docker compose -p "${tenantops_project:?}" up -d --no-build --force-recreate --wait --wait-timeout 120 tenantops-web tenantops-worker
docker compose -p "${tenantops_project:?}" exec -T tenantops-web node dist/cli.mjs rekey --check
```

The key-file commands run as root inside a one-shot container so they can replace the owner-only key ring (the web service drops all capabilities, so `retire-key` adds back only `CHOWN` and `DAC_OVERRIDE` for that one run); the replaced file keeps its owner (the application user) and mode 0600, and the commands print key ids only. `retire-key` removes the key only if it is not active, no stored value references it, every value opens without it and no other application session is connected; otherwise it changes nothing and exits 2 or 3.

### Values that do not open

`rekey --check` exits 2 with `unreadable` above 0 when stored values use a key that is not in the mounted key ring, for example after an old key was removed too early (releases before the rotation fix re-encrypted only TOTP seeds and AI provider keys). The data is not lost while the missing key exists in a protected backup of an earlier key ring. Do not replace the current key ring with the backup: that would drop newer keys. Merge the missing keys instead, with writers stopped and the image selected as above:

```bash
docker run --rm --pull never --network none --user 0 --mount "type=bind,src=$PWD/secrets,dst=/out" \
  --mount "type=bind,src=<backup directory>,dst=/backup,readonly" \
  "${tenantops_image:?}" node dist/cli.mjs merge-key --from /backup/keyring.json --into /out/keyring.json
```

`merge-key` adds only key ids that are missing, keeps the active key and every current key, prints key ids only, and refuses without writing anything if a key id exists in both rings with different bytes (exit 2: investigate which ring is genuine; never pick one by guess). Then run `rekey` and `rekey --check --require-quiet`, recreate the services and check from inside as above. Values are lost only if the key that encrypted them exists in no key ring and no backup.
