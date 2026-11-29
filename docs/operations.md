# Operations

Reviewed 21 November 2026 for version 0.1.0. Commands use the Compose project name `tenantops` from [First installation](installation.md); adjust `-p` for your installation.

## CLI

Run inside the web container (`docker compose exec tenantops-web node dist/cli.mjs <command>`), or with `npm run cli -- <command>` in development.

| Command                                       | Purpose                                                                                                                                                                                 |
| --------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `migrate`                                     | Apply migrations and runtime grants (owner credential)                                                                                                                                  |
| `bootstrap-admin --email E --name N`          | First admin only. Refuses if any admin exists                                                                                                                                           |
| `reset-link --email E`                        | Single-use password reset link (30 minutes). MFA stays required                                                                                                                         |
| `reset-mfa --email E`                         | Clear a lost second factor. Audited, ends sessions                                                                                                                                      |
| `generate-key --file PATH`                    | Create a key ring or add a new active key                                                                                                                                               |
| `rekey [--check [--require-quiet]]`           | Re-encrypt every encrypted column with the active key (web and worker stopped); `--check` only counts. Exit 0 healthy, 2 values under another key or unreadable, 3 web/worker connected |
| `retire-key --file PATH --id N`               | Remove an unused, non-active key from a key-ring file (web and worker stopped)                                                                                                          |
| `merge-key --from BACKUP --into PATH`         | Add keys missing from a key ring from a backup ring; refuses key-id conflicts                                                                                                           |
| `create-workspace --name N --mode demo\|live` | Create a workspace                                                                                                                                                                      |
| `load-demo --workspace ID`                    | Load synthetic data into a demo workspace                                                                                                                                               |
| `check-config`                                | Validate configuration and the key ring                                                                                                                                                 |
| `check-deployment`                            | Probe runtime database privileges and key-ring readability (read-only)                                                                                                                  |
| `recovery-manifest --out PATH                 | -`                                                                                                                                                                                      | Record row counts, schema, image hashes and key-ring readability for a backup |
| `verify-restore --expect PATH`                | Compare a restored database with its manifest and probe privileges                                                                                                                      |
| `check-mfa --email E`                         | Check one authenticator code (stdin) against a restored seed, read-only                                                                                                                 |
| `check-wrong-key --expect PATH`               | Restore drill: prove restored values do not open with a wrong key ring                                                                                                                  |

## Routine tasks

| Task                                | Frequency                          | How                                                                                             |
| ----------------------------------- | ---------------------------------- | ----------------------------------------------------------------------------------------------- |
| Review findings and failed jobs     | Daily                              | Dashboard, Jobs                                                                                 |
| Check capability states             | Weekly and after Microsoft changes | Connection, run discovery                                                                       |
| Backup                              | Daily                              | [backup-restore.md](backup-restore.md)                                                          |
| Certificate expiry                  | Monthly                            | Apps and credentials lists the TenantOps apps; rotate 30 days ahead                             |
| Key rotation                        | Yearly or on suspicion             | Maintenance window with web and worker stopped ([key rotation](backup-restore.md#key-rotation)) |
| Restore drill                       | Quarterly and after major upgrades | `scripts/ops/restore-drill.sh` ([backup-restore.md](backup-restore.md))                         |
| Dependency and image updates        | Monthly                            | Update pins, run the full test suite, rebuild                                                   |
| Review MCP clients and AI providers | Quarterly                          | Integrations                                                                                    |

## Worker

- Concurrency `WORKER_CONCURRENCY` (default 2). Leases of `WORKER_LEASE_SECONDS` (default 120) are renewed by heartbeat. An expired lease makes the job reclaimable.
- Only one active job per scope (for example per site) can exist. A second request returns a conflict.
- Maintenance runs inside the worker about every 5 minutes: expiring previews, pruning sessions, tokens and rate-limit buckets, chat retention, expired assistant memories, and dispatch of due automation schedules.
- Graceful stop: SIGTERM stops claiming and waits up to 25 s for running jobs (the Compose stop grace period is 40 s), then exits. Unfinished jobs keep their checkpoint and are resumed after the lease expires.

## Monitoring

| Signal               | How to check                                                          | Healthy                                    |
| -------------------- | --------------------------------------------------------------------- | ------------------------------------------ |
| Web liveness         | `curl -fsS http://127.0.0.1:3080/api/health` on the host              | HTTP 200, no data                          |
| Web readiness        | `curl -fsS http://127.0.0.1:3080/api/ready`                           | 200: database reachable, key ring loadable |
| Container health     | `docker compose -p tenantops ps`                                      | web, worker, postgres `healthy`            |
| Worker heartbeat     | Worker healthcheck (`dist/worker-health.mjs`) via `docker compose ps` | `healthy`                                  |
| Failed jobs          | Jobs page, state Failed or Outcome unknown                            | None unexplained                           |
| Collection freshness | Module pages, "Last successful sync"; Data coverage on the dashboard  | Within your schedule                       |
| Disk                 | `df -h /var/lib/docker`; `docker system df` (read-only)               | Room for dumps and logs                    |

Automations: review runs in state Uncertain or Refused on the Automations page; look up the n8n execution by correlation ID before running again. The worker log event `automation_schedule_slot_skipped` means a scheduled slot was missed (worker down) and skipped.

TenantOps has no built-in alerting in this release. Use the host's monitoring (for example an uptime check against `/api/health` through the tunnel) and review Jobs daily.

## Logs

JSON lines on stdout with level, event and correlation ID. Secrets, tokens and keys are redacted.

```bash
docker compose -p tenantops logs --since 1h tenantops-web
docker compose -p tenantops logs --since 1h tenantops-worker
docker compose -p tenantops logs --since 1h tenantops-web | grep '<correlation id>'
```

Every API error shown to a user includes a reference ("Something went wrong. Reference: ..."). The first characters match the correlation ID in the web log. Job detail pages show the job's correlation ID for worker logs. Logs rotate at 3 x 10 MB per container.

## Credential rotation

| Credential                           | Where                                                     | Rotate                                                                                                                                                                    |
| ------------------------------------ | --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Connector certificates (read, write) | `secrets/connector/*.pfx` and `.pem`, Entra app           | Upload the new public key in Entra, place new files, update the file names on the Connection page, run discovery, then remove the old key in Entra. 30 days before expiry |
| Entra SSO client secret              | `secrets/entra_sso_client_secret`                         | [connector-setup.md](connector-setup.md#4-entra-sso-optional), item 13                                                                                                    |
| Key ring                             | `secrets/keyring.json`                                    | `generate-key --file` adds a new active key, `rekey` re-encrypts, back up the new ring, keep the old key until verified                                                   |
| Database passwords                   | `secrets/postgres_password`, `app_db_password`, URL files | Change the role password with `ALTER ROLE` as the owner, update the matching files, recreate web, worker and migrate. Plan downtime                                       |
| AI provider keys                     | AI and MCP page                                           | Enter the new key (replaces the old one), "Test connection"                                                                                                               |
| MCP tokens                           | AI and MCP page                                           | Create a new token, update the client, revoke the old token                                                                                                               |
| n8n webhook secret                   | Automations page, n8n Header Auth credential              | Set a new value in n8n, enter it in the connection (write-only), run a test run, check the old value is rejected                                                          |

Never print secret values into shells that log history, tickets or chat. Back up the key ring after every change ([backup-restore.md](backup-restore.md)).

## Incident basics

General sequence: contain (disable the account, token, writes or certificate), preserve evidence (audit events, job events, logs with correlation IDs), fix, verify with a fresh collection, and record what happened.

- **Suspected credential leak (connector):** remove the certificate in Entra, disable writes in Connection, issue a new certificate.
- **Suspected account compromise:** disable the account (ends sessions), reset MFA by CLI, review audit events for the account.
- **Leaked MCP token:** revoke it in Integrations. It stops working immediately.
- **Resource on hold after an unresolved outcome:** open the job and run "Reconcile with Microsoft 365 (read-only)" (operation capability). The reconcile job never sends a change and releases a held resource only on completion evidence. "Acknowledge" (approval capability plus recent strong reauthentication, audited) only records that you saw the hold; it does not release, retry, revert or verify anything. If reconciliation cannot confirm the state, resolve it in the Microsoft 365 admin center so it becomes observable, then reconcile again.
- **Lost key ring:** encrypted values are unrecoverable. Re-enter AI keys and reset MFA for all users.
