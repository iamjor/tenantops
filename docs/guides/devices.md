# Devices

Audience: endpoint operators. Reviewed 21 November 2026 for version 0.1.0.

## Purpose

Review Intune managed devices and their compliance, and request a device sync through preview and approval.

## Setup

Read app: `DeviceManagementManagedDevices.Read.All` and `DeviceManagementConfiguration.Read.All` (per-policy compliance). An active Intune license is required. Sync needs the write app with `DeviceManagementManagedDevices.PrivilegedOperations.All`. See the [permission matrix](../permission-matrix.md).

## Where and what

Monitor > Devices. One tab "Managed devices": Device, OS, Compliance, Last sync, Primary user, Ownership. Filters: OS and Compliance. "Refresh" queues the Intune module. "A missing compliance record is unknown, not compliant."

## Request a sync

1. Select up to 50 devices (needs `devices.sync` and `previews.create`).
2. "Request sync" creates a preview; approve it on Operation review.
3. "A sync request asks the device to check in. It is not proof of remediation."

Live: available once the write app, consent, writes and discovery are in place. Demo: synthetic. Audit: `preview.create`, `preview.approve`, `intune.sync`. Job: `graph.action`.

## Per-policy compliance (investigation)

The source `intune.device_policy_states` reads `deviceCompliancePolicyStates` for selected devices only: those whose latest managed-device inventory reported noncompliant, error, conflict or grace period. It is an investigation of those devices, not a policy lookup for every managed device.

| Rule               | Behavior                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prerequisite       | Needs a complete latest managed-device inventory. If it is missing, failed, partial or still running, the step shows "Skipped" with the reason; nothing is recorded as zero policies                                                                                                                                                                                         |
| Limits per refresh | Up to 300 selected devices (sorted, the rest reported as "Capped at 300 devices"), up to 5 pages and 50 policies per device, 30 open settings per policy. Any cap makes the source partial, never complete                                                                                                                                                                   |
| Pace               | 3 requests at a time. When Microsoft throttles (429, 503, 504), every request of the refresh waits for the Retry-After time; Retry-After is never shortened                                                                                                                                                                                                                  |
| Per-device results | Devices are tracked as succeeded, pending or unsuccessful. Throttling, service and network errors keep a device pending; after failing in 3 runs it becomes unsuccessful. 401, 403, 404 and other rejections make it unsuccessful at once. If the first 3 devices tried all fail with 401 or 403 and none succeeded, the source fails and the permission check classifies it |
| Continuation       | One run uses at most 4 minutes. Remaining devices continue later in the same job (step "Continuing later", job shown as Queued until the time in the details), within the job's attempt budget (normally two continuations). Without attempts left the source ends "Partial" with the reason "No continuation attempts left"                                                 |
| Completion         | Complete only when every selected device succeeded without caps. Partial results add the devices that were read; earlier data is kept and nothing is marked missing                                                                                                                                                                                                          |

Open the refresh job and use "View details" on the step for item count, devices succeeded, pending and unsuccessful, failure categories (for example "Forbidden (403): 1"), caps, throttling and the continuation time. The diagnostic block can be copied into a ticket; it contains no tokens, secrets, URLs or provider messages.

## Findings and troubleshooting

Finding "Device not compliant". If compliance shows "Unknown", the policy-state source is not collected or not licensed. Devices that have not checked in keep their old compliance state until Intune updates it. Findings are only updated or resolved from complete sources; a partial or failed managed-device refresh never resolves them.

| Symptom                                                  | Meaning                                                                                                                     |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| Policy states "Skipped", reason managed-device inventory | Refresh the Intune module (both sources) and check that managed devices complete first                                      |
| "Partial", "Some devices could not be looked up"         | See the categories in the details. 403 for some devices is reported per device; it is not assumed to be missing consent     |
| "Continuing later"                                       | Throttling, the 4-minute run budget or temporary errors. The job resumes on its own; do not start another refresh meanwhile |

## Limitations

TenantOps does not wipe, retire or reconfigure devices. The policy-state endpoint and its paging have been checked only against synthetic fixtures; live behavior is unverified.
