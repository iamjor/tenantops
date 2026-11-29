# Backup and restore

Status: **database dumps and dump-index checks confirmed by the owner; full restore drill not confirmed** (25 November 2026). The protected backup sequence is in [Update an existing installation](deployment.md#2-create-and-check-a-protected-backup). Listing a dump with `pg_restore -l` is not a restore test. Run the disposable drill below before relying on full recovery.

## What to back up

| Item                   | Location                  | Method                                |
| ---------------------- | ------------------------- | ------------------------------------- |
| Database               | volume `tenantops-pgdata` | `pg_dump` custom format               |
| Key ring               | `secrets/keyring.json`    | Copy to a separate protected location |
| Other secrets          | `secrets/`                | Copy with the key ring                |
| Connector certificates | `secrets/connector/`      | Organization vault (can be reissued)  |
| Configuration          | `.env`                    | Copy                                  |

A database backup without the matching key ring loses AI keys and TOTP seeds. Users would then need MFA reset by CLI. TenantOps fails closed on this: with a missing key file, a wrong key or a missing key id, decryption throws (AES-GCM authentication), so MFA sign-in and AI provider use fail with an error; nothing is reset or replaced silently, and the stored ciphertext stays intact until the matching key ring is restored (verified by `tests/unit/security-utils.test.ts`, not yet in a restored container).

## Backup

Set `tenantops_project` to the installation's Compose project and check it as in [step 0 of the update procedure](deployment.md#0-select-the-installations-compose-project).

```bash
docker compose -p "${tenantops_project:?}" exec -T tenantops-postgres pg_dump -U tenantops_owner -d tenantops -Fc > backup/tenantops-$(date -u +%Y%m%dT%H%M%SZ).dump
```

Store backups encrypted. They contain tenant inventory (organization data), audit events and hashed credentials.

## Restore drill (disposable)

```bash
docker compose -p tenantops-restore-test up -d tenantops-postgres
docker compose -p tenantops-restore-test exec -T tenantops-postgres pg_restore -U tenantops_owner -d tenantops --clean --if-exists < backup/<file>.dump
docker compose -p tenantops-restore-test --profile tools run --rm tenantops-migrate
```

Restore into the separate `tenantops-restore-test` project (its own fresh volume), never over the source. Then start web against the restored database with the same key ring. Check: migrations table matches the backed-up release (through 0005 for the report-row release), row counts of `users`, `tasks`, `audit_events`, `jobs`, `scope_reservations`, `branding_assets`, `ai_memories` and `automation_runs` match the source, a saved assistant memory opens for its owner and an automation connection still shows its stored secret hint (both need the same key ring), a saved organization logo is served by `/api/branding/logo` with the same bytes (branding images are not encrypted and do not need the key ring), sign-in with TOTP works, a task opens with its content, an AI provider shows "Stored", the jobs list loads, held scope reservations are still held, and audit events are present. Then start web once with a different synthetic key ring and confirm TOTP sign-in fails with an error rather than offering enrollment. Remove only the test project later with `docker compose -p tenantops-restore-test down -v`.

## Jobs after restore

Jobs that were `running` at backup time stay leased until the lease expires, then are reclaimed. Mutating jobs that were in `submitted_external` or `verifying` resume by polling Microsoft from their checkpoint rather than resubmitting. Review any `unknown_external_outcome` jobs by hand.
