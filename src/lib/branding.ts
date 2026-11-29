/** Shared client/server types for installation branding (see src/server/branding/assets.ts). */
export const BRANDING_KINDS = ["logo", "logo_dark", "icon"] as const;
export type BrandingKind = (typeof BRANDING_KINDS)[number];
export type PublishedAsset = { url: string; version: string; width: number; height: number };
export type PublishedBranding = Partial<Record<BrandingKind, PublishedAsset>>;
