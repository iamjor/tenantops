# Workspace settings, protected targets and exceptions

Audience: platform administrators (settings), operators (exceptions). Reviewed 21 November 2026 for version 0.1.0.

## Purpose

Tune the thresholds that create findings, schedule read-only refreshes, set conversation retention, manage members and list identities that changes must never touch.

## Where

Workspace > Workspace settings (administrators only). Saving needs a recent strong reauthentication. Audit: `workspace.settings`.

## General

| Field                                                              | Default       | Effect                                                             |
| ------------------------------------------------------------------ | ------------- | ------------------------------------------------------------------ |
| Time zone                                                          | Europe/Berlin | Default for task due times and the calendar                        |
| Require two-step verification for local accounts in this workspace | Off           | Members with local accounts must enroll MFA                        |
| Inactivity threshold (days without successful sign-in)             | 90            | Users and the reclamation review; finding "Licensed user inactive" |
| License headroom warning (seats)                                   | 2             | Finding "Low license headroom"                                     |
| Mailbox warning (% of quota)                                       | 90            | Finding "Shared mailbox near quota"                                |
| Site storage warning (% of quota)                                  | 90            | Finding "Site storage near quota"                                  |
| Deleted-user urgency (days left)                                   | 7             | Finding "Deleted user recovery window ending"                      |
| Credential expiry warning (days)                                   | 30            | Findings for expiring app credentials and SAML certificates        |
| Assistant conversation retention (days)                            | 30            | Conversations without activity are deleted by the worker           |

Fixed defaults not shown on the page: previews expire after 24 hours, approvals after 60 minutes, and a preview built on data older than 24 hours is refused as stale.

## Scheduled read-only refresh

Turn on "Scheduled read-only refresh" and set "Every (hours)". The worker queues `inventory.refresh` for the workspace. "Schedules only collect data. They never start cleanup or other changes."

## Members and capabilities

Add a user, tick capabilities, save; remove with "Remove". See [Workspaces, members and invitations](workspaces-and-access.md) for what each capability allows.

## Protected targets

"Identities and groups that identity, group and license actions must never change, such as emergency access accounts."

1. Under "Protected targets" choose Type (`user` or `group`), enter the Entra "Object ID", a "Label" and a "Reason".
2. Press "Add". Remove with "Remove".

Example: type `user`, object ID `00000000-0000-4000-8000-0000000000aa`, label "Break-glass account 1", reason "Emergency access". Expected: later previews list that user under "Excluded" with "Protected target".

Identity actions refuse to run until the list is configured ("Configure the protected-target list before using identity actions."). Audit: `protected_target.add`, `protected_target.remove`.

## Review exceptions

In Users and guests, select accounts and choose "Mark as reviewed exception" with a reason (for example a shared or service account). This records that the account was reviewed and is expected. Audit: `review_exception.add`. This release has no page that lists or removes exceptions; they are visible in the audit log and the `review_exceptions` table.

## Troubleshooting

| Symptom                                 | Fix                                                            |
| --------------------------------------- | -------------------------------------------------------------- |
| Save fails with "Confirm your identity" | Confirm with password and authenticator code, then save again  |
| Findings do not change after a save     | Thresholds apply at the next complete collection; run Refresh  |
| A schedule does not seem to run         | Check Jobs for queued or failed refresh jobs and worker health |
