# Dashboard and findings

Audience: everyone with `tenant.read`. Reviewed 21 November 2026 for version 0.1.0.

## Purpose

See the state of the connected tenant at a glance, triage conditions that need review, and turn them into tasks. Missing or failed data is shown as unavailable, never as healthy.

## Dashboard

Monitor > Dashboard.

| Tile                        | Content                                                      | Source                                  |
| --------------------------- | ------------------------------------------------------------ | --------------------------------------- |
| Service health              | Operational services and services with issues; active issues | `m365.service_health`, `service_issues` |
| Urgent findings             | Highest-severity open findings                               | Findings                                |
| License headroom            | "{available} of {enabled} seats available" per subscription  | `m365.subscribed_skus`                  |
| SharePoint storage pressure | Sites closest to quota                                       | `sharepoint.storage`                    |
| Device compliance           | "{compliant} of {total} compliant, {unknown} unknown"        | `intune.managed_devices`                |
| Expiring app credentials    | Credentials within the warning window                        | `apps.*`                                |
| Data coverage               | Capability state per source                                  | Capability discovery                    |
| Recent jobs                 | Latest collection and operation jobs                         | Jobs                                    |

Header actions: "Refresh all modules" (`scans.run`) queues a read-only refresh of every module ("Refresh queued. The worker collects data in the background."). Without a connection the dashboard shows "No Microsoft connection is configured for this workspace yet." with "Configure connection" (live) or "Load synthetic demo data" (demo).

## Findings

Monitor > Findings, or the bell icon in the top bar ("Findings inbox ({count} open)").

- Columns: Finding, Subject, Module, Severity, Status, First seen.
- Filters: Module, Severity, Status (open and acknowledged by default).
- Actions per finding: "Acknowledge", "Reopen", "Create task" (`tasks.manage`).
- "Findings are resolved only after a complete collection shows the condition is gone." Acknowledging does not resolve.
- Security-sensitive findings (for example "Risky user", "MFA not registered") need `tenant.security.read`.

| Finding kind                                                          | Module     | Threshold                                  |
| --------------------------------------------------------------------- | ---------- | ------------------------------------------ |
| Low license headroom                                                  | Licensing  | Workspace setting, default 2 seats         |
| Consumed seats exceed enabled seats                                   | Licensing  | Any                                        |
| Subscription units in warning or suspended state                      | Licensing  | Any                                        |
| Licensed user inactive                                                | Licensing  | Default 90 days without successful sign-in |
| License assignment error                                              | Licensing  | Any                                        |
| Deleted user recovery window ending                                   | Users      | Default 7 days left                        |
| Active service issue                                                  | Overview   | Any open issue                             |
| Site storage near quota                                               | SharePoint | Default 90 %                               |
| Device not compliant                                                  | Intune     | Compliance state                           |
| MFA not registered, No MFA enforcement policy found, Risky user       | Entra      | Collected state                            |
| Guest needs review                                                    | Users      | Inactive guest                             |
| Group without owner, Team inactive                                    | Groups     | Collected state                            |
| Shared mailbox near quota                                             | Exchange   | Default 90 %                               |
| App credential expiring or expired, SAML signing certificate expiring | Apps       | Default 30 days                            |
| Defender alert                                                        | Defender   | High and medium                            |

### Routine

1. Daily: open Findings, filter Severity "High" and "Critical".
2. For each finding read the subject, decide, then "Create task" with an owner or "Acknowledge" with a follow-up.
3. After fixing the cause in Microsoft 365, run Refresh on the module. The finding resolves after the next complete collection.

Example (demo): "Low license headroom" on a synthetic subscription. "Create task" opens a task linked to the finding; a second "Create task" for the same finding and visibility is refused ("An open task for this finding already exists with that visibility.").

Audit: `finding.status`, `task.create`.

## Search

The search box in the top bar ("Search users, sites, devices...", at least 2 characters) searches users, SharePoint sites, devices, groups, app registrations and shared mailboxes in the current workspace (up to 10 results per source).

## Troubleshooting

| Symptom                            | Cause                                                                    |
| ---------------------------------- | ------------------------------------------------------------------------ |
| A tile says unavailable            | Source not collected, failed or not licensed; see Data coverage          |
| A finding stays open after a fix   | The source has not completed a full collection since; Refresh the module |
| Fewer findings than colleagues see | Security-sensitive findings need `tenant.security.read`                  |

## Limitations

Findings are evaluated from collected data only. TenantOps does not receive Microsoft events in real time; freshness depends on refreshes and schedules.
