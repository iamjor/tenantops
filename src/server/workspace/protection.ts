import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "../db/client";
import { notFound } from "../errors";
import { audit } from "../audit/audit";
import { requirePrivileged, requireWorkspaceCap, type Actor } from "../rbac/access";

/** Protected targets: identities/groups that identity, group and license writes must never touch. */
const input = z
  .object({
    targetType: z.enum(["user", "group"]),
    externalId: z.uuid(),
    label: z.string().trim().min(1).max(200),
    reason: z.string().trim().min(1).max(300),
  })
  .strict();

export async function listProtected(actor: Actor, workspaceId: string) {
  await requireWorkspaceCap(actor, workspaceId, "tenant.read");
  return db()
    .select()
    .from(schema.protectedTargets)
    .where(eq(schema.protectedTargets.workspaceId, workspaceId));
}

export async function addProtected(actor: Actor, workspaceId: string, raw: unknown) {
  const v = input.parse(raw);
  await requirePrivileged(actor, workspaceId, "identity.act");
  const [conn] = await db()
    .select({ id: schema.tenantConnections.id })
    .from(schema.tenantConnections)
    .where(eq(schema.tenantConnections.workspaceId, workspaceId))
    .limit(1);
  if (!conn) throw notFound();
  const uid = actor.kind === "user" ? actor.user.id : null;
  const [r] = await db()
    .insert(schema.protectedTargets)
    .values({ ...v, workspaceId, connectionId: conn.id, createdBy: uid! })
    .onConflictDoNothing()
    .returning();
  await audit({
    actorType: "user",
    actorUserId: uid,
    workspaceId,
    action: "protected_target.add",
    targetType: v.targetType,
    targetId: v.externalId,
    result: "success",
  });
  return r ?? null;
}

/** Removing a protection is itself a privileged, audited action. */
export async function removeProtected(actor: Actor, workspaceId: string, id: string) {
  await requirePrivileged(actor, workspaceId, "identity.act");
  const rows = await db()
    .delete(schema.protectedTargets)
    .where(and(eq(schema.protectedTargets.id, id), eq(schema.protectedTargets.workspaceId, workspaceId)))
    .returning();
  if (!rows.length) throw notFound();
  await audit({
    actorType: "user",
    actorUserId: actor.kind === "user" ? actor.user.id : null,
    workspaceId,
    action: "protected_target.remove",
    targetType: rows[0]!.targetType,
    targetId: rows[0]!.externalId,
    result: "success",
  });
}

const exceptionInput = z
  .object({
    externalId: z.uuid(),
    reason: z.string().trim().min(1).max(300),
    expiresAt: z.iso.datetime().nullish(),
  })
  .strict();

/** Approved exceptions for the inactive-license review (shared, resource or service accounts). */
export async function addReviewException(actor: Actor, workspaceId: string, raw: unknown) {
  const v = exceptionInput.parse(raw);
  await requireWorkspaceCap(actor, workspaceId, "licenses.change");
  const [conn] = await db()
    .select({ id: schema.tenantConnections.id })
    .from(schema.tenantConnections)
    .where(eq(schema.tenantConnections.workspaceId, workspaceId))
    .limit(1);
  if (!conn) throw notFound();
  const uid = actor.kind === "system" ? null : actor.user.id;
  await db()
    .insert(schema.reviewExceptions)
    .values({
      workspaceId,
      connectionId: conn.id,
      kind: "inactive_user",
      externalId: v.externalId,
      reason: v.reason,
      expiresAt: v.expiresAt ? new Date(v.expiresAt) : null,
      createdBy: uid!,
    })
    .onConflictDoUpdate({
      target: [
        schema.reviewExceptions.connectionId,
        schema.reviewExceptions.kind,
        schema.reviewExceptions.externalId,
      ],
      set: { reason: v.reason, expiresAt: v.expiresAt ? new Date(v.expiresAt) : null },
    });
  await db()
    .update(schema.findings)
    .set({ status: "resolved", resolvedAt: new Date() })
    .where(
      and(
        eq(schema.findings.connectionId, conn.id),
        eq(schema.findings.kind, "inactive_licensed_user"),
        eq(schema.findings.subjectExternalId, v.externalId),
      ),
    );
  await audit({
    actorType: "user",
    actorUserId: uid,
    workspaceId,
    action: "review_exception.add",
    targetType: "user",
    targetId: v.externalId,
    result: "success",
  });
}

export async function listReviewExceptions(actor: Actor, workspaceId: string) {
  await requireWorkspaceCap(actor, workspaceId, "tenant.read");
  return db()
    .select()
    .from(schema.reviewExceptions)
    .where(eq(schema.reviewExceptions.workspaceId, workspaceId));
}
