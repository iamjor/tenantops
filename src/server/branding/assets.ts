import { createHash } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import sharp, { type Metadata, type OutputInfo } from "sharp";
import { z } from "zod";
import { db, schema } from "../db/client";
import { audit } from "../audit/audit";
import { DomainError } from "../errors";
import { requirePrivilegedAdmin, type Actor } from "../rbac/access";
import { BRANDING_KINDS, type BrandingKind, type PublishedBranding } from "@/lib/branding";

export { BRANDING_KINDS, type BrandingKind, type PublishedBranding };

/**
 * Installation-level organization branding images (docs/branding.md).
 *
 * Uploads are untrusted: the declared type, the file extension and the magic bytes must agree,
 * the image is decoded by sharp (libvips) with a pixel limit, animation is rejected, and the result
 * is re-encoded as PNG, which strips EXIF/XMP/ICC metadata. Only the normalized bytes are stored.
 * Request bodies and image bytes are never logged or audited; audit details carry kind, size,
 * dimensions and a short content hash.
 */

export const MAX_INPUT_BYTES = 1024 * 1024;
export const MAX_DIMENSION = 2048;
export const MAX_INPUT_PIXELS = MAX_DIMENSION * MAX_DIMENSION;
const MAX_OUTPUT_BYTES = 1024 * 1024;
/** Logos are stored at display-friendly bounds; icons as a 256 px square. */
const LOGO_BOX = { width: 1200, height: 600 };
const ICON_SIZE = 256;
const MIN_LOGO_HEIGHT = 16;
const MIN_ICON_SIZE = 32;

type Format = "png" | "jpeg" | "webp";
const TYPES: Record<Format, { mime: string; ext: string[] }> = {
  png: { mime: "image/png", ext: ["png"] },
  jpeg: { mime: "image/jpeg", ext: ["jpg", "jpeg"] },
  webp: { mime: "image/webp", ext: ["webp"] },
};

const reject = (reason: string) => new DomainError("validation_failed", reason, { reason });

/** Identifies the container from magic bytes only. */
export function sniffFormat(b: Buffer): Format | null {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return "png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpeg";
  if (b.length >= 12 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP")
    return "webp";
  return null;
}

/** True when a PNG declares an animation control chunk (APNG) before its image data. */
export function isAnimatedPng(b: Buffer): boolean {
  let o = 8;
  while (o + 8 <= b.length) {
    const len = b.readUInt32BE(o);
    const type = b.toString("latin1", o + 4, o + 8);
    if (type === "acTL") return true;
    if (type === "IDAT" || type === "IEND") return false;
    o += 12 + len;
  }
  return false;
}

export type NormalizedImage = { data: Buffer; width: number; height: number; sha256: string };

/**
 * Validates and normalizes one upload. Throws validation_failed with a reason key:
 * image_too_large, image_type_unsupported, image_type_mismatch, image_invalid, image_animated,
 * image_dimensions, image_not_square, image_too_small, image_too_complex.
 */
export async function normalizeBrandImage(input: {
  kind: BrandingKind;
  data: Buffer;
  contentType: string;
  filename: string;
}): Promise<NormalizedImage> {
  const { data } = input;
  if (data.length === 0) throw reject("image_invalid");
  if (data.length > MAX_INPUT_BYTES) throw reject("image_too_large");
  const sniffed = sniffFormat(data);
  if (!sniffed) throw reject("image_type_unsupported");
  const declared = input.contentType.toLowerCase().split(";")[0]!.trim();
  const ext = input.filename.toLowerCase().split(".").pop() ?? "";
  if (TYPES[sniffed].mime !== declared || !TYPES[sniffed].ext.includes(ext))
    throw reject("image_type_mismatch");
  if (sniffed === "png" && isAnimatedPng(data)) throw reject("image_animated");

  let meta: Metadata;
  try {
    // Header read only (no pixel decode), so the stricter TenantOps bounds below can report a
    // precise reason. The decode pipeline further down enforces MAX_INPUT_PIXELS itself.
    meta = await sharp(data, { failOn: "warning" }).metadata();
  } catch {
    throw reject("image_invalid");
  }
  if (meta.format !== sniffed) throw reject("image_type_mismatch");
  if ((meta.pages ?? 1) > 1) throw reject("image_animated");
  const w = meta.width ?? 0;
  const h = meta.height ?? 0;
  if (!w || !h || w > MAX_DIMENSION || h > MAX_DIMENSION || w * h > MAX_INPUT_PIXELS)
    throw reject("image_dimensions");

  let pipeline = sharp(data, { limitInputPixels: MAX_INPUT_PIXELS, failOn: "warning", autoOrient: true });
  if (input.kind === "icon") {
    if (Math.abs(w - h) > Math.max(w, h) * 0.05) throw reject("image_not_square");
    if (Math.min(w, h) < MIN_ICON_SIZE) throw reject("image_too_small");
    pipeline = pipeline.resize(ICON_SIZE, ICON_SIZE, {
      fit: "contain",
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    });
  } else {
    if (h < MIN_LOGO_HEIGHT) throw reject("image_too_small");
    pipeline = pipeline.resize(LOGO_BOX.width, LOGO_BOX.height, { fit: "inside", withoutEnlargement: true });
  }
  let out: { data: Buffer; info: OutputInfo };
  try {
    // No keepMetadata/withMetadata: sharp strips EXIF, XMP, IPTC and ICC by default.
    out = await pipeline
      .png({ compressionLevel: 9, adaptiveFiltering: true })
      .toBuffer({ resolveWithObject: true });
  } catch {
    throw reject("image_invalid");
  }
  if (out.data.length > MAX_OUTPUT_BYTES) throw reject("image_too_complex");
  return {
    data: out.data,
    width: out.info.width,
    height: out.info.height,
    sha256: createHash("sha256").update(out.data).digest("hex"),
  };
}

export const uploadSchema = z
  .object({
    kind: z.enum(BRANDING_KINDS),
    filename: z.string().trim().min(1).max(200),
    contentType: z.string().trim().min(1).max(100),
    // Base64 of at most MAX_INPUT_BYTES (4/3 expansion plus padding).
    data: z
      .string()
      .max(Math.ceil(MAX_INPUT_BYTES / 3) * 4)
      .regex(/^[A-Za-z0-9+/]+={0,2}$/),
  })
  .strict();

/** Saves (inserts or replaces) one asset. Authorization is checked before any decoding work. */
export async function saveBrandingAsset(actor: Actor, raw: unknown) {
  requirePrivilegedAdmin(actor);
  const v = uploadSchema.parse(raw);
  const img = await normalizeBrandImage({
    kind: v.kind,
    data: Buffer.from(v.data, "base64"),
    contentType: v.contentType,
    filename: v.filename,
  });
  const row = {
    kind: v.kind,
    contentType: "image/png",
    data: img.data,
    byteSize: img.data.length,
    width: img.width,
    height: img.height,
    sha256: img.sha256,
    updatedBy: actor.user.id,
    updatedAt: new Date(),
  };
  await db().transaction(async (t) => {
    await t
      .insert(schema.brandingAssets)
      .values(row)
      .onConflictDoUpdate({ target: schema.brandingAssets.kind, set: row });
    await audit(
      {
        actorType: "user",
        actorUserId: actor.user.id,
        action: "branding.asset_update",
        targetType: "branding_asset",
        targetId: v.kind,
        result: "success",
        detail: {
          kind: v.kind,
          version: img.sha256.slice(0, 12),
          bytes: img.data.length,
          width: img.width,
          height: img.height,
        },
      },
      t,
    );
  });
  return { kind: v.kind, version: img.sha256.slice(0, 12), width: img.width, height: img.height };
}

export const resetSchema = z
  .object({ kinds: z.array(z.enum(BRANDING_KINDS)).min(1).max(3).optional() })
  .strict();

/** Removes uploaded assets (all by default), restoring the TenantOps defaults. */
export async function resetBrandingAssets(actor: Actor, raw: unknown) {
  requirePrivilegedAdmin(actor);
  const kinds = resetSchema.parse(raw ?? {}).kinds ?? [...BRANDING_KINDS];
  await db().transaction(async (t) => {
    const removed = await t
      .delete(schema.brandingAssets)
      .where(inArray(schema.brandingAssets.kind, kinds))
      .returning({ kind: schema.brandingAssets.kind });
    await audit(
      {
        actorType: "user",
        actorUserId: actor.user.id,
        action: "branding.asset_reset",
        targetType: "branding_asset",
        result: "success",
        detail: { requested: kinds, removed: removed.map((r) => r.kind) },
      },
      t,
    );
  });
  return { reset: kinds };
}

const PATH: Record<BrandingKind, string> = { logo: "logo", logo_dark: "logo-dark", icon: "icon" };
export const kindFromPath = (p: string): BrandingKind | null =>
  (Object.entries(PATH).find(([, v]) => v === p)?.[0] as BrandingKind | undefined) ?? null;

/** Metadata of saved assets with versioned same-origin URLs. Never fails page rendering. */
export async function getPublishedBranding(): Promise<PublishedBranding> {
  try {
    const rows = await db()
      .select({
        kind: schema.brandingAssets.kind,
        sha256: schema.brandingAssets.sha256,
        width: schema.brandingAssets.width,
        height: schema.brandingAssets.height,
      })
      .from(schema.brandingAssets);
    const out: PublishedBranding = {};
    for (const r of rows) {
      const kind = r.kind as BrandingKind;
      if (!BRANDING_KINDS.includes(kind)) continue;
      const version = r.sha256.slice(0, 12);
      out[kind] = {
        url: `/api/branding/${PATH[kind]}?v=${version}`,
        version,
        width: r.width,
        height: r.height,
      };
    }
    return out;
  } catch {
    return {};
  }
}

export async function readBrandingAsset(kind: BrandingKind) {
  const [row] = await db()
    .select({ data: schema.brandingAssets.data, sha256: schema.brandingAssets.sha256 })
    .from(schema.brandingAssets)
    .where(eq(schema.brandingAssets.kind, kind))
    .limit(1);
  return row ?? null;
}
