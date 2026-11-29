# HTTP API and MCP endpoint

## HTTP API conventions

The JSON API under `/api` serves the TenantOps UI. It is not a public, versioned API in v0.1.0.

- Authentication: session cookie. There are no API keys for the HTTP API.
- State-changing requests (POST, PUT, PATCH, DELETE) must come from the same origin (`Origin` or `Sec-Fetch-Site`). Cross-origin writes get 403.
- Bodies are JSON with size limits, validated with zod. Unknown fields are rejected on strict schemas.
- Optimistic concurrency: editable records carry `version`, and a stale version returns 409.
- Errors: `{ "error": { "code", "reason", "details" }, "correlationId" }`. Unknown or foreign IDs return 404. Internal errors return only the correlation ID, which is also logged.
- Responses carry `Cache-Control: private, no-store`.
- Health: `GET /api/health` (liveness, no data) and `GET /api/ready` (database reachable and key ring loadable).

Route groups: `/api/auth/*` sign-in, MFA, reset, invitations, SSO. `/api/account/*` own profile, password, MFA, sessions, preferences. `/api/admin/*` users, invitations, role mappings, workspaces, branding (footer text, organization logo upload and reset). `/api/branding/{logo,logo-dark,icon}` public, read-only organization logo delivery. `/api/docs/search?q=` documentation search for signed-in users (audience-filtered). `/api/w/<workspaceId>/ai/memory` the caller's own memory (list, add, settings, edit, delete); never another user's. `/api/w/<workspaceId>/automations` overview, connections (save, read-only test), bindings (save, status, run), runs (cancel, acknowledge); no endpoint accepts a URL to call. `/api/w/<workspaceId>/*` workspace data: inventory and export, findings, tasks, jobs (with SSE events), previews and approvals, connection, capabilities, settings, protected targets, exceptions, entitlements, AI, MCP clients, audit, search.

## MCP endpoint

| Item       | Value                                                                                                    |
| ---------- | -------------------------------------------------------------------------------------------------------- |
| URL        | `https://<app-host>/api/mcp/<workspaceId>`                                                               |
| Transport  | Streamable HTTP, stateless, JSON responses (no server sessions)                                          |
| Auth       | `Authorization: Bearer <TenantOps scoped token>` only. Tokens in the query string are rejected           |
| Metadata   | None. No OAuth discovery metadata is published; 401 responses carry `WWW-Authenticate: Bearer realm=...` |
| Rate limit | 120 requests per minute per client                                                                       |
| Host check | DNS rebinding protection; the Host header must match `APP_BASE_URL`                                      |

### Token modes

1. **TenantOps MCP tokens (the only mode).** A user with the `mcp.admin` capability creates a client in Integrations with strong reauthentication, chooses tools and an expiry (1 to 365 days), and copies the `tok_mcp_...` token once. TenantOps stores only a SHA-256 hash. Tokens are bound to one workspace and to the creating user. Revocation, expiry, or disabling or demoting that user ends access immediately. This is a limited, manually configured mode; it does not provide OAuth client interoperability.
2. **OAuth resource server: not available.** OAuth bearer tokens (JWTs) are rejected with 401, even when well formed and signed. The earlier untested implementation had no client allowlist and no per-client grants, so it was removed for v0.1.0. Any `MCP_OAUTH_*` setting is a startup configuration error. Re-adding OAuth needs a separate, tested design with a client allowlist and per-client tool grants.

Effective tools are the intersection of the token's tools and the user's current capabilities. Tool results follow the workspace AI data policy (sanitized by default).

### Tools

list_health_summary, list_findings, explain_finding, list_license_summary, list_tasks, create_task, update_task, start_scan, prepare_cleanup_preview, get_job_status. There is no approval or execution tool. A preview created through MCP must be approved by a human in TenantOps.

### Client example

This is the same call sequence the end-to-end test `tests/e2e/05-integrations.spec.ts` runs against a local server with `@modelcontextprotocol/sdk` 1.32.2:

```ts
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const url = new URL("https://tenantops.example.com/api/mcp/<workspaceId>");
const client = new Client({ name: "my-client", version: "1.0.0" });
await client.connect(
  new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { Authorization: `Bearer ${process.env.TENANTOPS_MCP_TOKEN}` } },
  }),
);
console.log((await client.listTools()).tools.map((t) => t.name));
console.log(await client.callTool({ name: "list_health_summary", arguments: {} }));
await client.close();
```

For desktop clients that accept a remote server with custom headers, configure the URL and the `Authorization` header. Clients that only support OAuth discovery cannot connect in this release.
