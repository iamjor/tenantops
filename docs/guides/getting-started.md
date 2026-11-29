# First installation and setup

Audience: the platform administrator who installs TenantOps. Reviewed 21 November 2026 for version 0.1.0.

## Purpose

Take a fresh installation from "containers healthy" to a signed-in administrator with MFA, a demo workspace with synthetic data, and a clear next step for a live workspace.

## Before you start

- The containers are built, migrated and healthy, following [Deployment and updates](../deployment.md) (first time: [First installation](../installation.md)). `GET /api/ready` returns 200.
- `APP_BASE_URL` in `.env` is the HTTPS address users open. Secure cookies follow it automatically.
- You have shell access to the host and an authenticator app (any TOTP app).
- There are no default credentials. Nothing works until the first admin is bootstrapped.

## Steps

1. **Create the first administrator** (refuses if any admin already exists):

   ```bash
   read -r -p "Admin email: " tenantops_admin_email
   docker compose -p tenantops exec tenantops-web \
     node dist/cli.mjs bootstrap-admin --email "$tenantops_admin_email" --name "Admin"
   ```

   The command prints a single-use link. Open it privately; do not paste it into chat, tickets or screenshots.

2. **Set the password** on the "Set the administrator password" page. At least 12 characters; a passphrase works well.
3. **Sign in** at `/login` with the email and password. Admins must enroll two-step verification, so you land on "Set up two-step verification".
4. **Enroll MFA**: scan the QR code (or type the key shown under "Cannot scan?"), enter the current 6-digit code, press "Confirm and enable".
5. **Save the recovery codes** shown once. Each works once. Store them offline, then press "I saved my recovery codes".
6. **Create a demo workspace.** Either in Administration > Workspaces ("New workspace", mode "Demo (synthetic data)", then "Create"), or from the host:

   ```bash
   docker compose -p tenantops exec tenantops-web \
     node dist/cli.mjs create-workspace --name "TenantOps Demo" --mode demo
   ```

   Creating a workspace is a privileged admin action: the UI asks you to confirm your identity (password and authenticator code) first.

7. **Load synthetic data.** Open the demo workspace dashboard and press "Load synthetic demo data", or run `node dist/cli.mjs load-demo --workspace <workspace id>`. The demo connection is fixed and synthetic; no Microsoft 365 tenant is contacted.
8. **Check the result.** The dashboard tiles fill in, the yellow banner says "Demo workspace: all data is synthetic", and Jobs lists the refresh as succeeded.

## Expected results

| Check                      | Expected                                                             |
| -------------------------- | -------------------------------------------------------------------- |
| Account page               | "Two-step verification: Enabled since ..."                           |
| Administration > Accounts  | Your account, role Administrator, MFA Yes                            |
| Demo dashboard             | Service health, license headroom, storage and device tiles with data |
| Audit log (demo workspace) | `workspace.create`, `demo.load`, `inventory.refresh_requested`       |

## Next steps

- Invite colleagues: [Workspaces, members and invitations](workspaces-and-access.md).
- Connect a live tenant: create a second workspace in live mode, then follow [Microsoft connection](microsoft-connection.md). Live workspaces never use demo data, and a workspace's mode cannot change after creation.
- Optional Microsoft sign-in for users: [Entra SSO checklist](../connector-setup.md#4-entra-sso-optional).
- Back up the key ring now: [Backup, key ring and restore](../backup-restore.md).

## Troubleshooting

| Symptom                                      | Cause and fix                                                                               |
| -------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `bootstrap-admin` refuses                    | An admin already exists. Use `reset-link --email` for a lost password instead               |
| Link says "invalid, expired or already used" | Links are single use. Create a new one with `reset-link --email`                            |
| "Home page says no workspace is accessible"  | No workspace exists yet. Admins see every workspace once one is created (step 6)            |
| Codes rejected during enrollment             | Check the device clock; TOTP depends on time. Each code works once                          |
| Lost authenticator and recovery codes        | `node dist/cli.mjs reset-mfa --email <address>` (audited, ends sessions), then enroll again |

## Limitations

- Email delivery is optional (`SMTP_URL`, `SMTP_FROM`). Without it, reset and invitation links are shown to the admin or printed by the CLI and must be passed on through a trusted channel.
- The first-admin link and recovery codes are secrets. Do not record them in Git, tickets or screenshots.
