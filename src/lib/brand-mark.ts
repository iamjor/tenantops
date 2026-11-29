/**
 * TenantOps product mark: one source of geometry for the React component, the static SVG and
 * the generated raster favicons (scripts/gen-brand-assets.ts).
 *
 * Shape: a "T" assembled from five equal tenant blocks on a 32-unit grid: three form the
 * crossbar, two form the stem. Short bridges across the 2-unit gaps connect them, leaving notches
 * of negative space that stay visible at 32 px and read as one compact T at 16 px.
 */
export const BRAND_VIEWBOX = "0 0 32 32";

export type BrandRect = { x: number; y: number; w: number; h: number; rx: number; part: "spine" | "arm" };

export const BRAND_RECTS: readonly BrandRect[] = [
  // Crossbar: three tenant blocks.
  { x: 2, y: 2, w: 8, h: 8, rx: 2, part: "arm" },
  { x: 12, y: 2, w: 8, h: 8, rx: 2, part: "spine" },
  { x: 22, y: 2, w: 8, h: 8, rx: 2, part: "arm" },
  // Stem: two blocks under the centre.
  { x: 12, y: 12, w: 8, h: 8, rx: 2, part: "spine" },
  { x: 12, y: 22, w: 8, h: 8, rx: 2, part: "spine" },
  // Bridges across the 2-unit gaps connect the blocks into one T.
  { x: 9, y: 4, w: 4, h: 4, rx: 0, part: "arm" },
  { x: 19, y: 4, w: 4, h: 4, rx: 0, part: "arm" },
  { x: 14, y: 9, w: 4, h: 4, rx: 0, part: "spine" },
  { x: 14, y: 19, w: 4, h: 4, rx: 0, part: "spine" },
];

/** Fixed palette for static assets (favicons cannot read CSS variables). */
export const BRAND_PALETTE = {
  spine: "#1f5fbf",
  arm: "#5b8ddb",
  tile: "#ffffff",
} as const;

/** Standalone SVG markup. `tile` adds an opaque rounded background (touch icons). */
export function brandSvg(opts: { tile?: boolean; size?: number } = {}): string {
  const rects = BRAND_RECTS.map(
    (r) =>
      `<rect x="${r.x}" y="${r.y}" width="${r.w}" height="${r.h}"${r.rx ? ` rx="${r.rx}"` : ""} fill="${BRAND_PALETTE[r.part]}"/>`,
  ).join("");
  const size = opts.size ? ` width="${opts.size}" height="${opts.size}"` : "";
  if (!opts.tile)
    return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${BRAND_VIEWBOX}"${size}>${rects}</svg>`;
  // Touch icons: the mark scaled to 75 % on an opaque tile so platform masks do not clip it.
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${BRAND_VIEWBOX}"${size}><rect width="32" height="32" fill="${BRAND_PALETTE.tile}"/><g transform="translate(4 4) scale(0.75)">${rects}</g></svg>`;
}
