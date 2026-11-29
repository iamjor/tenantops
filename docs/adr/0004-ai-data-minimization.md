# ADR 0004: AI data minimization and human-only approval

Status: accepted (v0.1.0)

## Decision

- External AI context defaults to sanitized summaries. Tool results replace names, UPNs, emails, URLs, IPs, GUIDs and device names with stable per-chat pseudonyms (HMAC with a per-chat salt). The server resolves them only for display to the chat owner.
- An admin may switch to "extended" and allow named categories. The decision is stored with approver and timestamp, shown in the assistant, and audited.
- Tools are a fixed typed registry (`src/server/ai/tools.ts`) shared with MCP. They call the same domain services and authorization as the UI. There is no approval, execution, shell, HTTP, SQL or script tool. Tool output is wrapped as untrusted data.
- Assistant and MCP principals are filtered to a capability subset and can never satisfy `requirePrivileged`, which needs a human session with recent strong reauthentication.
- Providers use API keys stored as key-ring envelopes (or no key for an operator-approved Ollama host). No consumer-subscription sign-in is offered.
- Data is sent only when a user sends a message. Retention is configurable per workspace.
