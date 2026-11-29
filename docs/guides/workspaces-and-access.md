# Workspaces, members and invitations

Audience: platform administrators. Reviewed 21 November 2026 for version 0.1.0.

## Purpose

Decide who can see which tenant data and who can prepare or approve changes. TenantOps has two platform roles and a list of per-workspace capabilities.

## Concepts

| Concept       | Meaning                                                                                                                                         |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Workspace     | One Microsoft 365 tenant connection (live) or one synthetic tenant (demo). The mode is fixed at creation                                        |
| Administrator | Platform role. Manages accounts, workspaces, branding and role mappings; sees every workspace and holds all capabilities for shared tenant data |
| Standard user | Sees only workspaces they are a member of, with the capabilities granted there                                                                  |
| Capability    | A permission inside one workspace, for example "View tenant inventory" (`tenant.read`) or "Approve SharePoint cleanup" (`cleanup.approve`)      |

Privileged capabilities need MFA (local accounts) and a recent strong reauthentication at the moment of use: `cleanup.approve`, `licenses.change`, `identity.act`, `groups.manage`, `devices.sync`, `connector.manage`, `ai.settings`, `mcp.admin`, `automations.run`. Administrators never see another user's assistant memory. Administrators never see another user's private tasks or conversations.

| Capability label                   | Key                    | Typical holder                                 |
| ---------------------------------- | ---------------------- | ---------------------------------------------- |
| View tenant inventory              | `tenant.read`          | Everyone in the workspace                      |
| View tenant-wide security detail   | `tenant.security.read` | Security staff                                 |
| Manage tasks                       | `tasks.manage`         | Operators                                      |
| Run read-only scans                | `scans.run`            | Operators                                      |
| Prepare operation previews         | `previews.create`      | Operators                                      |
| Approve SharePoint cleanup         | `cleanup.approve`      | Senior operator, never the only person         |
| Change licenses                    | `licenses.change`      | License owner                                  |
| Block, unblock and revoke sessions | `identity.act`         | Identity owner                                 |
| Manage group membership            | `groups.manage`        | Group owner                                    |
| Request device sync                | `devices.sync`         | Endpoint team                                  |
| Maintain entitlement register      | `entitlements.manage`  | License owner                                  |
| Manage connection settings         | `connector.manage`     | Platform admin                                 |
| Use the assistant                  | `ai.use`               | Optional                                       |
| Configure AI providers             | `ai.settings`          | Platform admin                                 |
| Manage MCP clients                 | `mcp.admin`            | Platform admin                                 |
| Read audit log                     | `audit.read`           | Auditors, admins                               |
| Export CSV                         | `exports.run`          | As needed                                      |
| Run allowlisted automations        | `automations.run`      | Operators who start n8n workflows (privileged) |

## Create a workspace

1. Administration > Workspaces. Enter a name under "New workspace", choose "Demo (synthetic data)" or "Live (Microsoft 365)", press "Create".
2. Confirm your identity if asked. You are taken to the new workspace.
3. Demo: load synthetic data from the dashboard. Live: configure the [Microsoft connection](microsoft-connection.md).

Example: "Contoso Demo", Demo. Expected: the demo banner, a fixed synthetic connection, audit `workspace.create`.

## Invite people

Administration > Invite.

| Field                      | Local account                         | Microsoft Entra account                                  |
| -------------------------- | ------------------------------------- | -------------------------------------------------------- |
| Display name, Email        | Required                              | Required (email is a label only, never used for linking) |
| Tenant ID, Entra object ID | Not shown                             | Required: the person's directory and object IDs          |
| Workspace and capabilities | Optional: grants membership on accept | Optional: grants membership at first sign-in             |

- Local: TenantOps shows a single-use link ("Share this single-use link ... It expires in 7 days.") or, with email configured, sends it ("Invitation email sent."). The person sets a password and must enroll MFA if required.
- Entra: the person signs in with "Sign in with Microsoft". TenantOps matches tenant ID plus object ID, never email. Requires [Entra SSO](../connector-setup.md#4-entra-sso-optional).

Audit: `account.invite_local`, `account.invite_entra`, `account.invite_accepted`.

## Manage accounts

Administration > Accounts lists name, identity type, role, status, MFA and last sign-in. Actions per account: "Disable" or "Enable", "Make administrator" or "Make standard user", and for local standard users "Require MFA". The last active administrator cannot be disabled or demoted ("The last active administrator cannot be disabled or demoted."). Audit: `account.status`, `account.role`, `account.mfa_required`.

## Workspace members

Workspace > Workspace settings > "Members and capabilities": choose a user under "Add member", tick capabilities, save. Remove a member with "Remove". Audit: `membership.set`, `membership.remove`. Details: [Workspace settings](workspace-settings.md).

## Entra app-role mappings

Administration > "Entra app-role mappings": pick a workspace, enter the "App role value" defined on the TenantOps enterprise app (for example `TenantOps.Reader`), tick capabilities, press "Add". At each Microsoft sign-in TenantOps reconciles memberships that came from mappings; invitation and admin-granted memberships are never changed. Mappings never grant the administrator role. Audit: `role_mapping.set`, `role_mapping.remove`.

## Evidence and troubleshooting

| Symptom                                      | Cause and fix                                                    |
| -------------------------------------------- | ---------------------------------------------------------------- |
| "Set up two-step verification first."        | Admin actions need an enrolled authenticator                     |
| "Confirm your identity to continue."         | The strong reauthentication window expired; confirm again        |
| "An account with this email already exists." | Local emails are unique. Re-enable the existing account instead  |
| A Microsoft user sees "not authorized"       | No invitation and no mapped app role, or the account is disabled |
| A user sees only Account and Documentation   | No workspace membership. Add them under Workspace settings       |

## Limitations

- A workspace's mode cannot be changed. Create a new live workspace instead of converting a demo one.
- Deleting workspaces or accounts is not offered; disable accounts instead.
