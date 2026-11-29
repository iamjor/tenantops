# Shared mailboxes

Audience: operators with `tenant.read`. Reviewed 22 November 2026 for version 0.1.0.

## Purpose

"Size and quotas per mailbox from Exchange Online. Each mailbox is compared with its own quota. Message content is never collected."

## Setup

Exchange Online PowerShell app-only with a certificate. The cmdlets used are `Get-EXOMailbox -RecipientTypeDetails SharedMailbox`, `Get-EXOMailboxStatistics` (also `-Archive`) and `Get-EXOMailboxPermission`. `Exchange.ManageAsApp` only lets the app connect; it does not authorize any cmdlet. The app's service principal also needs either an Entra role that Microsoft supports for app-only Exchange PowerShell (Global Reader is the read-only option) or an Exchange role group whose roles contain those cmdlets. Enter the Exchange organization (`contoso.onmicrosoft.com` form) on the Connection page. See [connector setup](../connector-setup.md#exchange-shared-mailboxes-read).

## Where and what

Monitor > Shared mailboxes. Columns: Name, Email, Size, Send quota, Used %, Items, Archive. The detail panel also lists delegates. "Refresh" queues the Exchange module.

## Routine

Monthly, sort by Used % and review mailboxes near quota. Finding "Shared mailbox near quota" uses the workspace threshold (default 90 %).

## Troubleshooting and limitations

- "View details" on the failed step shows the failure category and stage: "Connection settings incomplete or invalid" or "Certificate could not be used" (fix the Connection page or the mounted PFX and password file); "Microsoft Entra did not issue a token" with a sign-in error code (app registration, certificate upload or consent); "The service refused the authenticated request" or "Command not available in this session" (the assigned Exchange role does not cover the cmdlet). "Not enough evidence to classify" is kept when nothing more is known; TenantOps does not guess a permission.
- Source "Insufficient role or scope": authenticated but refused; check the role assignment with the commands in [connector setup](../connector-setup.md#exchange-shared-mailboxes-read).
- Read-only. Quotas and permissions are changed in Exchange, not in TenantOps.
