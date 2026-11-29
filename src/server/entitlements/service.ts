import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "../db/client";
import { DomainError, notFound } from "../errors";
import { audit } from "../audit/audit";
import { requireWorkspaceCap, type Actor } from "../rbac/access";
import { parseCsv } from "../microsoft/graph";

/**
 * Admin-maintained register for licensing evidence Microsoft does not expose (Windows OEM/retail/
 * volume, perpetual Office). It is shown separately from Microsoft-discovered data and does not
 * verify legal entitlement or activation. Product keys are rejected.
 */

const LICENSE_MODELS = ["oem", "retail", "volume", "subscription", "perpetual", "other"] as const;
const PRODUCT_KEY = /\b[A-Z0-9]{5}(-[A-Z0-9]{5}){4}\b/i;

export const entitlementInput = z
  .object({
    product: z.string().trim().min(1).max(120),
    licenseModel: z.enum(LICENSE_MODELS),
    quantity: z.number().int().min(0).max(1_000_000),
    sourceDescription: z.string().trim().min(1).max(300),
    evidenceDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    expiresOn: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullish(),
    notes: z.string().max(1000).nullish(),
  })
  .strict()
  .superRefine((v, ctx) => {
    for (const f of ["product", "sourceDescription", "notes"] as const) {
      if (v[f] && PRODUCT_KEY.test(String(v[f])))
        ctx.addIssue({ code: "custom", path: [f], message: "product_key_not_allowed" });
    }
  });

export async function listEntitlements(actor: Actor, workspaceId: string) {
  await requireWorkspaceCap(actor, workspaceId, "tenant.read");
  return db()
    .select()
    .from(schema.entitlementRecords)
    .where(eq(schema.entitlementRecords.workspaceId, workspaceId))
    .orderBy(schema.entitlementRecords.product);
}

export async function createEntitlement(actor: Actor, workspaceId: string, raw: unknown) {
  const input = entitlementInput.parse(raw);
  await requireWorkspaceCap(actor, workspaceId, "entitlements.manage");
  const uid = actor.kind === "system" ? null : actor.user.id;
  const [r] = await db()
    .insert(schema.entitlementRecords)
    .values({
      ...input,
      expiresOn: input.expiresOn ?? null,
      notes: input.notes ?? null,
      workspaceId,
      createdBy: uid!,
    })
    .returning();
  await audit({
    actorType: "user",
    actorUserId: uid,
    workspaceId,
    action: "entitlement.create",
    targetType: "entitlement",
    targetId: r!.id,
    result: "success",
  });
  return r!;
}

export async function updateEntitlement(actor: Actor, workspaceId: string, id: string, raw: unknown) {
  const { version, ...rest } = z.object({ version: z.number().int() }).passthrough().parse(raw);
  const input = entitlementInput.parse(rest);
  await requireWorkspaceCap(actor, workspaceId, "entitlements.manage");
  const rows = await db()
    .update(schema.entitlementRecords)
    .set({
      ...input,
      expiresOn: input.expiresOn ?? null,
      notes: input.notes ?? null,
      updatedAt: new Date(),
      version: sql`${schema.entitlementRecords.version} + 1`,
    })
    .where(
      and(
        eq(schema.entitlementRecords.id, id),
        eq(schema.entitlementRecords.workspaceId, workspaceId),
        eq(schema.entitlementRecords.version, version),
      ),
    )
    .returning();
  if (!rows.length) throw new DomainError("stale_version");
  await audit({
    actorType: "user",
    actorUserId: actor.kind === "system" ? null : actor.user.id,
    workspaceId,
    action: "entitlement.update",
    targetType: "entitlement",
    targetId: id,
    result: "success",
  });
  return rows[0]!;
}

export async function deleteEntitlement(actor: Actor, workspaceId: string, id: string) {
  await requireWorkspaceCap(actor, workspaceId, "entitlements.manage");
  const rows = await db()
    .delete(schema.entitlementRecords)
    .where(and(eq(schema.entitlementRecords.id, id), eq(schema.entitlementRecords.workspaceId, workspaceId)))
    .returning({ id: schema.entitlementRecords.id });
  if (!rows.length) throw notFound();
  await audit({
    actorType: "user",
    actorUserId: actor.kind === "system" ? null : actor.user.id,
    workspaceId,
    action: "entitlement.delete",
    targetType: "entitlement",
    targetId: id,
    result: "success",
  });
}

export const IMPORT_HEADERS = [
  "product",
  "license_model",
  "quantity",
  "source_description",
  "evidence_date",
  "expires_on",
  "notes",
];

/** CSV import (append, all-or-nothing). Header must match IMPORT_HEADERS exactly; max 500 rows. */
export async function importEntitlements(actor: Actor, workspaceId: string, csv: string) {
  await requireWorkspaceCap(actor, workspaceId, "entitlements.manage");
  if (csv.length > 256 * 1024) throw new DomainError("payload_too_large");
  const firstLine = csv.replace(/^﻿/, "").split(/\r?\n/, 1)[0] ?? "";
  if (
    firstLine
      .split(",")
      .map((h) => h.trim())
      .join(",") !== IMPORT_HEADERS.join(",")
  )
    throw new DomainError("validation_failed", "invalid_header", { expected: IMPORT_HEADERS });
  const rows = parseCsv(csv, 501);
  if (rows.length > 500) throw new DomainError("validation_failed", "too_many_rows");
  const parsed = rows.map((r, i) => {
    const res = entitlementInput.safeParse({
      product: r.product,
      licenseModel: r.license_model,
      quantity: Number(r.quantity),
      sourceDescription: r.source_description,
      evidenceDate: r.evidence_date,
      expiresOn: r.expires_on || null,
      notes: r.notes || null,
    });
    if (!res.success)
      throw new DomainError("validation_failed", "invalid_row", {
        row: i + 2,
        issues: res.error.issues.slice(0, 5).map((x) => ({ path: x.path.join("."), message: x.message })),
      });
    return res.data;
  });
  const uid = actor.kind === "system" ? null : actor.user.id;
  await db().transaction(async (tx) => {
    if (parsed.length)
      await tx.insert(schema.entitlementRecords).values(
        parsed.map((p) => ({
          ...p,
          expiresOn: p.expiresOn ?? null,
          notes: p.notes ?? null,
          workspaceId,
          createdBy: uid!,
        })),
      );
    await audit(
      {
        actorType: "user",
        actorUserId: uid,
        workspaceId,
        action: "entitlement.import",
        result: "success",
        detail: { rows: parsed.length },
      },
      tx,
    );
  });
  return { imported: parsed.length };
}
