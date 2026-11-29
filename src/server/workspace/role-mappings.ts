import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "../db/client";
import { notFound } from "../errors";
import { audit } from "../audit/audit";
import { sanitizeCapabilities } from "../rbac/capabilities";
import { requirePrivilegedAdmin, type Actor } from "../rbac/access";

/** Explicit Entra app-role -> workspace capabilities. Never grants the platform admin role. */
const input = z
  .object({
    workspaceId: z.uuid(),
    appRoleValue: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .regex(/^[A-Za-z0-9._-]+$/),
    capabilities: z.array(z.string()).max(30),
  })
  .strict();

export async function listRoleMappings(actor: Actor) {
  requirePrivilegedAdmin(actor);
  return db().select().from(schema.entraRoleMappings);
}

export async function addRoleMapping(actor: Actor, raw: unknown) {
  const v = input.parse(raw);
  requirePrivilegedAdmin(actor);
  const [r] = await db()
    .insert(schema.entraRoleMappings)
    .values({
      workspaceId: v.workspaceId,
      appRoleValue: v.appRoleValue,
      capabilities: sanitizeCapabilities(v.capabilities),
      createdBy: actor.user.id,
    })
    .onConflictDoUpdate({
      target: [schema.entraRoleMappings.workspaceId, schema.entraRoleMappings.appRoleValue],
      set: { capabilities: sanitizeCapabilities(v.capabilities) },
    })
    .returning();
  await audit({
    actorType: "user",
    actorUserId: actor.user.id,
    workspaceId: v.workspaceId,
    action: "role_mapping.set",
    targetType: "app_role",
    targetId: v.appRoleValue,
    result: "success",
    detail: { capabilities: r!.capabilities },
  });
  return r!;
}

export async function removeRoleMapping(actor: Actor, id: string) {
  requirePrivilegedAdmin(actor);
  const rows = await db()
    .delete(schema.entraRoleMappings)
    .where(and(eq(schema.entraRoleMappings.id, id)))
    .returning();
  if (!rows.length) throw notFound();
  await audit({
    actorType: "user",
    actorUserId: actor.user.id,
    workspaceId: rows[0]!.workspaceId,
    action: "role_mapping.remove",
    targetType: "app_role",
    targetId: rows[0]!.appRoleValue,
    result: "success",
  });
}
