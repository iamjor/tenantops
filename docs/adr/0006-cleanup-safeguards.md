# ADR 0006: SharePoint cleanup safeguards

Status: accepted (v0.1.0), revised 19 November 2026 after the pre-commit review and again after the post-remediation review

## Decision

Cleanup always follows scan, then preview, then human approval with strong reauthentication, then execution, then verification. There is no scheduled, AI or MCP approval path.

- Previews are immutable. The SHA-256 of the canonical JSON of kind, connection, scope, policy, candidates, exclusions and data timestamp is stored. The approver must echo the hash they reviewed. The worker recomputes it and refuses execution on any difference.
- An approval binds to one preview, one approver, a short expiry and exactly one job. The worker consumes it atomically. Disabling, demoting or removing the approver's capability revokes unconsumed approvals, and authority is re-checked at every execution start and again before every purge batch and every Graph target.
- Conflict protection is per resource (ADR 0008): reservations are taken atomically at approval, intersecting target sets conflict, and any unresolved item keeps its resource held after the job ends. An acknowledgement records only; only read-only reconciliation with completion evidence releases a hold.
- **Retention eligibility gate (purge and trim).** Both operations require collected Purview evidence for the exact site that says `none_found`, reports complete coverage, verified case-hold visibility and verified coverage of retention labels already applied to items, and is at most 24 hours old (never older than the preview staleness window). Group policy entries resolve only by GUID or mail; display names never exclude. Adaptive scopes, incomplete distribution, unresolved or ambiguous locations, an unreadable hold listing, an unknown group connection or an incomplete group identity all yield `unknown`. A failed collection overwrites earlier evidence with `unknown`. The preview binds the evidence digest; approval and every destructive step re-check it. **Live purge and trim are unavailable in this release** because hold visibility and applied-label coverage cannot be proven by the read identity; demo fixtures declare `verified_synthetic` coverage, accepted only in demo workspaces.
- Recycle-bin purge uses explicit item identities only, in bounded batches of 100 with per-item mutation records. `Clear-PnPRecycleBinItem -Identity` deletes permanently from either stage, so every purge preview is marked permanent. Items from the Preservation Hold Library are excluded.
- Version trim uses the native PnP batch delete jobs. Microsoft also applies retention while the job runs, but that is not a substitute for the platform gate: TenantOps does not submit destructive work for a scope it cannot clear. The preview marks trim as an estimate, not an exact manifest.
- **One trim submission per job.** The submit boundary and intent (policy, prior observed jobs to exclude) are persisted before the submit script runs, and the script is never called again for that job. The script never adopts an existing job and refuses while the status is running or unrecognized. Only a typed pre-submit failure is a definite failure. Any other outcome moves to read-only reconciliation, which matches a Microsoft job only by evidence (returned job id, exact accepted request time, or request time plus equal policy evidence after a lost response). Time proximity alone never matches; insufficient evidence ends unknown with the site held.
- Cancellation never submits. During reconciliation it only reads status and requests a remote stop only for a confirmed matching job while authority is valid. A stop request is not proof that processing ended: the site stays held unless a correlated status reports a recognized terminal state. When authority is lost after submission, the job observes read-only (no stop, no submit) and reports what happened.
- Worker writes (checkpoints, steps, events, mutation records, transitions) are fenced on the lease owner and a per-claim generation, so a worker that lost its lease cannot record a misleading state.
- Status is tracked separately from submission. Progress is only what Microsoft reports. Verification re-reads data, and storage metric lag is stated. Cancellation stops further processing, and no rollback is ever advertised.

## Superseded

The first v0.1.0 decision let version trim rely on Microsoft-side retention enforcement without a platform eligibility gate, and labeled a first-stage purge as non-permanent. Both contradicted Prompt 01 or the PnP contract and were reversed.

The first remediation let an administrator acknowledgement release a scope hold, matched trim jobs by request time alone, accepted a successful hold listing as complete hold coverage, and could exclude a group from protection by display name. All four were reversed.

## References

- PnP `Clear-PnPRecycleBinItem` (permanent deletion by identity), consulted 19 November 2026
- Microsoft Learn: retention for SharePoint and OneDrive; create retention policies ("Microsoft 365 Group mailboxes & sites"); `Get-RetentionCompliancePolicy` and `Get-CaseHoldPolicy` (`-DistributionDetail` for accurate locations), consulted 19 November 2026
