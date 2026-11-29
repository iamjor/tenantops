# Users and guests

Audience: operators with `tenant.read`; identity owners with `identity.act`; license owners with `licenses.change`. Reviewed 21 November 2026 for version 0.1.0.

## Purpose

Review enabled, disabled, inactive and deleted accounts, and prepare identity or license changes through preview and approval.

## Setup and permissions

Read app permissions: `User.Read.All`, plus `AuditLog.Read.All` for last sign-in (`signInActivity` needs Microsoft Entra ID P1 or P2). Deleted users: `User.Read.All`. Details: [permission matrix](../permission-matrix.md).

## Where and what

Monitor > Users and guests. Tabs: Users, Guests, Deleted users. "Refresh" (`scans.run`) queues the overview module.

| Tab           | Columns                                                                                                                | Filter   |
| ------------- | ---------------------------------------------------------------------------------------------------------------------- | -------- |
| Users, Guests | Name, User principal name, Type, Sign-in, Activity, Last successful sign-in, Licenses, Assignment, Source of authority | Activity |
| Deleted users | Name, User principal name, Deleted, Estimated recovery ends, Days left                                                 | none     |

Activity values: Active, Inactive, No successful sign-in recorded, New account, Unknown (sign-in data unavailable), Disabled. Inactivity uses the last successful sign-in and the workspace threshold (default 90 days); unknown data stays unknown.

Select a name to open the detail panel (all columns, licenses, last seen). Escape closes it and returns focus to the row.

## Actions

Select rows with the checkboxes. The selection bar shows the actions you may start:

| Action                     | Capability                              | Live workspace                                   | Demo workspace            |
| -------------------------- | --------------------------------------- | ------------------------------------------------ | ------------------------- |
| Block sign-in              | `identity.act` and `previews.create`    | Unavailable (`privilege_coverage_unverified`)    | Synthetic preview and run |
| Allow sign-in              | same                                    | Unavailable                                      | Synthetic                 |
| Revoke sessions            | same                                    | Unavailable                                      | Synthetic                 |
| Remove direct license      | `licenses.change` and `previews.create` | Available after write app, consent and discovery | Synthetic                 |
| Mark as reviewed exception | `licenses.change` and `previews.create` | Records only, no tenant change                   | Records only              |

At most 20 users per identity preview. In live workspaces identity actions are refused with "Not available for live tenants in this release: TenantOps cannot yet prove that a target holds no privileged role (PIM for Groups eligibility is not checked)."

### Remove a direct license (example)

1. Tab Users, Activity filter "Inactive". Select `alex.example@contoso.example`.
2. "Remove direct license", choose the Subscription, "Continue". "Only direct assignments are changed. Group-based licenses are kept."
3. You land on Operation review. Check "Will be changed" and "Excluded" (for example "Assigned by group only"), then a person with `licenses.change` approves (see [operations](operations-and-approvals.md)).

Expected: job `graph.action` succeeds, the next refresh shows the license removed. Audit: `preview.create`, `preview.approve`, job events.

## Troubleshooting

| Symptom                                                              | Cause                                              |
| -------------------------------------------------------------------- | -------------------------------------------------- |
| Activity "Unknown"                                                   | No Entra P1/P2 or missing `AuditLog.Read.All`      |
| "Configure the protected-target list before using identity actions." | Add protected targets in Workspace settings (demo) |
| Excluded: "Holds a privileged role"                                  | TenantOps never changes privileged accounts        |
| Excluded: "Synced from on-premises"                                  | Change the account in on-premises Active Directory |

## Limitations

- Deleted users stay recoverable in Microsoft Entra for 30 days; the remaining time is an estimate from the deletion time.
- Restoring deleted users is not offered.
- Revoking sessions does not end existing access tokens immediately.
