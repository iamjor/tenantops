# Backup and restore

Status (29 November 2026): **restore verification is automated against synthetic data; the Docker restore drill has not been executed on an installation.** Protected dumps and dump-index checks were confirmed by the owner earlier. Listing a dump with `pg_restore -l` is not a restore test.

| Evidence                                   | Scope                                                                                                                                                                                                                                                                                                                                                                                             | Status                                                                    |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `tests/integration/recovery-drill.test.ts` | Populated synthetic database copied into an independent database; row counts, schema, organization images, encrypted values, runtime-role privileges, MFA sign-in, scope holds, lease recovery, no resubmission of a submitted change, wrong key ring fails closed. The test database has no `pg_dump`, so the copy uses `CREATE DATABASE ... TEMPLATE`; dump and restore fidelity is not covered | Passing                                                                   |
| `tests/integration/schema-upgrade.test.ts` | Populated database at the previous schema (derived from the migration journal) upgraded to the current one; rows, encrypted values and application reads preserved                                                                                                                                                                                                                                | Passing                                                                   |
| `tests/integration/key-rotation.test.ts`   | Every encrypted column survives `rekey` followed by removal of the old key                                                                                                                                                                                                                                                                                                                        | Passing                                                                   |
| `scripts/ops/restore-drill.sh` (Docker)    | Real `pg_dump`/`pg_restore` into a disposable Compose project with new database credentials                                                                                                                                                                                                                                                                                                       | Not executed; safety refusals tested with a stub (`restore-drill-script`) |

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

Run on the installation host during a maintenance window. The drill never touches the source database, never starts web or worker in the drill project (restored jobs, provider keys and connector certificates stay inert; no certificate is copied), generates new database passwords, and removes only the project it created. It uses the images already on the host (`--no-build`), so it does not replace the installation's image tags. No global prune.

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

| Step    | Expected                                                                                                         | Stop when                                                                                           |
| ------- | ---------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| capture | Manifest, dump, index listing, key ring and `.env` copy in a new mode-700 directory                              | Web or worker still running; the directory exists; the manifest reports unreadable encrypted values |
| restore | PostgreSQL healthy in the drill project; `pg_restore` without errors; migrator reports applied                   | The drill project or port equals the source or is already in use; any restore or migration error    |
| verify  | `Restore verified.` from `verify-restore`; `OK second factor` for an enrolled local account; `OK wrong key ring` | Any `MISMATCH` or `FAIL` line                                                                       |
| cleanup | Drill containers and volume removed; the capture directory is kept                                               | The drill directory marker does not name the project                                                |

`check-mfa` reads one authenticator code from standard input, opens the restored seed and validates the code without creating a session or changing the database. Keep the capture as a recovery point or delete it like any other protected backup.

## Rollback after an update

Two different operations:

- **Application-only rollback** (the database stays): restore the baseline source and the rollback image tags recorded in the update's backup directory ([rollback](deployment.md#recovery-point-and-rollback)). Possible only when the previous application works with the current schema. All migrations so far are additive; an older release ignores new tables and columns. Do not assume this for future migrations: check the release notes.
- **Rollback with a database restore**: needed when the previous application cannot use the current schema or data must return to the backup point. It replaces everything written after the backup. Restore the update's dump together with the key ring and `.env` from the same backup directory, with web and worker stopped, after the restore drill has passed for that kind of dump. This is a separate, deliberate recovery decision; never restore over a running installation as a test.

## Jobs after restore

Jobs that were `running` at backup time keep their lease until it expires, then are reclaimed. Mutating jobs in `submitted_external` or `verifying` resume by reading status from their checkpoint and are never submitted again; a scope reservation stays held until reconciliation sees completion evidence. Review any `unknown_external_outcome` jobs by hand. A restored installation that should not act on its jobs (a drill) must not run the worker.

## Key rotation

`node dist/cli.mjs generate-key --file <keyring>` adds and activates a new key. `node dist/cli.mjs rekey` re-encrypts every value in every encrypted column and reports per column how many values remain under another key and how many do not open. `rekey --check` only counts. Remove an old key only after `rekey` reports 0 remaining and 0 unreadable and a backup with the new key ring has been verified.
