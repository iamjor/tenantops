# Previews, approvals, jobs and holds

Audience: operators who prepare changes and the people who approve them. Reviewed 21 November 2026 for version 0.1.0.

## Purpose

Every tenant change in TenantOps follows the same path: preview, human approval with strong reauthentication, a background job with verification, and a full audit trail. This guide explains each step and what to do when something does not finish cleanly. The [architecture](../architecture.md#preview-approval-and-refusal) shows the flow as a diagram.

## Who can do what

| Step                            | Needs                                                                                      |
| ------------------------------- | ------------------------------------------------------------------------------------------ |
| Create a preview                | `previews.create` plus the module action (UI)                                              |
| Approve or reject               | The operation's capability (below), MFA for local accounts, recent strong reauthentication |
| Request cancellation            | The requester or a platform admin                                                          |
| Acknowledge or reconcile a hold | The operation's capability with strong reauthentication                                    |

| Operation (preview kind)                              | Approval capability | Live availability                             |
| ----------------------------------------------------- | ------------------- | --------------------------------------------- |
| SharePoint recycle bin purge                          | `cleanup.approve`   | Unavailable (`retention_coverage_unverified`) |
| SharePoint version trim                               | `cleanup.approve`   | Unavailable (`retention_coverage_unverified`) |
| License change                                        | `licenses.change`   | Available after write app, consent, discovery |
| Block sign-in, Allow sign-in, Revoke sign-in sessions | `identity.act`      | Unavailable (`privilege_coverage_unverified`) |
| Add or remove group members or owners                 | `groups.manage`     | Unavailable (`privilege_coverage_unverified`) |
| Request device sync                                   | `devices.sync`      | Available after write app, consent, discovery |

The assistant and MCP clients can prepare previews but can never approve or run them. TenantOps does not force the approver to be a different person from the requester; set that rule in your operating procedure and check it in the audit log.

## Operation review page

Opened automatically after creating a preview. It shows:

- Operation, Scope, Policy (trim), "Data as of", "Preview expires" and the "Preview fingerprint" (hash).
- "Will be changed" (exact list or an estimate, marked as such) and "Excluded" with a reason per item, for example "Protected target", "Holds a privileged role", "Retention or hold present", "Preservation Hold Library".
- Impact notes: "Permanent. Deleted data cannot be restored..." or "Reversible by a later change, but users are affected immediately.", plus operation notes (license, Teams owner delay, session revocation delay, sync).

### Approve

1. Read both lists and the notes. Tick "I reviewed the scope and understand the impact."
2. Confirm your identity if asked (password and authenticator code, or Microsoft step-up).
3. Press "Approve and run". "Approved. The worker runs the job." Use "View job" to follow it.

Approval is bound to the fingerprint. It fails if the preview changed ("The preview changed after you reviewed it."), expired (24 hours), or its data is older than 24 hours ("The data behind this preview is too old."). Create a new preview in those cases.

### Reject

Press "Reject". Nothing runs. Status becomes "Rejected". Audit `preview.reject`.

## Jobs

Operate > Jobs lists Type, State, Requested, Finished and Via (user, assistant, MCP or schedule). Open a job for Steps, Events (live updates while running), Result, Attempts and the Correlation ID.

| State                                  | Meaning                                                      |
| -------------------------------------- | ------------------------------------------------------------ |
| Queued, Running                        | Waiting for or being processed by the worker                 |
| Awaiting approval                      | A preview waits for a decision                               |
| Submitted to Microsoft                 | Microsoft accepted a long-running job; TenantOps polls it    |
| Verifying                              | Fresh reads confirm the result                               |
| Succeeded, Partially succeeded, Failed | Final, with per-step results                                 |
| Cancel requested, Cancelled            | See below                                                    |
| Outcome unknown                        | TenantOps could not confirm what happened; the scope is held |

"In progress. Microsoft has not reported measurable progress." means exactly that; TenantOps never invents a percentage.

Step states add two labels from stored evidence: "Partial" (the source was collected incompletely; earlier data is kept) and "Continuing later" (a read refresh paused, for example after Microsoft throttling, and resumes at the shown time in the same job). A failed step stays "Failed" even if it collected some items. "View details" on a step shows a short summary, then item count, coverage and caps, failure category, HTTP status and code, permission check, throttling and continuation time, and a copyable diagnostic block with the correlation ID. Details are a fixed allowlist: no tokens, secrets, certificate data, report URLs or raw provider messages.

A refresh result lists `completed`, `failed` and `partial` sources; every incomplete source appears in `failed` or `partial` with its reason. The job is "Partially succeeded" whenever any requested source is incomplete and at least one source returned data.

### Cancel

"Request cancellation" stops further processing. A queued or awaiting job is cancelled immediately and its reservation released. A running job stops at the next safe point. "Changes already made in Microsoft 365 are not reverted." Audit: `job.cancel_requested`, `job.cancel`.

## Scope holds and reconciliation

Only one active operation per resource (site, user, group, device) can exist ("Another operation is already active for this scope."). When a job ends with an unknown outcome, its resources stay reserved as a hold:

1. The job shows "Scope on hold: outcome unresolved". New operations on those resources are refused.
2. "Acknowledge (does not release)" records that a person reviewed it. The hold remains.
3. "Reconcile with Microsoft 365 (read-only)" queues `hold.reconcile`. It releases the hold only when Microsoft's state shows completion; otherwise the hold stays.

Audit: `job.scope_hold_acknowledged`, `job.scope_hold_reconcile_requested`.

## Troubleshooting

| Message                                                                    | Meaning and next step                                                 |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| "Write operations are not enabled for this connection."                    | Turn on writes on the Connection page (live)                          |
| "The write permission for this action is not available on the connection." | Grant the write permission, consent, run discovery                    |
| "Nothing in this selection is eligible."                                   | Every item was excluded; read the reasons                             |
| "This preview was already approved, rejected or expired."                  | Create a new preview                                                  |
| "The Microsoft status could not be linked to the job TenantOps submitted." | TenantOps never adopts another job by time alone; reconcile read-only |

## Recovery and rollback

Approved changes are not rolled back automatically. License, sign-in and group changes can be reversed by a new, separately approved operation; purges and trims cannot be reversed.
