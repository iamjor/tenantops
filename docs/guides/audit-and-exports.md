# Audit log and CSV exports

Audience: auditors and admins (`audit.read`), anyone exporting data (`exports.run`). Reviewed 21 November 2026 for version 0.1.0.

## Audit log

Workspace > Audit log. Columns: Time, Actor, Action, Target, Result. "Load older events" pages back in time.

- The audit table is append-only for the application: the runtime database role cannot update or delete audit events.
- Details never contain secrets, tokens or image bytes; values are redacted before storage.
- Each workspace log shows that workspace's events. Account events (sign-in, MFA, password) and installation events have no workspace and are not shown on this page in this release; an operator can read them in the `audit_events` table.

Useful actions to look for:

| Area                | Actions                                                                                                                           |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Changes             | `preview.create`, `preview.approve`, `preview.reject`, `job.cancel_requested`, `job.halted`, `job.authority_revoked`              |
| Holds               | `job.scope_hold_acknowledged`, `job.scope_hold_reconcile_requested`                                                               |
| Collection          | `inventory.refresh_requested`, `demo.load`                                                                                        |
| Workspace           | `workspace.create`, `workspace.settings`, `membership.set`, `membership.remove`, `protected_target.add`, `review_exception.add`   |
| Connection, AI, MCP | `connection.update`, `ai.provider.save`, `ai.data_policy`, `assistant.turn`, `mcp.client.create`, `mcp.client.revoke`, `mcp.tool` |
| Data                | `export.csv`, `entitlement.*`, `task.*`, `finding.status`                                                                         |

Routine: weekly, filter mentally for `preview.approve` and compare approver and requester with your procedure; monthly, review `mcp.tool` and `assistant.turn` volume.

## CSV export

Module tables show "Export CSV" when you have `exports.run`. The export uses the current search, filters and sort, without paging. Each export is audited (`export.csv`).

Cells that start with `=`, `+`, `-`, `@`, a tab or a carriage return are prefixed with a single quote so spreadsheets do not run them as formulas.

Exported files contain tenant data. Store them like any other confidential report and do not commit them to repositories.

## Limitations

Audit retention is unlimited in this release (no automatic deletion). There is no audit export button; use database tools for long-term archiving.
