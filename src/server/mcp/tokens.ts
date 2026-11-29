import { and, eq, gt, isNull } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "../db/client";
import { DomainError, notFound } from "../errors";
import { audit } from "../audit/audit";
import { randomToken, sha256 } from "../auth/crypto-utils";
import { MCP_TOOL_CAPABILITIES, requirePrivileged, workspaceAccess, type Actor } from "../rbac/access";

/**
 * Scoped MCP access tokens ("manual client" mode). High-entropy, shown once, stored as SHA-256,
 * expiring, revocable, bound to one workspace, an explicit tool list and the creating human.
 * Every request re-checks the human's current status and capabilities.
 */

export const MCP_TOOLS = Object.keys(MCP_TOOL_CAPABILITIES);
const PREFIX = "tok_mcp_";

const createInput = z
  .object({
    name: z.string().trim().min(1).max(80),
    tools: z
      .array(z.enum(MCP_TOOLS as [string, ...string[]]))
      .min(1)
      .max(MCP_TOOLS.length),
    expiresInDays: z.number().int().min(1).max(365),
  })
  .strict();

export async function createMcpClient(actor: Actor, workspaceId: string, raw: unknown) {
  const input = createInput.parse(raw);
  await requirePrivileged(actor, workspaceId, "mcp.admin");
  if (actor.kind !== "user") throw new DomainError("forbidden");
  const secret = randomToken(32);
  const token = `${PREFIX}${secret}`;
  const [c] = await db()
    .insert(schema.mcpClients)
    .values({
      workspaceId,
      name: input.name,
      actingUserId: actor.user.id,
      tokenHash: sha256(token),
      tokenPrefix: token.slice(0, 14),
      tools: [...new Set(input.tools)].sort(),
      expiresAt: new Date(Date.now() + input.expiresInDays * 86_400_000),
      createdBy: actor.user.id,
    })
    .returning();
  await audit({
    actorType: "user",
    actorUserId: actor.user.id,
    workspaceId,
    action: "mcp.client.create",
    targetType: "mcp_client",
    targetId: c!.id,
    result: "success",
    detail: { tools: c!.tools, expiresAt: c!.expiresAt },
  });
  return { client: mcpView(c!), token };
}

export function mcpView(c: typeof schema.mcpClients.$inferSelect) {
  return {
    id: c.id,
    name: c.name,
    tokenPrefix: c.tokenPrefix,
    tools: c.tools,
    expiresAt: c.expiresAt,
    revokedAt: c.revokedAt,
    lastUsedAt: c.lastUsedAt,
    createdAt: c.createdAt,
  };
}

export async function listMcpClients(actor: Actor, workspaceId: string) {
  const access = await workspaceAccess(actor, workspaceId);
  if (!access.capabilities.has("mcp.admin"))
    throw new DomainError("forbidden", "missing_capability:mcp.admin");
  const rows = await db()
    .select()
    .from(schema.mcpClients)
    .where(eq(schema.mcpClients.workspaceId, workspaceId));
  return rows.map(mcpView);
}

export async function revokeMcpClient(actor: Actor, workspaceId: string, clientId: string) {
  await requirePrivileged(actor, workspaceId, "mcp.admin");
  const rows = await db()
    .update(schema.mcpClients)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(schema.mcpClients.id, clientId),
        eq(schema.mcpClients.workspaceId, workspaceId),
        isNull(schema.mcpClients.revokedAt),
      ),
    )
    .returning({ id: schema.mcpClients.id });
  if (!rows.length) throw notFound();
  await audit({
    actorType: "user",
    actorUserId: actor.kind === "user" ? actor.user.id : null,
    workspaceId,
    action: "mcp.client.revoke",
    targetType: "mcp_client",
    targetId: clientId,
    result: "success",
  });
}

/** Resolves a bearer token to an MCP actor for the given workspace, or null. */
export async function actorForMcpToken(
  token: string,
  workspaceId: string,
): Promise<Extract<Actor, { kind: "mcp" }> | null> {
  if (!token.startsWith(PREFIX) || token.length > 120) return null;
  const [row] = await db()
    .select({ c: schema.mcpClients, u: schema.users })
    .from(schema.mcpClients)
    .innerJoin(schema.users, eq(schema.users.id, schema.mcpClients.actingUserId))
    .where(
      and(
        eq(schema.mcpClients.tokenHash, sha256(token)),
        isNull(schema.mcpClients.revokedAt),
        gt(schema.mcpClients.expiresAt, new Date()),
      ),
    )
    .limit(1);
  if (!row || row.c.workspaceId !== workspaceId || row.u.status !== "active") return null;
  await db()
    .update(schema.mcpClients)
    .set({ lastUsedAt: new Date() })
    .where(eq(schema.mcpClients.id, row.c.id));
  return { kind: "mcp", user: row.u, clientId: row.c.id, tools: row.c.tools };
}
