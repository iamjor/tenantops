# PowerShell script contracts

Scripts live in `scripts/powershell` and are pinned to PowerShell 7.6.10, PnP.PowerShell 3.5.0 and ExchangeOnlineManagement 3.9.2 (installed by sha256 in the worker image). The worker runs them through `src/server/powershell/runner.ts`.

## Execution rules

- Only scripts listed in `SCRIPT_CATALOG` can run. Names come from code, never from user input.
- `spawn` with `shell: false` and a fixed argument vector (`pwsh -NoLogo -NoProfile -NonInteractive -File <script>`).
- Input is one JSON document on stdin (max 1 MB). Arguments never carry data, so nothing appears in the process list.
- Minimal environment, temporary HOME per run, no inherited secrets.
- Output: one JSON object per stdout line, `{"type":"progress",...}` while running, exactly one `{"type":"result",...}` at the end. stdout capped at 8 MB (`PS_MAX_OUTPUT_BYTES`), stderr at 16 KB and redacted before storage. Timeout `PS_TIMEOUT_SECONDS` (default 900). Cancel kills the process.
- No `Invoke-Expression`, no prompts, no secrets in output. `Set-StrictMode -Version 3.0`.

## Input envelope

```json
{
  "schemaVersion": 1,
  "correlationId": "<uuid>",
  "connection": {
    "tenantId": "<guid>",
    "clientId": "<guid>",
    "certPath": "/run/secrets/tenantops/read.pfx",
    "sharepointHost": "contoso.sharepoint.com"
  },
  "siteUrl": "https://contoso.sharepoint.com/sites/example"
}
```

Further fields depend on the script (see the parameter validation at the top of each script).

## Exit codes

| Code | Outcome    | Worker handling                                                         |
| ---- | ---------- | ----------------------------------------------------------------------- |
| 0    | ok         | Continue                                                                |
| 10   | partial    | Record partial result, step partially_succeeded                         |
| 20   | validation | Fail without retry                                                      |
| 30   | auth       | Fail, mark capability `missing_consent` or `insufficient_role_or_scope` |
| 40   | throttled  | Retry with backoff                                                      |
| 50   | remote     | Retry within budget                                                     |
| 60   | uncertain  | Mutation may have been applied: reconcile read-only, never replay       |
| 1    | unexpected | Fail before any change; after a change may have started: reconcile      |

A killed process (timeout, cancellation, output limit) reports `timeout`, `cancelled` or `output_limit` even if a result line was already written. For mutating scripts the worker treats every such outcome as "the change may have been applied".

## Mutation script phases

`Submit-TenantOpsVersionTrim.ps1` always returns `data.phase`:

| Phase         | Meaning                                                            | Worker handling                                   |
| ------------- | ------------------------------------------------------------------ | ------------------------------------------------- |
| `pre_submit`  | Validation, connection or the pre-check status read failed         | Definite failure, nothing submitted               |
| `submit_call` | The submit cmdlet failed (any error, including 4xx); outcome 60    | Read-only reconciliation, never resubmitted       |
| `accepted`    | The submit cmdlet returned; a failed follow-up status read is kept | Poll status; `statusError` explains a missing one |

The worker calls the submit script at most once per job, and the script never adopts an existing job: it refuses (`pre_submit` validation) while the current status is running (`other_trim_job_in_progress`) or not recognized (`trim_status_unrecognized`). Later passes use `Get-TenantOpsVersionTrimStatus.ps1` only, and the worker correlates statuses by evidence (see ADR 0006). `Invoke-TenantOpsRecycleBinPurge` re-reads every item after a failed clear: gone is `deleted`, present is `failed`, unreadable is `uncertain`.

`Get-TenantOpsRetentionEvidence.ps1` also takes `siteGroups` (per site URL: `{ status: connected | not_connected | unknown, groupId, mail, name, inInventory }`) and `knownGroups` (`[{ id, mail }]` from groups inventory, used to resolve policy entries by GUID or mail only). Each site result carries `state`, `policies`, `unknownReasons`, `coverage` (`complete`, `holdVisibility`, `itemLabels`, `groupConnection`, `groupIdentity`) and `provenance` (raw location identifiers). `holdVisibility` and `itemLabels` are always `unverified` from this script, so `complete` is never true for a live site in this release.

## Catalog

| Name                      | Script                                 | Access | Purpose                                                                     |
| ------------------------- | -------------------------------------- | ------ | --------------------------------------------------------------------------- |
| test-connection           | Test-TenantOpsConnection.ps1           | read   | Connect and report identity, no data                                        |
| sp-site-inventory         | Get-TenantOpsSiteInventory.ps1         | read   | Tenant sites with storage (admin site)                                      |
| sp-library-inventory      | Get-TenantOpsLibraryInventory.ps1      | read   | Libraries, versioning settings, item counts                                 |
| sp-recycle-inventory      | Get-TenantOpsRecycleBin.ps1            | read   | First and second stage items                                                |
| sp-recycle-purge          | Invoke-TenantOpsRecycleBinPurge.ps1    | write  | Purge explicit item IDs (`Clear-PnPRecycleBinItem -Identity <guid> -Force`) |
| sp-version-report-submit  | New-TenantOpsVersionReport.ps1         | read   | Start the file version expiration report job                                |
| sp-version-report-status  | Get-TenantOpsVersionReportStatus.ps1   | read   | Poll report job                                                             |
| sp-version-report-analyze | Get-TenantOpsVersionReportAnalysis.ps1 | read   | Download and aggregate the report CSV                                       |
| sp-version-trim-submit    | Submit-TenantOpsVersionTrim.ps1        | write  | Start a site or library batch delete job                                    |
| sp-version-trim-status    | Get-TenantOpsVersionTrimStatus.ps1     | read   | Poll trim job                                                               |
| sp-version-trim-stop      | Stop-TenantOpsVersionTrim.ps1          | write  | Stop a running trim job                                                     |
| sp-retention-evidence     | Get-TenantOpsRetentionEvidence.ps1     | read   | Retention and hold policies for a site (IPPS)                               |
| exo-shared-mailboxes      | Get-TenantOpsSharedMailboxes.ps1       | read   | Shared mailboxes, size, permissions                                         |

## Adding a script

1. Add the script and parameter validation using `TenantOps.Common.psm1`.
2. Add Pester tests with mocked cmdlets in `scripts/powershell/tests`.
3. Add the catalog entry in `runner.ts`, the demo behavior in `src/server/demo/demo-powershell.ts`, and the permission row in `catalog.ts`. Regenerate the permission matrix.
4. Run `npm run test:ps`.

Mocked Pester tests prove contract handling only. Cmdlet behavior against a real tenant is unverified until tested live.
