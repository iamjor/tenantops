# Changelog

## Unreleased

Production hardening and verified recovery:

- Documentation: the owner's Docker restore drill and key rotation cycle on a disposable test installation are recorded in the testing log, backup and restore, known limitations and publication readiness, with their limits.

- Key rotation: `rekey` now re-encrypts every encrypted column (assistant memories, automation connection secrets, pending TOTP seeds and OIDC verifiers were left under the old key before) and reports what remains under another key and what does not open; `rekey --check` only counts. Removing an old key after an earlier rotation could make those values unreadable; check with `rekey --check`.
- Restore verification: `recovery-manifest`, `verify-restore` and `check-mfa` CLI commands, and `scripts/ops/restore-drill.sh` for a disposable Docker drill (new database credentials, worker never started, source untouched). Automated drill, populated upgrade and rotation tests on synthetic data.
- Deployment checks: `scripts/ops/preflight.sh` (secret files, ownership and modes, base URL, proxy header, SSO consistency; never prints values) and `check-deployment` (runtime-role privilege probes, key-ring readability), both part of the update procedure.
- Key rotation protocol for cached key rings: `rekey` and the new `retire-key` refuse while web, worker or other application sessions are connected; `rekey --check` prints `REKEY_CHECK remaining= unreadable= writers=` and exits 2 when values remain under another key or do not open (3 with `--require-quiet` while writers run); `merge-key` restores missing historical keys from a backup ring without replacing newer keys and refuses key-id conflicts. The CLI always identifies its database sessions as `cli`.
- Restore drill: secrets installed for the container users with mode 0600 (configurable `APP_UID`, `PG_UID`), source secrets read with sudo, minimal inert `.env`, existing-image check and `--image-tag`; the wrong-key step passes only on the structured result of the new `check-wrong-key` command; ciphertext digests in the recovery manifest; a second verification after the checks.
- Preflight: paths that cannot be inspected fail instead of passing or being reported missing; secrets and connector directories and certificates must have no group or other access; certificates owned by the worker user.
- Restore drill capture checks the source `.env` and key ring through the same sudo helper that copies them, so an operator who cannot traverse the app-owned `secrets/` directory is no longer rejected; a missing file and a failed privileged check are reported separately and both stop before any Docker call.
- Key rotation and merge commands select the installation's web image once (image ID of its web container, verified against the image Compose would use) and run it with `--pull never`; services are recreated after key-file changes and checked from inside the running web container.
- Compose image tags can be overridden with `TENANTOPS_IMAGE_TAG` (default `0.1.0`) for disposable test builds.
- Regression tests for session expiry, revocation on disable, invitation expiry, reuse and revocation, and spoofed proxy headers.
- Documentation: production profile for monitoring and read-only collection with per-area readiness; rollback distinguishes application-only rollback from a database restore; limitations and security model updated to the current evidence.
- The knowledge center lists the release workflow page, which was missing from the documentation manifest (the documentation test failed).

## 0.1.0 - unreleased

Owner validation follow-up:

- PostgreSQL init script: mounted at a staging path and installed with mode 0755 by the service entrypoint, so installations from a checkout made under a restrictive umask initialize the runtime role. The next update recreates the PostgreSQL container once (same volume; initialization does not run again).
- Disposable installation check sets both `APP_PORT` and `APP_BASE_URL` to loopback values and adds the recreation, sign-in-again and enrollment-screenshot guidance; reviewed Gitleaks findings recorded.
- The E2E egress guard is described as what it is: an in-process guard in the web servers and worker, not a firewall.

Release review follow-up (no feature change):

- Update procedure: the Compose project is selected once (no default), checked against the running services and this checkout before any change, and used through one quoted variable in every update, backup, migration, restart and rollback command. A unit test runs the selection step against a stub `docker`.
- Publication readiness: owner-reported acceptance recorded per area (branding, OpenRouter assistant, Exchange shared mailboxes, Entra sign-in and pilot step-up, groups collection) and kept separate from unverified areas; maintained secret scanning and rights and license review added as source publication gates.
- Clean-history release candidate: `scripts/release/build-candidate.sh` and [release candidate](docs/release-candidate.md); private documentation-mirror rules in `CLAUDE.md` are marked and removed only in the candidate.
- Tests: the PowerShell trim timeout case selects the submit step instead of an unordered first row; the SharePoint keyboard test waits for focus after each arrow key.
- E2E harness: a test-only, in-process egress guard blocks non-loopback connections made through Node networking inside the E2E web servers and worker. It is not a firewall: the browser, the test runner, seed and migration steps and non-Node child processes are outside it. A full E2E run had sent synthetic assistant requests to a public AI provider after a test enabled it with a synthetic key; that test now disables the provider again.
- Assistant: the provider list (and so the preselected provider) has a stable order instead of following the query plan.

Public-release candidate sanitization (no feature change):

- Neutral defaults: `.env.example` no longer carries an organization name or footer label; empty `BRAND_*` values mean "not set". Saved branding settings and existing `.env` values of an installation are unchanged.
- The owner's host installation record is replaced by a generic [first installation](docs/installation.md) guide; deployment, backup and operations pages use a neutral Compose project name and host wording.
- Report status wording separates rows not added to inventory from rows kept in the report rows without ID tabs (EN and DE).
- Test fixtures and the testing log use synthetic sizes instead of observed tenant counts.
- New [publication readiness](docs/publication-readiness.md) evidence matrix with publication blockers; README, SECURITY, CONTRIBUTING and third-party notices updated for a public candidate; ignore rules for backups and dumps.

Report rows, member count, optional admin storage and logo replacement (local, synthetic evidence only):

- Member counts send `Accept: text/plain` (as the official Graph SDKs do) and fall back once to the documented `@odata.count` query when the request form is rejected; failed attempts and groups not attempted after a stop are reported separately; unreadable counts stay unknown.
- Report identifier diagnostics name the placeholder rule (nil GUID, zeros only, listed token) with bounded shape, length and distinctness buckets; rows without a usable or unique identifier are kept per report snapshot in a separate `report_rows` table (migration 0005) with search, filter and CSV, never as inventory, joins or findings. Teams activity has its own tab.
- Optional tenant admin storage provider with its own credential (never the read or write app), left out of refreshes and probed only when configured.
- Libraries through Graph for selected sites (drive quota as reported).
- A saved organization logo replaces the TenantOps T mark in the header, on the sign-in page and in the previews; reset restores it.

Groups, report identity, SharePoint scan budgets and capability evidence (local, synthetic evidence only):

- Group enrichment over every group with a saved position (no 5,000 cap): owners (documented advanced query, paged, limited-information owners counted) and member counts as separate operations with their own status; unreadable or truncated never becomes ownerless or zero; uniform permanent refusals stop an operation instead of repeating it; coverage per operation.
- Usage report and Teams identity: normalized headers, GUID or opaque report keys (namespaced, never joined), counts by rejection reason (missing column, blank, placeholder, invalid, conflicting).
- File version scans: operator file budget 1,000 to 50,000 shown before start, exact resume inside a delta page, file state on records instead of large checkpoints, executions sized from the budget, malformed 200 responses detected (also for the experimental recycle read).
- Privilege check adds PIM for Groups eligibility and owners of role-assignable groups; the live gate stays with the remaining reason.
- Capability matrix shows product support, this connection (probe, missing configuration, last collection) and a presentation state that never turns scoped evidence into tenant-wide availability; gated writes are "implemented, live use gated", not "unsupported".
- Native version report requires the write app and explicit consent (Microsoft writes a CSV). Freshness says "No complete collection yet" when only an incomplete attempt exists. Feature support page.

Read-only SharePoint deep scans (local, synthetic evidence only):

- File version metadata scan for 1 to 5 operator-selected Graph sites (Graph v1.0 drives, drive delta, versions; `Sites.Read.All`): scope dialog with estimate and limits, bounded continuation in one job and snapshot, per-site, per-library and per-file progress and failures, "File versions" tab and CSV. Current version only from `publication.versionId`; earlier-version bytes only when reliable.
- Experimental site recycle bin read (Graph beta), off unless acknowledged per scan; stage reported as not reported; empty, inaccessible, unsupported and failed sites kept apart; no fallback to PowerShell or broader access.
- Deep scans are never part of refreshes, schedules or the assistant; the refresh API refuses them; every request passes a GET-only allowlist of four endpoints with validated identifiers and next links. Capability discovery does not call them.

SharePoint read inventory, report identity and PowerShell diagnostics (local, synthetic evidence only):

- The Sites tab lists Graph sites (`Sites.Read.All`) instead of the tenant-admin PowerShell source; optional storage detail from one source per row (SharePoint admin or usage report, joined by site collection GUID) with source and date; unavailable instead of 0. Detail sources keep their own status under the table.
- Usage reports are keyed by a Microsoft-supplied identifier (site, team) instead of a possibly concealed URL; concealed URLs are shown as concealed and never used as identity; rows without a unique identifier are counted and make the source partial. Activations require a user principal name.
- PowerShell: certificate pre-check before connecting, stage tracking and bounded failure categories (configuration, certificate, token acquisition, service authorization, unavailable cmdlet, module, platform, throttled, timeout, unknown); capability discovery maps them without inferring a specific permission, and a tenant-admin refusal no longer marks per-site PnP sources as refused. PnP receives the tenant name when the organization is configured.
- Graph: a 401/403 is no longer reported as missing consent when the token's roles could not be read.
- Jobs: the first execution of a step is counted (it was recorded as 0); step details on first insert are redacted like updates. Inventory list responses carry allowlisted freshness fields only.

Intune collection, checkpoints and job diagnostics (local, synthetic evidence only):

- Intune per-policy compliance tracks succeeded, pending and unsuccessful devices separately, never marks a failed lookup as collected, follows pagination and reports caps, and skips instead of reporting zero when the managed-device inventory is missing or incomplete.
- Graph reads: shared throttle gate per job, Retry-After honored without shortening, deferral instead of early retries; read refreshes continue in the same job and snapshot within the attempt budget.
- Resumed refreshes reuse their snapshot, so earlier records are no longer marked missing after an interruption; item counts are distinct records. A worker that lost its lease no longer writes the snapshot.
- Job results include partial sources; steps show "Partial" and "Continuing later" from stored evidence and an accessible "View details" with allowlisted diagnostics. The job API no longer returns raw step details.

Assistant memory, bounded agent runs and n8n automations (local, synthetic evidence only):

- Assistant memory per user and workspace, off by default: "Remember this", assistant proposals that need acceptance, memories used per answer with Forget, retention separate from chats, key-ring encryption, metadata-only audit, data policy applied before provider transmission (migration `0004`).
- Bounded agent runs: visible plan, steps and final status; step, tool call, token, optional cost and wall-clock limits; honest unknown cost; account, membership and capability rechecked before every tool call.
- Automations: outbound authenticated n8n webhooks with operator origin allowlists, DNS rebinding and redirect protection, write-only secrets, paused-by-default bindings with typed inputs, manual and test runs, optional schedules in the workspace time zone without catch-up, one active run per binding, idempotency keys, and uncertain outcomes that are never retried. New privileged capability `automations.run`. Synthetic n8n example workflow and contract fixtures.
- Job framework: optional `onStopped` hook so a handler can record why the framework stopped a job.

Admin-center style UI and knowledge center (local, synthetic evidence only):

- Shell modeled on Microsoft 365 admin center patterns with TenantOps identity: compact top bar (navigation toggle, product and organization identity, workspace switcher, search, assistant, findings, language, theme, account), grouped navigation with an active indicator, breadcrumbs above page titles, section navigation on Administration and Workspace settings, focus return when the mobile navigation closes.
- Assistant as a dedicated chat workspace with starter questions; an informative chat-shaped empty state when no provider is enabled.
- In-app knowledge center at `/docs/<page>`: manifest-based navigation with administrator-only pages, server-side search, page table of contents, copyable code blocks, responsive tables and local diagrams from a strict Mermaid flowchart subset (no runtime Mermaid, no external renderer).
- Operator guides for every module and setting (`docs/guides/`), a module coverage index, architecture diagrams (context, containers, authentication, collection, approval, AI/MCP, deployment and backup) and a data model overview; stale deployment and backup status corrected.

Branding, administration UI and sign-in batch (local, synthetic evidence only):

- New original TenantOps mark (a T of connected tenant blocks) from one geometry source; regenerated `icon.svg`, `favicon.ico`, PNG and touch icons (`scripts/gen-brand-assets.ts`).
- Installation-level organization logo, optional dark-background logo and optional square favicon, uploaded by a privileged admin, validated and re-encoded with sharp (now a direct, pinned dependency at the already locked 0.35.5), stored in PostgreSQL (migration `0003`), served from `/api/branding/*`, with reset to defaults.
- Sign-in pages: desktop brand panel, Microsoft sign-in button per Microsoft guidance shown only when Entra is fully configured, separated local-account form, honest unconfigured state.
- Shared inventory table: command bar, range status, skeleton, empty and error states, selected-row highlight, detail metadata; applies to Users, Licenses and SharePoint.
- Entra deployment: optional `compose.sso.yaml` mounts the client secret into web only; the worker always gets blank SSO settings; unreadable secret files fail with the setting name only. Operator checklist in docs/connector-setup.md.

First local MVP (not deployed, not live-tested against a Microsoft 365 tenant).

- Local accounts with Argon2id passwords, TOTP with single-use recovery codes, CLI bootstrap and recovery, invitations; Entra ID sign-in (OIDC code flow with PKCE) bound by tenant and object ID; admin and standard roles with workspace capabilities.
- Read-only collectors for Microsoft 365 health, subscriptions, users, deleted users, Office activations, SharePoint, Intune, Entra security, groups and Teams, Exchange shared mailboxes, app credentials and Defender; capability discovery with explicit states; findings.
- Durable PostgreSQL job queue with leases, checkpoints and crash recovery; preview and approval framework; SharePoint recycle-bin purge and native version trim; license changes; identity block, unblock and session revocation; group membership; Intune sync.
- Tasks with list, board and calendar views; entitlement register; audit log.
- AI assistant with Anthropic, OpenAI, OpenRouter, Gemini and Ollama adapters and data minimization; authenticated MCP endpoint.
- English and German UI, light and dark themes, responsive shell.

Remediation after the pre-commit review (synthetic evidence only):

- Every recycle-bin purge is shown and recorded as permanent, including first-stage items.
- Retention eligibility gate for purge and version trim: Microsoft 365 Group locations for group-connected sites, 24-hour freshness, complete coverage, evidence digest bound into the preview and re-checked at approval and before every destructive step; a failed collection becomes `unknown`.
- Version trim submits at most once per job and reconciles read-only afterwards; typed PowerShell phases; cancellation never submits; authority loss switches to read-only observation; scope holds after unknown outcomes with an audited acknowledgement.
- Lease generation fencing for checkpoints, steps, events, mutation records and transitions (migration `0001`).
- Graph actions keep accepted-but-unverified changes for read-only reconciliation, re-check protected, privileged and group eligibility immediately before each change, and stop when authority is lost between targets.
- MCP OAuth mode removed; only scoped tokens are accepted. Finding-derived tasks deduplicate per visibility and owner.
- Empty optional configuration values are treated as absent; partial integrations and `MCP_OAUTH_*` settings fail startup.
- Isolated E2E run (`npm run test:e2e:isolated`) that builds from a synthetic copy without environment files.

Remediation after the post-remediation review (synthetic evidence only):

- Live SharePoint purge and trim are unavailable: case-hold visibility and applied item-label coverage cannot be proven; the gate accepts only synthetic coverage in demo workspaces.
- Retention group locations resolve by GUID or mail only; display names never exclude; unresolved or ambiguous entries are unknown; raw location provenance is kept.
- Live identity and group actions are unavailable; demo checks direct, PIM-eligible and transitive role-group privilege before each change.
- Per-resource reservations (migration 0002) with atomic approval, intersecting-target conflicts and holds for any unresolved item; acknowledgement records only; read-only `hold.reconcile` releases on completion evidence.
- Trim submit never adopts a job and refuses unrecognized statuses; correlation uses job id, accepted request time or policy evidence, never time alone; a stop request keeps the site held until a terminal status is confirmed.
- Graph targets are never resent after the request may have left; 408 is uncertain.
- E2E harness children get an allowlisted environment; owned-resource cleanup on exit and signals.
