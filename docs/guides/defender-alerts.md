# Defender alerts

Audience: security staff with `tenant.read` and `tenant.security.read`. Reviewed 21 November 2026 for version 0.1.0.

## Purpose

"High and medium alerts and active incidents. Coverage depends on the enabled Defender products; no alerts is different from no coverage."

## Setup

Read app: `SecurityAlert.Read.All` and `SecurityIncident.Read.All`. Requires Microsoft Defender XDR workloads. See the [permission matrix](../permission-matrix.md).

## Where and what

Monitor > Defender alerts (hidden without `tenant.security.read`). "Refresh" queues the Defender module.

| Tab       | Columns                                                              | Filter   |
| --------- | -------------------------------------------------------------------- | -------- |
| Alerts    | Title, Severity, Status, Source, Created, Open in Microsoft Defender | Severity |
| Incidents | Title, Severity, Status, Created                                     | none     |

## Routine

Daily: review new high alerts, open them in Microsoft Defender for investigation, and record follow-up as a task from the "Defender alert" finding.

## Limitations

Read-only. Alerts are resolved in Microsoft Defender; TenantOps shows the change after the next refresh. Low and informational alerts are not collected.
