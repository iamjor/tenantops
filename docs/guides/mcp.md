# MCP clients

Audience: users with `mcp.admin`. Reviewed 21 November 2026 for version 0.1.0.

## Purpose

Let a manually configured MCP client (for example a desktop assistant that supports remote servers with custom headers) call a fixed set of TenantOps tools for one workspace.

## Create a token

1. Workspace > AI and MCP > "MCP clients". Confirm your identity if asked.
2. Enter "Client name", tick "Allowed tools", set "Expires in (days)" (1 to 365), press "Create token".
3. "Copy this token now. It is shown only once." The token starts with `tok_mcp_`.
4. Configure the client with the endpoint shown on the page (`https://<app-host>/api/mcp/<workspaceId>`) and the header `Authorization: Bearer <token>`.

Revoke with "Revoke"; the list shows "Last used". Audit: `mcp.client.create`, `mcp.client.revoke`, and `mcp.tool` per call.

## What a token can do

- Effective tools are the intersection of the token's tools and the token owner's current capabilities. If your capability is removed, the tool stops working.
- Tools: `list_health_summary`, `list_findings`, `explain_finding`, `list_license_summary`, `list_tasks`, `create_task`, `update_task`, `start_scan`, `prepare_cleanup_preview`, `get_job_status`. A preview created through MCP must be approved by a person in the UI.
- Results follow the workspace data policy (sanitized by default). Rate limit: 120 requests per minute per client.

The full contract and a tested client example are in the [HTTP API and MCP reference](../api-mcp.md).

## Not available

"OAuth sign-in for MCP clients is not available in this release. Use a scoped access token." Clients that only support OAuth discovery cannot connect.

MCP is the inbound direction (clients call TenantOps) and is not a scheduler. To start n8n workflows from TenantOps, use the outbound [Automations](automations.md) integration instead. Do not give an n8n workflow a TenantOps MCP token as a second way to schedule the same work.

## Troubleshooting

| Symptom      | Cause                                                         |
| ------------ | ------------------------------------------------------------- |
| 401          | Token expired, revoked, mistyped, or sent in the query string |
| Tool missing | Not selected for the token, or the owner lacks the capability |
| 429          | Rate limit reached                                            |
