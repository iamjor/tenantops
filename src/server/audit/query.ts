import { and, desc, eq, lt, type SQL } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "../db/client";
import { requireWorkspaceCap, type Actor } from "../rbac/access";

export const auditQuery = z.object({
  action: z.string().max(80).optional(),
  before: z.coerce.number().int().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

/** Workspace-scoped audit trail. Requires audit.read. Details are already redacted at write time. */
export async function listAudit(actor: Actor, workspaceId: string, raw: unknown) {
  const q = auditQuery.parse(raw ?? {});
  await requireWorkspaceCap(actor, workspaceId, "audit.read");
  const where: SQL[] = [eq(schema.auditEvents.workspaceId, workspaceId)];
  if (q.action) where.push(eq(schema.auditEvents.action, q.action));
  if (q.before) where.push(lt(schema.auditEvents.id, q.before));
  const rows = await db()
    .select({ e: schema.auditEvents, actorName: schema.users.displayName })
    .from(schema.auditEvents)
    .leftJoin(schema.users, eq(schema.users.id, schema.auditEvents.actorUserId))
    .where(and(...where))
    .orderBy(desc(schema.auditEvents.id))
    .limit(q.limit);
  return rows.map((r) => ({ ...r.e, actorName: r.actorName }));
}
