import { eq } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "../db/client";
import { audit } from "../audit/audit";
import { requirePrivilegedAdmin, type Actor } from "../rbac/access";

/**
 * Organization branding for the footer. Defaults come from BRAND_* environment variables so a
 * fresh install of TenantOps carries no company identity; an admin can override it.
 */
export type Branding = { orgName: string | null; footerLabel: string | null };

/** Environment defaults; an empty or blank value means "not set" (the public default). */
function envDefault(name: "BRAND_ORG_NAME" | "BRAND_FOOTER_LABEL"): string | null {
  return process.env[name]?.trim() || null;
}

export async function getBranding(): Promise<Branding> {
  try {
    const [row] = await db()
      .select()
      .from(schema.appSettings)
      .where(eq(schema.appSettings.key, "branding"))
      .limit(1);
    const v = (row?.value ?? {}) as Partial<Branding>;
    return {
      orgName: v.orgName ?? envDefault("BRAND_ORG_NAME"),
      footerLabel: v.footerLabel ?? envDefault("BRAND_FOOTER_LABEL"),
    };
  } catch {
    return {
      orgName: envDefault("BRAND_ORG_NAME"),
      footerLabel: envDefault("BRAND_FOOTER_LABEL"),
    };
  }
}

const input = z
  .object({
    orgName: z.string().trim().max(120).nullable(),
    footerLabel: z.string().trim().max(120).nullable(),
  })
  .strict();

export async function setBranding(actor: Actor, raw: unknown) {
  const v = input.parse(raw);
  requirePrivilegedAdmin(actor);
  await db()
    .insert(schema.appSettings)
    .values({ key: "branding", value: v, updatedBy: actor.user.id })
    .onConflictDoUpdate({
      target: schema.appSettings.key,
      set: { value: v, updatedBy: actor.user.id, updatedAt: new Date() },
    });
  await audit({
    actorType: "user",
    actorUserId: actor.user.id,
    action: "branding.update",
    result: "success",
    detail: v,
  });
}
