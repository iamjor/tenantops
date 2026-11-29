# Automations (n8n)

Audience: platform administrators (connections and bindings) and members with "Run allowlisted automations" (`automations.run`). Reviewed 21 November 2026 for version 0.1.0.

Status: implemented and tested against a local synthetic n8n stand-in (integration tests and end-to-end journey). **No real n8n instance has been contacted.** The n8n facts below were checked against the official n8n documentation for the current stable release, 2.48.7.

## Purpose and direction

| Direction                  | What it is                                                                                                                                                 | Where                                          |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| TenantOps calls n8n        | An administrator binds selected n8n workflows. Runs start in TenantOps (a person or an explicitly enabled schedule). TenantOps checks authority every time | Workspace > Automations                        |
| MCP clients call TenantOps | Scoped tokens let external MCP clients use a fixed set of TenantOps tools. Not a scheduler                                                                 | Workspace > AI and MCP ([MCP clients](mcp.md)) |

TenantOps owns run requests, authority checks, schedules and history; n8n owns the workflow. The transport is one authenticated **production webhook** request per run, answered by a **Respond to Webhook** node in the [TenantOps contract](../examples/n8n/README.md). The n8n MCP Server Trigger is not used: it needs long-lived SSE or streamable HTTP connections and dedicated webhook-replica routing, while a run needs one bounded request.

Nothing in an automation can approve or execute a Microsoft 365 change, enable write operations or use the disabled purge, trim, identity or group actions. The only TenantOps side effect of a run is creating up to 10 private tasks for the initiator ("Creates tasks" bindings), with the initiator's own `tasks.manage`.

## Responsibilities

- TenantOps cannot inspect what an n8n workflow does internally. The operator who binds a workflow is responsible for reviewing it and keeping it read-only (reporting, summaries, task proposals).
- Give TenantOps webhooks a **dedicated** Header Auth credential. Do not reuse owner-wide n8n credentials or the n8n API key; TenantOps never needs the n8n API.
- Do not bind workflows that send email, Teams or other messages, or that change Microsoft 365. "Arbitrary workflow execution" is not a supported use.
- Use TenantOps as the only scheduler of a bound workflow. Do not also add a Schedule trigger in n8n.

## Operator setup

### 1. Allow the n8n address (host configuration)

In `.env` on the TenantOps host, then recreate web and worker:

| Setting                      | Use                                                                                                                                   |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `AUTOMATION_ALLOWED_ORIGINS` | Comma-separated `https://` origins on the internet, for example `https://n8n.example.com`. They must resolve to public addresses      |
| `AUTOMATION_PRIVATE_ORIGINS` | Origins on a trusted internal network, for example `http://10.0.0.20:5678`. Only these may resolve to private addresses or use `http` |

Origins are scheme, host and port only. TenantOps re-checks the allowlist and the resolved address on every request (protection against DNS rebinding), never follows redirects and verifies TLS certificates. No other URL can be used: run requests cannot supply one.

### 2. Prepare the workflow in n8n

1. Import `docs/examples/n8n/tenantops-findings-summary.workflow.json` (Workflows > Import from file) or build the same three nodes.
2. **Webhook** node: HTTP Method `POST`, Path `tenantops-findings-summary`, Authentication **Header Auth**, Respond **Using 'Respond to Webhook' Node**.
3. Create a Header Auth credential (Credentials > New > Header Auth): **Name** `X-TenantOps-Token`, **Value** a long random value used only for TenantOps. Select it on the Webhook node.
4. Keep the **Respond to Webhook** node ("Respond With: JSON") at the end. Do not use "Respond: Immediately".
5. Publish (activate) the workflow. n8n registers the production URL only for published workflows; the test URL (`webhook-test`) is not accepted by TenantOps.
6. Optional: the Webhook node's "IP(s) Allowlist" can be set to the TenantOps host address.

### 3. Add the connection in TenantOps

Workspace > Automations > Connections > "Add connection" (administrators, strong reauthentication).

| Field                     | Example                     | Notes                                                       |
| ------------------------- | --------------------------- | ----------------------------------------------------------- |
| Name                      | `n8n (internal)`            |                                                             |
| n8n address (origin)      | `https://n8n.example.com`   | Must be on the allowlist                                    |
| Production webhook prefix | `webhook`                   | n8n default (`N8N_ENDPOINT_WEBHOOK`); test prefixes refused |
| Health path               | `healthz`                   | n8n default (`N8N_ENDPOINT_HEALTH`)                         |
| Header name, Header value | `X-TenantOps-Token`, secret | The value is stored encrypted and never shown again         |

Press **Check reachability**. It sends `GET <origin>/healthz` without the secret and runs no workflow. "reachable" proves DNS, TLS and that n8n answers; it does not prove the credential. Audit: `automation.connection_save`, `automation.connection_test`.

### 4. Bind the workflow

Workflows > "Add workflow binding":

| Field               | Notes                                                                                                                                                                         |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Result type         | Report, Findings summary or Creates tasks                                                                                                                                     |
| Webhook path        | The Webhook node's Path, without the prefix                                                                                                                                   |
| TenantOps context   | None, open findings summary or license summary, read with the initiator's capabilities and sanitized by the workspace data policy                                             |
| Timeout             | 5 to 300 seconds. n8n Cloud closes requests after about 100 seconds                                                                                                           |
| Idempotent          | Tick only if the workflow is safe to receive twice; allows one retry when nothing reached n8n                                                                                 |
| Typed inputs (JSON) | For example `[{"name":"period","label":"Period","type":"enum","required":true,"options":["week","month"]}]`. Types: string, number, boolean, enum. Unknown inputs are refused |
| Schedule            | Optional, off by default. Every N hours, or daily at a time in the workspace time zone                                                                                        |

New bindings start **Paused**. Use **Test run** first (sends `"test": true`; the workflow still runs), then **Activate**. The administrator who saves a binding becomes its owner; scheduled runs use the owner's current authority.

## Running

1. Workflows > **Run** (active bindings) or **Test run** (paused or active). Fill in the typed inputs and submit. The request key is fixed per dialog, so a double click cannot start two runs.
2. "Run queued. Correlation ID ...". Run history refreshes while runs are in progress.
3. Only one run per binding is active at a time, and at most 3 per workspace.

Audit: `automation.run_requested`, `automation.run_finished` (state, HTTP status, error code, correlation ID; never payloads), `automation.run_acknowledged`.

## Run states

| State         | Meaning                                                                                                                                                                                                               | What to do                                                                                             |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Queued        | Waiting for the worker                                                                                                                                                                                                | Cancel stops it before anything is sent                                                                |
| Sent, waiting | The request is on its way or n8n is working                                                                                                                                                                           | Cancel stops waiting only; n8n may still finish                                                        |
| Completed     | n8n answered with the contract and the result passed validation                                                                                                                                                       |                                                                                                        |
| Failed        | Not delivered (connection or TLS failed, nothing sent), webhook not found (404, not published or wrong path), n8n reported an error (500, the workflow may have run partly) or the workflow reported `failed`         | Read the error code; fix and run again deliberately                                                    |
| Refused       | Not sent: binding paused or disabled, connection disabled or without secret, origin no longer allowed, initiator disabled or without `automations.run`, or n8n rejected the credential or IP (401, 403)               | Fix access or configuration                                                                            |
| Uncertain     | Sent, but no completion evidence: "Workflow got started", a generic answer without the contract, a timeout, an oversized answer, a run ID mismatch, local cancellation after sending, or a worker restart mid-request | Find the n8n execution by correlation ID, then **Acknowledge**. TenantOps never retries uncertain runs |
| Cancelled     | Cancelled before anything was sent                                                                                                                                                                                    |                                                                                                        |

Retries: only when the connection failed before anything was sent **and** the binding is marked idempotent, at most once. A timeout is never retried.

## Schedules

- Off by default; runs only while the binding is Active. Bindings with required inputs cannot be scheduled.
- The worker checks about every 5 minutes. A slot missed by more than 15 minutes (for example the worker was down) is **skipped**, not caught up, and logged as `automation_schedule_slot_skipped`.
- Daily times use the workspace time zone. A time that does not exist on a spring-forward day runs one hour later; a time that occurs twice on a fall-back day runs at the first occurrence.
- Each slot can dispatch only once (idempotency key per slot), even with several workers.
- At dispatch TenantOps re-checks the owner: disabled accounts, removed memberships or a removed `automations.run` capability refuse the run.

## Pause, disable and revoke

- **Pause**: stops manual runs and schedules; test runs remain possible.
- **Disable**: stops everything, including test runs.
- **Revoke the credential**: change the Header Auth value in n8n, then enter the new value in the connection (or turn the connection off). Old values stop working immediately on the n8n side.
- Remove `automations.run` from a member to stop their runs; their queued runs are refused at dispatch.

## Data disclosure and retention

- n8n receives the run request: typed inputs and, if selected, a sanitized summary. Under the default data policy names, addresses, URLs and identifiers are pseudonyms that change on every run; they are not stable identifiers.
- What n8n does with the data is governed by n8n and the workflow, not by TenantOps.
- Run history (inputs and bounded results) is kept in PostgreSQL without automatic deletion in this release and is part of database backups. The connection secret is encrypted with the key ring; restoring it needs the same key ring.

## Troubleshooting

| Symptom or error code                                      | Cause                                                                                              |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| "not on the operator allowlist"                            | Origin missing from `AUTOMATION_ALLOWED_ORIGINS` or `AUTOMATION_PRIVATE_ORIGINS`                   |
| Check reachability: `resolved_private_address`             | A public origin resolved to a private address. Use `AUTOMATION_PRIVATE_ORIGINS` for internal hosts |
| Check reachability: `tls_failed`                           | Untrusted or expired certificate                                                                   |
| `webhook_not_found`                                        | Workflow not published, wrong path or prefix                                                       |
| `n8n_rejected_request` (401/403)                           | Header name or value wrong, or the Webhook node's IP allowlist blocks TenantOps                    |
| `no_completion_evidence`                                   | The workflow does not end in the Respond node with the contract, or uses "Respond: Immediately"    |
| `timeout`                                                  | Workflow slower than the binding timeout; check n8n before running again                           |
| `result_invalid`                                           | The answer does not match the result type (see the contract)                                       |
| `tasks_missing_capability...`                              | The initiator lacks `tasks.manage` in this workspace                                               |
| `authority_actor_disabled`, `authority_membership_removed` | Owner or initiator lost access before dispatch                                                     |

## Limitations

- One transport (authenticated webhook). n8n MCP tools are not supported as a TenantOps target.
- TenantOps cannot query n8n executions to reconcile uncertain runs automatically; that needs a person with access to n8n.
- No real n8n instance was used for testing. The example workflow file was not imported into n8n.
