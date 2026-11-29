import { createHmac } from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { APP_NAME, APP_VERSION } from "@/lib/version";
import { config } from "../config";
import { audit } from "../audit/audit";
import { enforce } from "../ratelimit";
import { workspaceAccess, type Actor } from "../rbac/access";
import { invokeTool, toolByName, toolJsonSchema, type ToolDef } from "../ai/tools";
import { Pseudonymizer } from "../ai/sanitize";
import { actorForMcpToken } from "./tokens";
import { DomainError } from "../errors";
import { log } from "../log";

/**
 * Authenticated MCP endpoint (Streamable HTTP, stateless, JSON responses) at
 * /api/mcp/<workspaceId>. Authentication: scoped TenantOps MCP tokens only (manual client
 * configuration; limited mode). OAuth bearer tokens (JWTs) are rejected: OAuth resource-server
 * mode is not available in this release because it is untested and has no client allowlist or
 * per-client grants. No OAuth discovery metadata is published.
 * Upstream provider keys or Microsoft Graph tokens are never accepted as TenantOps tokens.
 */

export function resourceUrl(workspaceId: string): string {
  return `${config().baseOrigin}/api/mcp/${workspaceId}`;
}

function unauthorized(error = "invalid_token"): Response {
  return new Response(
    JSON.stringify({ error, error_description: "A TenantOps scoped MCP token is required." }),
    {
      status: 401,
      headers: {
        "Content-Type": "application/json",
        "WWW-Authenticate": `Bearer realm="${APP_NAME} MCP", error="${error}"`,
        "Cache-Control": "no-store",
      },
    },
  );
}

function buildServer(actor: Extract<Actor, { kind: "mcp" }>, workspaceId: string, tools: ToolDef[]): Server {
  const server = new Server(
    { name: "tenantops", title: `${APP_NAME} MCP`, version: APP_VERSION },
    {
      capabilities: { tools: {} },
      instructions:
        "Read TenantOps findings, health and license summaries, manage tasks, start read-only scans and prepare cleanup previews. Approval and execution of tenant changes are only possible by a human in TenantOps.",
    },
  );
  const allowed = new Set(tools.map((t) => t.name));
  // MCP clients are external AI systems: the workspace data policy applies with a stable per-client salt.
  const salt = createHmac("sha256", config().baseOrigin).update(`mcp:${actor.clientId}`).digest("hex");
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: tools.map((t) => ({
      name: t.name,
      title: t.title,
      description: t.description,
      inputSchema: toolJsonSchema(t) as { type: "object"; properties?: Record<string, object> },
      annotations: { readOnlyHint: !t.mutating, destructiveHint: false },
    })),
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const access = await workspaceAccess(actor, workspaceId);
    const pseudo = new Pseudonymizer(salt, access.workspace.settings.aiDataPolicy ?? { mode: "sanitized" });
    const r = await invokeTool(
      { actor, workspaceId, pseudo },
      req.params.name,
      req.params.arguments ?? {},
      allowed,
    );
    await audit({
      actorType: "mcp",
      actorUserId: actor.user.id,
      mcpClientId: actor.clientId,
      workspaceId,
      action: "mcp.tool",
      targetType: "tool",
      targetId: req.params.name,
      result: r.ok ? "success" : "denied",
      detail: { error: r.ok ? undefined : r.error, client: actor.clientId },
    });
    if (!r.ok)
      return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: r.error }) }] };
    return {
      content: [{ type: "text", text: JSON.stringify(r.result) }],
      structuredContent: { result: r.result as Record<string, unknown> },
    };
  });
  return server;
}

/** Handles one MCP HTTP request (POST/GET/DELETE) for a workspace. */
export async function handleMcp(req: Request, workspaceId: string): Promise<Response> {
  if (!/^[0-9a-f-]{36}$/i.test(workspaceId)) return new Response("Not found", { status: 404 });
  const url = new URL(req.url);
  if (url.searchParams.has("access_token") || url.searchParams.has("token"))
    return unauthorized("invalid_request");
  const auth = req.headers.get("authorization") ?? "";
  const m = /^Bearer ([A-Za-z0-9._~+/=-]{20,4096})$/.exec(auth);
  if (!m) return unauthorized();
  // Only scoped TenantOps tokens are accepted; JWTs and any other bearer format are rejected.
  const actor = await actorForMcpToken(m[1]!, workspaceId);
  if (!actor) return unauthorized();
  try {
    await enforce(`mcp:${actor.clientId}`, 120, 60);
    const access = await workspaceAccess(actor, workspaceId);
    const tools = actor.tools
      .map((n) => toolByName(n))
      .filter((t): t is ToolDef => Boolean(t) && access.capabilities.has(t!.capability));
    const server = buildServer(actor, workspaceId, tools);
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
      enableDnsRebindingProtection: true,
      allowedHosts: [new URL(config().baseOrigin).host],
    });
    await server.connect(transport);
    const res = await transport.handleRequest(req, {
      authInfo: { token: "[redacted]", clientId: actor.clientId, scopes: actor.tools },
    });
    void server.close();
    return res;
  } catch (e) {
    if (e instanceof DomainError && (e.code === "not_found" || e.code === "unauthenticated"))
      return unauthorized();
    if (e instanceof DomainError && e.code === "rate_limited")
      return new Response(JSON.stringify({ error: "rate_limited" }), {
        status: 429,
        headers: { "Retry-After": "60" },
      });
    log("error", "mcp_error", { error: e instanceof Error ? e.name : "unknown" });
    return new Response(JSON.stringify({ error: "server_error" }), { status: 500 });
  }
}
