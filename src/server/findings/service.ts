import { and, desc, eq, inArray, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "../db/client";
import { DomainError, notFound } from "../errors";
import { audit } from "../audit/audit";
import { requireWorkspaceCap, type Actor } from "../rbac/access";

export const findingQuery = z.object({
  module: z
    .enum([
      "overview",
      "licensing",
      "sharepoint",
      "intune",
      "entra",
      "groups",
      "exchange",
      "apps",
      "defender",
    ])
    .optional(),
  status: z.enum(["open", "acknowledged", "resolved", "active"]).default("active"),
  severity: z.enum(["info", "low", "medium", "high", "critical"]).optional(),
  kind: z.string().max(60).optional(),
  page: z.coerce.number().int().min(1).max(1000).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

/** Findings visible to the actor. Security-sensitive findings need tenant.security.read. */
export async function listFindings(actor: Actor, workspaceId: string, raw: unknown) {
  const q = findingQuery.parse(raw ?? {});
  const access = await requireWorkspaceCap(actor, workspaceId, "tenant.read");
  const where: SQL[] = [eq(schema.findings.workspaceId, workspaceId)];
  if (!access.capabilities.has("tenant.security.read"))
    where.push(eq(schema.findings.securitySensitive, false));
  if (q.module) where.push(eq(schema.findings.module, q.module));
  if (q.status === "active") where.push(inArray(schema.findings.status, ["open", "acknowledged"]));
  else where.push(eq(schema.findings.status, q.status));
  if (q.severity) where.push(eq(schema.findings.severity, q.severity));
  if (q.kind) where.push(eq(schema.findings.kind, q.kind));
  const sevOrder = sql`CASE ${schema.findings.severity} WHEN 'critical' THEN 0 WHEN 'high' THEN 1 WHEN 'medium' THEN 2 WHEN 'low' THEN 3 ELSE 4 END`;
  const rows = await db()
    .select()
    .from(schema.findings)
    .where(and(...where))
    .orderBy(sevOrder, desc(schema.findings.lastSeenAt))
    .limit(q.pageSize + 1)
    .offset((q.page - 1) * q.pageSize);
  return { items: rows.slice(0, q.pageSize), hasMore: rows.length > q.pageSize, page: q.page };
}

export async function findingCounts(actor: Actor, workspaceId: string) {
  const access = await requireWorkspaceCap(actor, workspaceId, "tenant.read");
  const where: SQL[] = [
    eq(schema.findings.workspaceId, workspaceId),
    inArray(schema.findings.status, ["open", "acknowledged"]),
  ];
  if (!access.capabilities.has("tenant.security.read"))
    where.push(eq(schema.findings.securitySensitive, false));
  const rows = await db()
    .select({
      module: schema.findings.module,
      severity: schema.findings.severity,
      n: sql<number>`count(*)::int`,
    })
    .from(schema.findings)
    .where(and(...where))
    .groupBy(schema.findings.module, schema.findings.severity);
  return rows;
}

export async function setFindingStatus(
  actor: Actor,
  workspaceId: string,
  findingId: string,
  status: "open" | "acknowledged",
) {
  const access = await requireWorkspaceCap(actor, workspaceId, "tenant.read");
  const [f] = await db()
    .select()
    .from(schema.findings)
    .where(and(eq(schema.findings.id, findingId), eq(schema.findings.workspaceId, workspaceId)))
    .limit(1);
  if (!f || (f.securitySensitive && !access.capabilities.has("tenant.security.read"))) throw notFound();
  if (f.status === "resolved")
    throw new DomainError("conflict", "finding_resolved", { reason: "finding_resolved" });
  await db().update(schema.findings).set({ status }).where(eq(schema.findings.id, findingId));
  await audit({
    actorType: actor.kind === "system" ? "system" : actor.kind,
    actorUserId: actor.kind === "system" ? null : actor.user.id,
    workspaceId,
    action: "finding.status",
    targetType: "finding",
    targetId: findingId,
    result: "success",
    detail: { status },
  });
}
