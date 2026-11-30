# TenantOps documentation

| Field                  | Value                                                                                                                                                         |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Project                | TenantOps                                                                                                                                                     |
| Purpose                | Self-hosted Microsoft 365 tenant monitoring and controlled administration                                                                                     |
| Version                | 0.1.0                                                                                                                                                         |
| Created                | 18 November 2026                                                                                                                                              |
| Last reviewed          | 26 November 2026                                                                                                                                              |
| Owner                  | Repository owner                                                                                                                                              |
| Classification         | Authenticated application                                                                                                                                     |
| Documentation maturity | Operator guides for every module (21 November 2026). Not production-ready; see the evidence checklist in [publication-readiness.md](publication-readiness.md) |
| Deployment             | Single-host Docker Compose; owner-operated test installation; not production. See [installation.md](installation.md)                                          |

## How this documentation is organized

TenantOps self-hosts a Microsoft 365 tenant administration tool: it collects tenant inventory with app-only certificates, turns conditions into findings and tasks, and runs a small set of changes only through preview, human approval and a verified background job. The same Markdown files are shown in the app under Documentation and kept in the repository under `docs/`.

- **Start here:** the [module coverage index](guides/coverage.md) lists every page and setting with its guide. New installations follow [First installation and setup](guides/getting-started.md); everyone can read [Your account and sessions](guides/account-and-sessions.md).
- **Administration:** [workspaces and access](guides/workspaces-and-access.md), [workspace settings](guides/workspace-settings.md), [Microsoft connection](guides/microsoft-connection.md), [app registration setup and Entra SSO](connector-setup.md), [branding](guides/branding-and-appearance.md).
- **Tenant modules:** [dashboard and findings](guides/dashboard-and-findings.md), [users](guides/users-and-guests.md), [licenses](guides/licenses-and-entitlements.md), [SharePoint](guides/sharepoint.md), [devices](guides/devices.md), [identity security](guides/identity-security.md), [groups and Teams](guides/groups-and-teams.md), [shared mailboxes](guides/shared-mailboxes.md), [apps and credentials](guides/apps-and-credentials.md), [Defender alerts](guides/defender-alerts.md).
- **Operations and evidence:** [previews, approvals, jobs and holds](guides/operations-and-approvals.md), [tasks](guides/tasks.md), [audit and exports](guides/audit-and-exports.md), [assistant](guides/assistant.md), [MCP clients](guides/mcp.md), [automations](guides/automations.md) with the [n8n example](examples/n8n/README.md).
- **Install, run and recover:** [deployment](deployment.md), [first installation](installation.md), [step-by-step updates](deployment.md#update-an-existing-installation), [backup and restore](backup-restore.md), [operations runbook](operations.md), [troubleshooting](troubleshooting.md), [known limitations](known-limitations.md).
- **Architecture and reference:** [architecture diagrams](architecture.md), [security model](security-model.md), [data model](data-model.md), [permission matrix](permission-matrix.md), [script contracts](script-contracts.md), [AI reference](ai.md), [API and MCP reference](api-mcp.md), [implementation status](IMPLEMENTATION_STATUS.md), [testing evidence](testing.md), [publication readiness](publication-readiness.md), [release candidate](release-candidate.md), [feature support](feature-support.md) and the decision records starting with [ADR 0001](adr/0001-queue-and-worker.md).

## Release status

| Area                                       | State in 0.1.0                                                                                                                                 |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Local accounts, MFA, workspaces, demo data | Implemented; owner-operated test installation login and MFA                                                                                    |
| Read collection from a live tenant         | Implemented; not verified against a real tenant                                                                                                |
| License changes, Intune sync requests      | Implemented behind preview and approval; not verified against a real tenant                                                                    |
| Live SharePoint purge and trim             | Unavailable by design (`retention_coverage_unverified`)                                                                                        |
| Live identity and group actions            | Unavailable by design (`privilege_coverage_unverified`)                                                                                        |
| Entra SSO                                  | Implemented and tested with a fake provider only; disabled until configured                                                                    |
| Assistant and MCP                          | Implemented; no real AI provider called by this build                                                                                          |
| Assistant memory and bounded agent runs    | Implemented (per user and workspace, off by default); synthetic tests only                                                                     |
| Automations (n8n webhooks)                 | Implemented with a synthetic n8n stand-in; no real n8n contacted                                                                               |
| Backup and restore drill                   | Automated on synthetic data; Docker restore drill and key rotation owner-executed on a test installation; not run on a production installation |

Pages marked for administrators (installation, recovery and internals) are shown in the app only to platform administrators.
