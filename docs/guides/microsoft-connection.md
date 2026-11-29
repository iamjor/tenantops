# Microsoft connection and capability discovery

Audience: platform administrators and operators. Reviewed 21 November 2026 for version 0.1.0.

## Purpose

Connect a live workspace to one Microsoft 365 tenant for background data collection and, optionally, approved write operations. This is separate from Entra SSO, which only lets people sign in to TenantOps.

| Setting                | Used for                                        | Configured in                                                                            |
| ---------------------- | ----------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Entra SSO              | People sign in with Microsoft                   | `.env` plus `compose.sso.yaml` ([checklist](../connector-setup.md#4-entra-sso-optional)) |
| Read app (connection)  | Worker collects inventory, app-only certificate | Workspace > Connection                                                                   |
| Write app (connection) | Approved operations only, separate certificate  | Workspace > Connection                                                                   |

Never reuse the SSO app as the read or write app. The web process never calls Microsoft 365 APIs; only the worker does.

## Who

View the page with `tenant.read`. Edit settings and run discovery with `connector.manage` (privileged: MFA and strong reauthentication). Demo workspaces show "This is a demo workspace with a synthetic connection." and cannot be edited.

## Before you start

1. Create the app registrations, certificates and permissions in Microsoft Entra: [Microsoft app registration setup](../connector-setup.md). Least permissions per source are in the [permission matrix](../permission-matrix.md).
2. Put the certificate files on the host under `./secrets/connector/` (mounted read-only into the worker at `/run/secrets/tenantops`). For each certificate provide a `.pfx` and a `.pem` with the same name; the `.pem` is used for Microsoft Graph.
3. Admin consent must be granted by a Microsoft 365 administrator outside TenantOps.

## Fields

Workspace > Connection, in four steps:

| Step                  | Field                                         | Example (synthetic)                                          |
| --------------------- | --------------------------------------------- | ------------------------------------------------------------ |
| Tenant                | Display name                                  | Contoso                                                      |
|                       | Directory (tenant) ID                         | `00000000-0000-4000-8000-000000000001`                       |
|                       | SharePoint host                               | `contoso.sharepoint.com`                                     |
|                       | Exchange organization                         | `contoso.onmicrosoft.com`                                    |
| Read collection       | Read app (client) ID                          | `00000000-0000-4000-8000-000000000002`                       |
|                       | Read certificate file                         | `tenantops-read.pfx` (path relative to the secret directory) |
| Write operations      | Write app (client) ID, Write certificate file | separate app, for example `tenantops-write.pfx`              |
|                       | Version report library URL                    | `https://contoso.sharepoint.com/sites/it/Reports`            |
|                       | Enable write operations                       | Off until preview and approval are understood                |
| Discover capabilities | "Run capability discovery"                    | queues `capability.probe`                                    |

Validation errors explain themselves, for example "Certificate files must be inside the mounted secret directory." or "Use a .pfx or .pem certificate file." Turning on writes needs a write app and certificate ("A write app registration and certificate are required to enable writes."). "Writes still need a preview, approval and per-action permission."

## Capability discovery

1. Save the settings, then press "Run capability discovery". "Discovery queued."
2. Follow the job under Jobs. The "Capability matrix" lists every source and write action with State, Permissions, Requirement and Checked time.

| State                      | Meaning and next step                                                                                           |
| -------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Available                  | The probe read succeeded                                                                                        |
| Not configured             | Complete the connection settings for this source                                                                |
| Missing admin consent      | Grant the listed permission and admin consent in Microsoft Entra                                                |
| Insufficient role or scope | The app lacks a role or site/Exchange scope                                                                     |
| Not licensed               | Microsoft reported a missing license; coverage stays unavailable                                                |
| Unsupported                | Not supported for this tenant or cloud, or unavailable by design (live purge, trim, identity and group actions) |
| Temporarily unavailable    | Microsoft did not answer successfully; retry later                                                              |
| Stale check                | The last successful check is older than seven days; run discovery again                                         |
| Unknown                    | No definitive result; check permissions, licenses and roles                                                     |

Module pages show the same state next to "Last successful sync". Missing data is shown as unavailable, never as healthy.

## Failed, partial and stale collection

- "Last attempt failed": the last refresh of that source failed. Previous data stays visible with its date; findings from failed sources stay open.
- "Last attempt incomplete": some items or sites failed. Unseen items are not marked missing.
- "Never collected": no successful collection yet.
- Fix permissions, run discovery, then Refresh on the module page. Check the job's events for the Microsoft error code.

## Evidence

Audit: `connection.update`, `inventory.refresh_requested`. Jobs: `capability.probe`, `inventory.refresh` with per-step results.

## Troubleshooting

| Symptom                              | Likely cause                                                                                  |
| ------------------------------------ | --------------------------------------------------------------------------------------------- |
| Everything "Missing admin consent"   | Consent not granted, or wrong tenant ID                                                       |
| Graph works, PowerShell sources fail | `.pem` present but `.pfx` missing or vice versa; Exchange or SharePoint role missing          |
| Retention evidence unknown           | Purview role or `Exchange.ManageAsApp` missing ([permission matrix](../permission-matrix.md)) |
| Sign-in data "Unknown"               | `signInActivity` needs Entra ID P1 or P2 and `AuditLog.Read.All`                              |

## Limitations

- One connection per workspace. No national clouds.
- Nothing here has been verified against a real tenant in this release.
- Certificate expiry is not read automatically; track it in operations (see the [runbook](../operations.md)).

## Rollback

Turn off "Enable write operations" to stop new write previews immediately. Clearing the read app ID stops collection; existing inventory stays until it is replaced.
