# SharePoint

Audience: operators (scans), cleanup approvers (`cleanup.approve`). Reviewed 22 November 2026 for version 0.1.0.

## Purpose

Find storage pressure, inspect libraries and recycle bins, analyse version storage and, in demo workspaces, run cleanup with preview, approval and verification. In live workspaces cleanup is unavailable in this release.

## Setup

The Sites list comes from Microsoft Graph (`Sites.Read.All`) and needs no SharePoint PowerShell. Optional storage detail comes either from the usage report (`Reports.Read.All`) or from tenant-wide `Get-PnPTenantSite` on the admin site, which needs app-only SharePoint `Sites.FullControl.All`; without that permission the list still works and the admin detail shows as unavailable. Selected-site operations can use `Sites.Selected` with a per-site full-control grant. Retention evidence uses Security & Compliance PowerShell with `Exchange.ManageAsApp` and a Purview role that can read retention and hold policies. The version report needs a report library URL on the Connection page and write access to it. See the [permission matrix](../permission-matrix.md#sharepoint-scope-notes).

## Where and what

Monitor > SharePoint. "Refresh" queues the SharePoint module.

| Tab          | Columns                                                                                    | Actions                                                                  |
| ------------ | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| Sites        | Title, URL, Template, Used, Quota, Used %, Storage source, Last modified                   | Scan selected sites, Create version storage report, Preview version trim |
| Recycle bin  | Name, Stage, Size, Deleted, Deleted by, Location (filter: Stage)                           | Preview purge of selected items (one site at a time)                     |
| Libraries    | Title, Site, Items, Versioning, Major version limit                                        | none                                                                     |
| Usage report | Site ID, URL (filter: concealed), Template, Used, Quota, Items, Last activity, Report date | none                                                                     |

## Site list and storage detail

- The Sites tab lists sites from Graph `/sites/getAllSites` (OneDrive excluded). Its status line shows the Graph source; below it "Site usage report" and "Site storage" show their own last success, failure and capability state. A failed or unconfigured admin storage source stays visible as failed or unavailable; it is not hidden by a successful Graph list.
- Template, Used, Quota and Used % come from one source per row, named in "Storage source" with its date: "SharePoint admin" (the `Get-PnPTenantSite` collection, joined by site URL) or "Usage report" (Microsoft's report refresh date, joined by the site collection GUID that Microsoft documents as the report "Site Id"). Admin detail is preferred when both exist. Values are never added or mixed across sources. "Unavailable" means no reliable value, not zero.
- A site in the list is only a scope for read scans and previews. It does not prove library, recycle bin or retention access, and every cleanup guard (connection host, collected library and recycle bin inventory, retention evidence, preview, approval with strong reauthentication) still applies.

## File versions and the experimental recycle bin read

A normal SharePoint refresh never reads files, versions or recycle bins through Graph. These are separate, operator-selected scans:

1. Sites tab: select 1 to 5 sites, then "Scan file versions" or "Experimental recycle-bin read".
2. The dialog shows the selected sites, an estimate (storage with its source and the usage report file count with its date, or unknown) and the limits. The experimental read stays disabled until you confirm the beta limitation for this scan.
3. The job opens. One logical scan can need several runs of the same job: each run lasts at most 4 minutes and the job continues later (after a Retry-After at least as late as Microsoft asked), with more runs for larger budgets. The saved position includes the delta page and the item within it, so an interruption resumes without skipping or repeating files. Reaching the file budget ends the scan partial with "target_limit"; to read more, start a new scan with a larger budget (it starts from the beginning).

| Limit (per scan)                   | Value                                                               |
| ---------------------------------- | ------------------------------------------------------------------- |
| Sites                              | 5, current Graph inventory of this connection                       |
| Document libraries per site        | 10 (more is reported as truncated)                                  |
| Files in total                     | Chosen before start: 1,000 (default) to 50,000; the end is reported |
| Version pages per file             | 5 (more is reported as truncated)                                   |
| Version entries stored per file    | 100 (counts and sums use all read)                                  |
| Recycle bin pages / items per site | 20 / 5,000                                                          |
| Run budget, executions             | 4 minutes per run; 3 + 2 per 1,000 budgeted files runs (at most 60) |

File versions (`GET /sites/{id}/drives`, `GET /drives/{id}/root/delta`, `GET /drives/{id}/items/{id}/versions`, Graph v1.0, `Sites.Read.All`):

- The "File versions" tab lists file name, site, library and folder, version count, current version, current size, the sum of returned version sizes and earlier versions, as returned. Delta covers nested folders; folders and deleted tombstones are not files. No content is downloaded and nothing is restored or deleted.
- The current version is the file's `publication.versionId` ("the version visible to the current caller"). Without it the current version is "Unknown"; ordering and labels are never used. "Earlier versions" excludes that version and is unknown when the current version is unknown, the version list is truncated or a size is missing, so current bytes are never counted twice.
- Version sizes are not billable storage, not reclaimable space and not comparable with site storage or recycle bin sizes. Nothing here is added into a tenant total.

Experimental recycle bin (`GET /beta/sites/{id}/recycleBin/items`, Graph beta, `Sites.Read.All`):

- Off unless chosen for a scan. A 200 response without a collection is reported as malformed (unsupported), never as an empty recycle bin. Beta APIs can change and are not supported for production use; the endpoint can be unavailable in a tenant.
- The documented item has no recycle bin stage, so "Stage" shows "Not reported" and an empty result never proves that the first and second stage are empty. "View details" separates sites that returned items, returned none, were inaccessible (401/403) or unsupported (400/404), or failed.
- No fallback to the PowerShell recycle bin source and no broader permission after a refusal. Not the SharePoint Embedded container API. The PowerShell "Recycle bin" tab and its cleanup guards are unchanged; neither scan is evidence for cleanup.

## Libraries through Graph and optional admin storage

- "Read libraries (Graph)" on the Sites tab (up to 50 selected sites) lists document libraries with `GET /sites/{id}/drives` under the read app's `Sites.Read.All`, including the drive quota exactly as reported. Graph documents quota per drive but not what it covers for SharePoint libraries, so the values are shown in the "Libraries (Graph)" tab with that label and are never used as site storage or added up. Versioning settings are not available through Graph v1.0; the "Libraries" tab (PowerShell, per-site grants) shows them where configured.
- Tenant-wide admin storage (`Get-PnPTenantSite`) is an optional provider with its own app registration and certificate (Connection page, "Optional: tenant admin storage"). It needs SharePoint `Sites.FullControl.All` on that app. Without it, module refreshes and schedules leave admin storage out; an explicit request for it reports "Optional provider not configured" without contacting Microsoft. It is never a fallback for the read app and never a write credential.

## Usage report and report privacy

- Rows are keyed by "Site Id": a GUID (joined to Graph sites) or, when the report supplies a non-GUID value, an opaque report key that is never joined, decoded or mapped to a URL. Header names are matched without BOM, case or spacing differences. The Sites list reads "No complete collection yet" when only an incomplete attempt exists; its records are shown. "Create version storage report" asks for confirmation: Microsoft writes a CSV into the report library, so it needs the write app. When the organization's report privacy setting conceals site URLs, the URL column shows "Concealed by report privacy" and the CSV export has an empty `siteUrl` with `urlConcealed` true. TenantOps never decodes concealed values and does not change the privacy setting or the Power BI option.
- Rows without a usable Site Id are not added to inventory; they are listed in the usage report rows without ID tab. Identical rows for one Site Id are kept once; conflicting rows for one Site Id are all excluded. In both cases the step ends "Partial" with the counts in "View details" (rows read, stored, without usable ID, identical duplicates, conflicting), and the snapshot does not mark earlier records missing. Report rows are never cleanup targets.
- Records written by earlier releases under a concealed placeholder URL are marked missing by the next complete usage refresh (normal reconciliation; nothing is deleted).

## Report rows without an identifier

When the usage report (or the Teams report) supplies rows without a usable or unique identifier, those rows are kept with their metrics in the "Usage report rows without ID" tab for the latest report only. The row number belongs to that report and is not an entity id; the rows are never linked to Graph sites, never used for storage on the Sites tab and never take part in findings. Seeing them does not make the report complete: the step stays "Partial" and earlier complete usage records stay as they were. "View details" names the rule that rejected the identifiers (nil GUID, zeros only or placeholder text), their shape and length, and whether all rejected rows share one value; the values themselves are never shown or stored as identifiers.

## Read-only scans

1. Sites tab: select up to 50 sites, "Scan selected sites". This collects libraries, recycle bin items and retention evidence for those sites ("Scan queued for {count} sites.").
2. Select exactly one site, "Create version storage report". Microsoft writes the report CSV into the configured report library; "Generation can take days."
3. Follow progress under Jobs. Audit: `inventory.refresh_requested`.

Retention evidence per site is one of "No retention or hold found", "Retention or hold present", "Retention unknown". Evidence is valid for 24 hours.

## Cleanup (demo workspaces; unavailable live)

Live workspaces refuse purge and trim at every step with "Not available for live tenants in this release: TenantOps cannot prove that it sees every eDiscovery hold or that no item carries an applied retention label." The capability matrix shows them as unsupported. Demo workspaces run them against synthetic data that states its coverage explicitly; passing there is not evidence of live readiness.

### Purge recycle bin items (demo)

1. Recycle bin tab, select items from one site (for example the synthetic Finance site).
2. "Preview purge of selected items". Operation review shows the exact item list ("Exact item list. Only these items are changed.") and "Permanent. Deleted data cannot be restored by TenantOps or from the recycle bin."
3. A person with `cleanup.approve` reviews, ticks "I reviewed the scope and understand the impact.", confirms identity and presses "Approve and run".
4. The job runs only while fresh, complete retention evidence shows no retention policy or hold; the evidence is checked again at approval and before execution.

Expected: job succeeds with verified results; items no longer appear after refresh. Audit: `preview.create`, `preview.approve`, `sharepoint.recycle_purge.executed`.

### Version trim (demo)

1. Sites tab, select one site, "Preview version trim".
2. Choose a Trim policy: "Automatic (Microsoft algorithm)", "Delete versions older than" (Days, at least 30) or "Keep at most this many major versions" (major and minor limits).
3. If a version report analysis exists, the preview shows an estimate ("Estimate. Microsoft evaluates the data again when the job runs; the final result can differ."). Otherwise "No version report analysis yet for this policy."
4. Approve as above. The job submits the Microsoft batch delete job once and then reconciles read-only.

Audit: `sharepoint.version_trim.submitted`.

## Holds and reconciliation

If the outcome of a submitted trim cannot be confirmed, the job ends as "Outcome unknown" and the affected site is held: new operations on it are refused ("An earlier operation on this scope ended with an unknown outcome."). Open the job: "Acknowledge (does not release)" records that you saw it; "Reconcile with Microsoft 365 (read-only)" checks the remote state and releases the hold only on completion evidence. See [Previews, approvals, jobs and holds](operations-and-approvals.md).

## Troubleshooting

| Symptom                                            | Cause                                                                                        |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Excluded "Preservation Hold Library"               | Retention-controlled library, never cleaned                                                  |
| "Collect retention evidence for this site first."  | Run "Scan selected sites" for the site                                                       |
| "The retention evidence for this site is too old." | Evidence older than 24 hours; scan again                                                     |
| "Retention eligibility ... is unknown"             | Adaptive scope or unresolved Microsoft 365 group; cleanup stays blocked                      |
| Storage tab empty but sites exist                  | `Sites.FullControl.All` not granted; leave the source unconfigured if that is not acceptable |

## Limitations and recovery

- Purged items cannot be restored. Trimmed versions cannot be restored.
- Retention policies and eDiscovery holds take precedence over any trim.
- The version report can take days and is written by Microsoft, not by TenantOps.
