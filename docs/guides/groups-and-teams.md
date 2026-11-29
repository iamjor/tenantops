# Groups and Teams

Audience: operators; group owners with `groups.manage`. Reviewed 22 November 2026 for version 0.1.0.

## Purpose

One inventory for security groups, Microsoft 365 groups and Teams, with ownership and membership. Membership and owner changes go through preview and approval and are unavailable for live tenants in this release.

## Setup

Read app: `GroupMember.Read.All`; Teams activity: `Reports.Read.All`. Writes: `GroupMember.ReadWrite.All` (members), `Group.ReadWrite.All` (owners). See the [permission matrix](../permission-matrix.md).

## Where and what

Monitor > Groups and Teams. Tab "Groups": Name, Kind, Membership, Owners, Members. Filters: Kind and Membership (assigned or dynamic). "Refresh" queues the groups module.

## Owners and member counts

- A refresh lists every group, then reads owners and the member count of each group as two separate operations, in id order with a saved position, so a refresh continues where it stopped (at most 8 runs of 4 minutes for a refresh that includes groups). There is no fixed group limit.
- Owners use the documented advanced query (`ConsistencyLevel: eventual`, `$count=true`) with paging; more than 5 pages shows "More than can be listed". An owner without a display name is a limited-information object (the app may not read that object type) and still counts. Member counts use `/members/$count` with `ConsistencyLevel: eventual` and `Accept: text/plain` (as the official Microsoft Graph SDKs send). When Microsoft rejects that request form (400, 405, 406 or 415), TenantOps asks once for the same group with the documented `/members?$count=true&$top=1&$select=id` query and reads `@odata.count`. An unreadable count is shown as unknown, never as 0. "View details" separates failed attempts from groups not attempted after an operation stop.
- The Owners and Members columns show a number only when that read completed; otherwise the reason (for example "Forbidden (403)", "Count not readable", "Not read (operation stopped)"). When the first attempts of one operation all fail with the same permanent reason, TenantOps stops that operation for the run instead of repeating it for every group, and "View details" names the reason.
- "Group without owner" comes only from a complete refresh and a complete, empty owner list. Unreadable or truncated owner data never creates or resolves it.
- The "Teams activity" tab lists teams with a usable report ID; rows without one are kept for the latest report in "Teams report rows without ID" (see the SharePoint guide for the rules). Teams activity rows are keyed by the report's Team Id: a GUID, or an opaque report key when the report supplies a non-GUID value. Opaque keys are never joined to groups. Rows without a usable or unique key are counted by reason in "View details" (missing column, blank, placeholder, invalid, conflicting).

## Membership and owner changes (demo; unavailable live)

1. Select exactly one group. If it is read-only the bar says "Read-only: {reason}" (dynamic, synced from on-premises, role-assignable or unsupported type).
2. "Add member / Remove member" opens a dialog: choose Operation (Add member, Remove member, Add owner, Remove owner) and enter user object IDs.
3. Continue to Operation review and approve with `groups.manage`.

Notes shown in the preview: "This group assigns licenses. Membership changes change licenses." and "Teams can take up to two hours to show owner changes." The last owner cannot be removed. Live workspaces refuse with `privilege_coverage_unverified`.

Audit: `preview.create`, `preview.approve`; job `graph.action`.

## Findings and troubleshooting

Findings: "Group without owner", "Team inactive". "Group dependencies could not be assessed. Refresh groups first." means the groups inventory is missing or stale.

## Limitations

Creating or deleting groups and changing group settings are not offered.
