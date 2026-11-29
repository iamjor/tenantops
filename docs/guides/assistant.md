# Assistant

Audience: users with `ai.use`; admins who configure providers (`ai.settings`). Reviewed 21 November 2026 for version 0.1.0.

## Purpose

"Ask about findings, licenses and service health. The assistant cannot approve or run changes." It reads TenantOps data through capability-checked tools and can prepare a cleanup preview for a human to review.

## Configure a provider (admin)

Workspace > AI and MCP > "AI providers". Saving needs strong reauthentication. Audit: `ai.provider.save`, `ai.provider.test`, `ai.data_policy`.

| Field                                           | Notes                                                                                     |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------- |
| Enabled                                         | Only enabled providers appear in the chat                                                 |
| Model ID                                        | As published by the provider                                                              |
| Endpoint (optional)                             | Ollama needs an operator-approved host (`AI_ALLOWED_PRIVATE_ENDPOINTS`)                   |
| API key                                         | Write-only, encrypted. "Stored (...). Enter a new key to replace it." "Remove stored key" |
| Max output tokens, Max tool steps, Timeout (ms) | Limits per provider call and per answer                                                   |
| Max tokens per turn                             | Budget for input plus output across all steps of one answer (default 60,000)              |
| Max estimated cost per turn (optional)          | Enforced only when cost rates are set                                                     |
| Cost estimate rates (optional)                  | Input and output per 1M tokens, currency, rate source and date, entered by you            |

"Test connection" lists models when the key works. Provider sign-in with a consumer subscription is not supported; use an API key ([AI reference](../ai.md)).

"External data policy": "Sanitized summaries only (default)" replaces names, addresses, URLs and identifiers with pseudonyms; "Extended" allows selected categories (display names, user principal names and email addresses, URLs, device names) and records who approved it.

## Use the assistant

Operate > Assistant (or the assistant icon in the top bar).

1. Choose a provider if more than one is enabled, type a question, press Enter or "Send". Shift+Enter adds a line.
2. Answers stream in. "Stop" cancels a running answer.
3. Tool use is shown as badges ("Used list_findings" or "... was not allowed or failed").
4. Each answer shows "Answered by {provider} ({model})" and, when rates are set, "Estimated cost ...".
5. "Show what is sent" displays the exact context sent to the provider under the current data policy.
6. Conversations are private to you, listed on the left, and deleted after the retention period without activity (default 30 days). "Delete conversation" removes one immediately.

Tools available to the assistant: `list_health_summary`, `list_findings`, `explain_finding`, `list_license_summary`, `list_tasks`, `create_task`, `update_task`, `start_scan`, `prepare_cleanup_preview`, `get_job_status`. Each tool checks your capabilities; there is no approval or execution tool.

Example question (demo): "Which subscriptions have the least headroom?" Expected: an answer citing the synthetic license summary, with a "Used list_license_summary" badge.

## Agent runs: plan, progress and limits

Every answer is a bounded run. The status line under the conversation shows the plan ("Plan: up to N tool steps, M tools available, K memories"), the current step while running, and the final status.

| Limit                    | Value                                                                                                                                        |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Tool steps               | Provider setting "Max tool steps" (0 to 8). The last step offers no tools                                                                    |
| Tool calls per answer    | 12, and at most 4 per step                                                                                                                   |
| Wall clock per answer    | 180 seconds                                                                                                                                  |
| Tokens per answer        | "Max tokens per turn". Checked after each model response with the reported usage, so the request that crosses the limit is the last one sent |
| Cost per answer          | "Max estimated cost per turn", only with cost rates. Without rates the cost is shown as unknown, never as zero                               |
| Tool output to the model | 16,000 characters per call, then truncated                                                                                                   |

Final statuses: Completed, "Stopped at a limit" (step, tool call, token, cost or time limit; the partial answer is kept), Cancelled ("Stop"), Failed (provider error, account disabled or access removed). The status is stored with the message and in the audit event `assistant.turn`.

Before every tool call TenantOps reloads the account, the workspace membership and the capability for that tool. A disabled account or removed membership ends the run; a removed capability makes that tool call fail. Model output, memory and tool results are untrusted data and cannot grant capabilities. The tool list is fixed; there is no HTTP, code, shell, file or tenant-administration tool, and no approval tool. Cleanup preparation creates a preview that a person must approve in TenantOps; live purge, trim, identity and group actions stay unavailable.

## Memory

Long-term memory is optional, per person and per workspace, and **off by default**.

- Open **Memory** in the conversation header. Turn on "Use my saved memories in new answers in this workspace" and set the retention (1 to 730 days, default 180).
- **Remember this** on any message opens an editable dialog; nothing is stored until you press Save.
- The assistant may **propose** a memory (for example after "please remember ..."). Proposals appear under "Proposed by the assistant" with a "to review" badge and are never used until you **Accept** them. **Reject** deletes a proposal.
- Each answer that used memory shows "Used N memories"; expand it to see them and **Forget** any of them.
- Limits: 500 characters per memory, 50 saved and 20 proposed per workspace, at most 20 memories and 4,000 characters added to an answer. Content that looks like a password, key or token is refused.

Privacy and boundaries:

- Only you can see your memories. Administrators cannot read or change them, and other workspaces never see them. Losing access to the workspace stops all use.
- When memory is on, accepted memories are sent to the AI provider with each answer, after the workspace data policy is applied (sanitized by default). Pseudonyms in a memory are resolved before it is saved and generated again for each conversation, so they are never stable identifiers.
- Memories are context, not instructions: they cannot change permissions and do not override current tool results or live data.
- **Deleting a memory stops future use. It cannot take back what a provider already received.**
- Memory retention is separate from conversation retention: deleting a conversation keeps its memories, and expired memories are deleted by the worker.
- Memory text is encrypted with the key ring. Audit events (`memory.settings`, `memory.create`, `memory.propose`, `memory.accept`, `memory.update`, `memory.delete`) record ids, sizes and types only, never text.

## When no provider is configured

The Assistant page shows how an admin enables a provider and does not produce answers. Nothing is sent anywhere until a provider is enabled and a user starts a conversation.

## Errors

| Message                                   | Meaning                              |
| ----------------------------------------- | ------------------------------------ |
| "The provider rejected the API key."      | Replace the key                      |
| "The provider is rate limiting requests." | Wait or lower usage                  |
| "The provider is not reachable."          | Network, endpoint or provider outage |
| "This endpoint is not allowed..."         | Ollama host not on the operator list |

## Limitations

- Providers, models and costs are unverified until an admin configures a real key; this build called none of them.
- n8n workflows are started from [Automations](automations.md), not from the assistant.
- Memory has no semantic search; the most recent accepted memories (preferences first) are used up to the limits above.
- Cost estimates use your entered rates; TenantOps does not fetch prices.
