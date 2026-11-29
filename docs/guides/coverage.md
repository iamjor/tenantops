# Module coverage index

Version 0.1.0, reviewed 21 November 2026. Every page and setting that ships in this release, where it lives in the app, who can use it and which guide covers it. Capability names are the ones shown in Workspace settings under "Members and capabilities".

Release state for every live tenant: read collection is implemented but not verified against a real tenant; live SharePoint purge and trim and live identity and group actions are unavailable by design; license changes and Intune sync requests need the write app and stay behind preview and approval. Demo workspaces run every operation against synthetic fixtures.

## Workspace modules

| Module               | Navigation                     | Needs                                                        | Guide                                                              |
| -------------------- | ------------------------------ | ------------------------------------------------------------ | ------------------------------------------------------------------ |
| Dashboard            | Monitor > Dashboard            | `tenant.read`                                                | [Dashboard and findings](dashboard-and-findings.md)                |
| Findings             | Monitor > Findings, bell icon  | `tenant.read` (`tenant.security.read` for some)              | [Dashboard and findings](dashboard-and-findings.md)                |
| Users and guests     | Monitor > Users and guests     | `tenant.read`                                                | [Users and guests](users-and-guests.md)                            |
| Licenses             | Monitor > Licenses             | `tenant.read`; register edits `entitlements.manage`          | [Licenses and entitlements](licenses-and-entitlements.md)          |
| SharePoint           | Monitor > SharePoint           | `tenant.read`; scans `scans.run`                             | [SharePoint](sharepoint.md)                                        |
| Devices              | Monitor > Devices              | `tenant.read`                                                | [Devices](devices.md)                                              |
| Identity security    | Monitor > Identity security    | `tenant.read` and `tenant.security.read`                     | [Identity security](identity-security.md)                          |
| Groups and Teams     | Monitor > Groups and Teams     | `tenant.read`                                                | [Groups and Teams](groups-and-teams.md)                            |
| Shared mailboxes     | Monitor > Shared mailboxes     | `tenant.read`                                                | [Shared mailboxes](shared-mailboxes.md)                            |
| Apps and credentials | Monitor > Apps and credentials | `tenant.read`                                                | [Apps and credentials](apps-and-credentials.md)                    |
| Defender alerts      | Monitor > Defender alerts      | `tenant.read` and `tenant.security.read`                     | [Defender alerts](defender-alerts.md)                              |
| Search               | Top bar search box             | `tenant.read`                                                | [Dashboard and findings](dashboard-and-findings.md#search)         |
| Jobs and job detail  | Operate > Jobs                 | `tenant.read`                                                | [Previews, approvals, jobs and holds](operations-and-approvals.md) |
| Operation review     | Opened from a preview          | `previews.create` to create, operation capability to approve | [Previews, approvals, jobs and holds](operations-and-approvals.md) |
| Tasks                | Operate > Tasks                | `tasks.manage`                                               | [Tasks](tasks.md)                                                  |
| Assistant            | Operate > Assistant, top bar   | `ai.use`                                                     | [Assistant](assistant.md)                                          |
| Assistant memory     | Assistant > Memory             | `ai.use` (own memory only)                                   | [Assistant](assistant.md#memory)                                   |
| Automations          | Workspace > Automations        | `automations.run`; connections and bindings: platform admin  | [Automations (n8n)](automations.md)                                |
| Connection           | Workspace > Connection         | view `tenant.read`; edit `connector.manage`                  | [Microsoft connection](microsoft-connection.md)                    |
| AI and MCP           | Workspace > AI and MCP         | `ai.settings` or `mcp.admin`                                 | [Assistant](assistant.md), [MCP clients](mcp.md)                   |
| Audit log            | Workspace > Audit log          | `audit.read`                                                 | [Audit log and CSV exports](audit-and-exports.md)                  |
| Workspace settings   | Workspace > Workspace settings | platform admin                                               | [Workspace settings](workspace-settings.md)                        |
| CSV export           | Export CSV in module tables    | `exports.run`                                                | [Audit log and CSV exports](audit-and-exports.md)                  |

## Platform pages

| Page                | Navigation                   | Needs                       | Guide                                                                                                   |
| ------------------- | ---------------------------- | --------------------------- | ------------------------------------------------------------------------------------------------------- |
| Sign-in, MFA, reset | `/login`, `/forgot-password` | none                        | [Your account and sessions](account-and-sessions.md)                                                    |
| Account             | Platform > Account           | any signed-in user          | [Your account and sessions](account-and-sessions.md)                                                    |
| Administration      | Platform > Administration    | platform admin              | [Workspaces, members and invitations](workspaces-and-access.md), [Branding](branding-and-appearance.md) |
| Documentation       | Platform > Documentation     | any signed-in user          | This knowledge center                                                                                   |
| Theme and language  | Top bar icons                | anyone, also before sign-in | [Branding, themes and languages](branding-and-appearance.md)                                            |

## Settings and operator procedures

| Topic                                                      | Guide                                                                          |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------ |
| First installation, bootstrap, first workspace             | [First installation and setup](getting-started.md)                             |
| Protected targets and review exceptions                    | [Workspace settings](workspace-settings.md)                                    |
| Thresholds, schedules, conversation retention              | [Workspace settings](workspace-settings.md)                                    |
| Entra SSO (user sign-in)                                   | [Microsoft app registration setup](../connector-setup.md#4-entra-sso-optional) |
| Background connector (read and write apps)                 | [Microsoft connection](microsoft-connection.md)                                |
| Organization logo, footer text                             | [Branding, themes and languages](branding-and-appearance.md)                   |
| Docker, installation, Cloudflare Tunnel, updates, rollback | [Deployment and updates](../deployment.md)                                     |
| Backup, key ring, restore drill                            | [Backup, key ring and restore](../backup-restore.md)                           |
| Monitoring, logs, incidents, credential rotation           | [Operations runbook](../operations.md)                                         |

## Not in this release

n8n MCP tools as an automation target, automatic reconciliation of uncertain automation runs, and semantic search over memory are not implemented. The [architecture](../architecture.md#automation-runs) shows the implemented automation path.
