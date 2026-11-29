# Your account and sessions

Audience: every TenantOps user. Reviewed 21 November 2026 for version 0.1.0.

## Purpose

Sign in, recover access, manage your password, two-step verification, preferences and sessions. Microsoft Entra accounts manage password and MFA with Microsoft instead.

## Signing in

- Open the TenantOps address. The sign-in page shows "Sign in to TenantOps" with Email and Password. Use the eye icon to show or hide the password.
- If Microsoft sign-in is configured for the installation, "Sign in with Microsoft" appears above the local form; otherwise the page says "Microsoft sign-in is not configured for this installation." Ask your administrator which kind of account you have.
- After the password, enter the 6-digit code from your authenticator ("Two-step verification"). If you lost the authenticator, choose "Use a recovery code instead".
- Theme (moon or sun icon) and language (globe icon) can be changed before signing in.

Errors are deliberately generic ("Email or password is incorrect.") and repeated failures are rate limited ("Too many attempts. Wait a moment and try again."). A Microsoft account that is not invited sees "Your Microsoft account is not authorized for TenantOps."

## Forgot password (local accounts)

1. On the sign-in page choose "Forgot password?".
2. If email delivery is configured, enter your email and press "Send reset link". The link is valid for 30 minutes.
3. If the page says "Email delivery is not configured on this installation", ask an administrator with server access to create a link with the CLI (`reset-link --email`).
4. After setting a new password, two-step verification is still required.

## Account page

Platform > Account (also from the person icon in the top bar).

| Section               | What you can do                                                                                                                                        |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Profile               | Change display name. Identity type shows "Local TenantOps account" or "Microsoft Entra account"                                                        |
| Preferences           | Time zone used for dates and task due times                                                                                                            |
| Security (local only) | "Change password" (needs the current password; other sessions are signed out afterwards)                                                               |
| Two-step verification | "Set up authenticator" or "Replace authenticator", "Generate new recovery codes", "Disable two-step verification" (not possible where MFA is required) |
| Sessions              | Number of other active sessions and "Sign out other sessions"                                                                                          |

Microsoft Entra accounts see "Manage your Microsoft security info" instead of password and MFA controls.

## Strong reauthentication

Privileged actions (approving operations, changing accounts, connections, AI providers, MCP clients, branding) ask "Confirm it is you": enter your password and a fresh authenticator code. The confirmation lasts a short time (default 10 minutes). Entra accounts use "Confirm with Microsoft" when the administrator configured a Conditional Access authentication context; otherwise their privileged actions stay blocked.

## Evidence

Audit actions: `auth.login`, `auth.mfa_login`, `auth.recovery_code_used`, `auth.password_change`, `auth.mfa_enrolled`, `auth.mfa_disabled`, `auth.recovery_codes_regenerated`, `auth.sessions_revoked`, `auth.reauth`, `auth.logout`. These account events are stored without a workspace, so they do not appear in a workspace's Audit log page in this release; an operator can read them from the `audit_events` table in PostgreSQL.

## Troubleshooting

| Symptom                                        | What to do                                                                                 |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------ |
| "Your session has expired. Sign in again."     | Sessions end after inactivity (default 60 minutes) or 12 hours absolute                    |
| Code rejected                                  | Codes work once and depend on the phone clock. Wait for the next code                      |
| No recovery codes left                         | Sign in with the authenticator and press "Generate new recovery codes"                     |
| Authenticator and codes lost                   | An administrator runs `reset-mfa --email` on the server; you enroll again at next sign-in  |
| "You do not have access to any workspace yet." | Ask an administrator to add you to a workspace. Documentation and Account remain available |

## Limitations

- Passkeys and other second factors are not supported in this release; TOTP and recovery codes only.
- Sessions are per browser. Signing out ends only the current session unless you use "Sign out other sessions".
