# n8n example workflow and contract

Reviewed 21 November 2026. Synthetic, read-only example for the TenantOps automation contract `tenantops.automation.v1`. Setup steps are in the [Automations guide](../../guides/automations.md).

## Files

| File                                       | Purpose                                                                                                                                                                |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tenantops-findings-summary.workflow.json` | Importable workflow: Webhook (Header Auth, respond using the Respond node), Code, Respond to Webhook. Inactive, no credentials, no schedule trigger, no outbound calls |
| `fixtures/request.json`                    | What TenantOps sends for a findings-summary binding                                                                                                                    |
| `fixtures/response-completed.json`         | Completed report answer                                                                                                                                                |
| `fixtures/response-tasks.json`             | Completed answer for a "Creates tasks" binding                                                                                                                         |
| `fixtures/response-failed.json`            | A workflow that reports its own failure                                                                                                                                |

Verification: `tests/unit/n8n-example.test.ts` checks the fixtures against the schemas TenantOps enforces (`src/server/automation/contract.ts`), checks that the workflow is inactive, secret-free and webhook-only, and runs the Code node's JavaScript against the request fixture. The workflow file has **not** been imported into a running n8n instance; node type versions follow the n8n documentation for the current stable release (2.48.7) and may need the importer's automatic upgrade on other versions.

## Request (TenantOps to n8n)

`POST <origin>/<webhook prefix>/<webhook path>`, JSON body:

| Field           | Type                  | Notes                                                                  |
| --------------- | --------------------- | ---------------------------------------------------------------------- |
| `contract`      | string                | Always `tenantops.automation.v1`                                       |
| `runId`         | UUID                  | Must be echoed in the answer                                           |
| `correlationId` | UUID                  | Shown in TenantOps run history; log it in n8n for tracing              |
| `binding`       | `{ name, kind }`      | `kind` is `report`, `findings_summary` or `tasks`                      |
| `trigger`       | string                | `manual`, `test` or `schedule`                                         |
| `test`          | boolean               | True for test runs. The workflow decides what that means               |
| `input`         | object                | Only the binding's typed fields, validated by TenantOps                |
| `context`       | array, object or null | Optional sanitized findings or license summary (workspace data policy) |

Headers: the configured Header Auth name with its secret value, `X-TenantOps-Run-Id`, `X-TenantOps-Correlation-Id` and `Idempotency-Key`. n8n does not deduplicate on its own; a workflow that must be idempotent should record and check `Idempotency-Key`.

## Answer (n8n to TenantOps)

Through a **Respond to Webhook** node, "Respond With: JSON", HTTP 200:

```json
{
  "contract": "tenantops.automation.v1",
  "runId": "<same runId>",
  "status": "completed",
  "result": { "summary": "...", "items": [{ "title": "..." }] }
}
```

- Report and findings-summary bindings: `result.summary` (up to 4000 characters) and optional `result.items` (up to 50, each `title` and optional `detail`).
- Task bindings: `result.tasks` (up to 10, each `title`, optional `notes`, `priority` low, normal, high or urgent). TenantOps creates private tasks for the person who started the run, with that person's own `tasks.manage`.
- A workflow can report a failure: `"status": "failed", "error": { "code": "..." }`.
- Responses are limited to 64 KiB.

Anything else is not completion evidence. In particular "Respond: Immediately" returns `Workflow got started`, and a workflow that finishes without reaching the Respond node returns a generic 200; both leave the TenantOps run **uncertain**.
