# AI assistant

The assistant is optional, off by default and configured per workspace by an admin with strong reauthentication. It is a read and preparation aid. It cannot approve or execute tenant changes.

## Providers and authentication support

| Provider   | API key | Sign-in with account | Notes                                                                                      |
| ---------- | ------- | -------------------- | ------------------------------------------------------------------------------------------ |
| Anthropic  | Yes     | Not available        | Claude API key from the Claude Console. A Claude.ai subscription does not grant API access |
| OpenAI     | Yes     | Not available        | Platform API key. A ChatGPT subscription does not grant API access                         |
| OpenRouter | Yes     | Not available        | OpenRouter offers OAuth PKCE for user keys; not implemented in this release                |
| Gemini     | Yes     | Not available        | Google AI Studio key. Vertex AI service accounts are not supported in this release         |
| Ollama     | No key  | Not applicable       | Host must be listed in `AI_ALLOWED_PRIVATE_ENDPOINTS`                                      |
| test       | No      | Not applicable       | Deterministic provider, only with `TENANTOPS_ENABLE_TEST_PROVIDER=true` (tests)            |

Source of truth: `AUTH_SUPPORT` in `src/server/ai/settings.ts`. None of the real providers was called by this build. Provider behavior, models and costs are unverified until an admin configures a key.

## Key handling

- Keys are write-only. They are encrypted with the key ring (AES-256-GCM, bound to the row) and never returned to the browser, logs, chats or MCP.
- Only `https` vendor endpoints are allowed by default. Custom base URLs must match the operator host list. Redirects are refused.
- Optional cost rates are entered by the admin with a source and date. TenantOps does not fetch prices.

## Data policy

| Mode                | What the provider receives                                                                                                                                                                |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| sanitized (default) | Aggregates and pseudonyms. Email addresses, UPNs, display names and IDs are replaced with stable per-chat pseudonyms (HMAC with a per-chat salt). The UI reverses them for the owner only |
| detailed            | Item names for tenant objects, still without secrets, tokens, certificate data or private tasks of others                                                                                 |

Tool output is wrapped as untrusted data, and the system prompt instructs the model not to follow instructions found in it.

## Tools

Fixed registry in `src/server/ai/tools.ts`: list_health_summary, list_findings, explain_finding, list_license_summary, list_tasks, create_task, update_task, start_scan (read-only jobs), prepare_cleanup_preview, get_job_status. No approve, execute, settings or secret tool exists. Each tool checks the human user's current capability. Every call is audited with actor type `assistant`.

## Retention

Chats are private to their owner and deleted after the workspace retention period (default 30 days of inactivity).
