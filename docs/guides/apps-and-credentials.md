# Apps and credentials

Audience: operators with `tenant.read`. Reviewed 21 November 2026 for version 0.1.0.

## Purpose

"App registrations and enterprise apps with credential expiry. Only metadata is shown; secret values and keys are never collected."

## Setup

Read app: `Application.Read.All`. See the [permission matrix](../permission-matrix.md).

## Where and what

Monitor > Apps and credentials. "Refresh" queues the apps module.

| Tab               | Columns                                            |
| ----------------- | -------------------------------------------------- |
| App registrations | Name, Audience, Next expiry, Credentials, Owners   |
| Enterprise apps   | Name, Type, Sign-in, Next expiry, SAML certificate |

## Routine

Weekly, sort by Next expiry. Findings "App credential expiring", "App credentials expired" and "SAML signing certificate expiring" use the workspace credential warning (default 30 days). Create a task for the app owner listed under Owners.

The TenantOps read and write apps appear here too: renew their certificates before expiry and update the files referenced on the Connection page.

## Limitations

Read-only. TenantOps never creates, rotates or reads secrets of other applications.
