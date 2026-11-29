/**
 * Regenerates the product mark assets in public/ from src/lib/brand-mark.ts:
 *   icon.svg (symbol only), icon-192.png, icon-512.png (transparent), apple-icon.png (180 px on an
 *   opaque tile) and favicon.ico (16, 32, 48 px PNG entries).
 * Usage: npx tsx scripts/gen-brand-assets.ts [--preview <file.png>]
 * The optional preview is a synthetic sheet (favicon pixels, sidebar and sign-in lockups in light
 * and dark) for review; it is not written into the repository by default.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import sharp, { type OverlayOptions } from "sharp";
import { BRAND_PALETTE, brandSvg } from "../src/lib/brand-mark";

const PUBLIC = join(import.meta.dirname, "..", "public");

async function png(svg: string, size: number): Promise<Buffer> {
  // Rasterize at high density first, then downsample, so small sizes stay crisp.
  return sharp(Buffer.from(svg), { density: Math.max(72, (72 * size * 4) / 32) })
    .resize(size, size)
    .png({ compressionLevel: 9 })
    .toBuffer();
}

/** ICO container with embedded PNG images (supported by all current browsers). */
function ico(images: Array<{ size: number; data: Buffer }>): Buffer {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  const dir = Buffer.alloc(16 * images.length);
  let offset = 6 + dir.length;
  images.forEach((img, i) => {
    const o = i * 16;
    dir.writeUInt8(img.size >= 256 ? 0 : img.size, o);
    dir.writeUInt8(img.size >= 256 ? 0 : img.size, o + 1);
    dir.writeUInt8(0, o + 2);
    dir.writeUInt8(0, o + 3);
    dir.writeUInt16LE(1, o + 4);
    dir.writeUInt16LE(32, o + 6);
    dir.writeUInt32LE(img.data.length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += img.data.length;
  });
  return Buffer.concat([header, dir, ...images.map((i) => i.data)]);
}

async function preview(file: string) {
  const mark = brandSvg();
  const parts: OverlayOptions[] = [];
  const themes = [
    { name: "Light", bg: "#f7f8fa", surface: "#ffffff", fg: "#14181f", muted: "#4f5868", border: "#d6dbe3" },
    { name: "Dark", bg: "#0f1318", surface: "#161b22", fg: "#e7ebf0", muted: "#a3adbb", border: "#2c3440" },
  ];
  const W = 900;
  const rowH = 230;
  for (const [i, th] of themes.entries()) {
    const top = i * rowH;
    const fav16 = await sharp(await png(mark, 16))
      .resize(96, 96, { kernel: "nearest" })
      .toBuffer();
    const fav32 = await sharp(await png(mark, 32))
      .resize(96, 96, { kernel: "nearest" })
      .toBuffer();
    // In-app colors for the theme (static palette for light, token values for dark).
    const themed =
      th.name === "Dark"
        ? mark.replaceAll(BRAND_PALETTE.spine, "#6ea4f0").replaceAll(BRAND_PALETTE.arm, "#4a7fd0")
        : mark;
    const side = await png(themed, 28);
    const big = await png(themed, 56);
    const frame = Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${rowH}">
        <rect width="${W}" height="${rowH}" fill="${th.bg}"/>
        <text x="24" y="30" font-family="sans-serif" font-size="14" fill="${th.muted}">${th.name}: favicon 16 px and 32 px (8x and 3x pixel view)</text>
        <rect x="24" y="44" width="112" height="112" fill="${th.surface}" stroke="${th.border}"/>
        <rect x="152" y="44" width="112" height="112" fill="${th.surface}" stroke="${th.border}"/>
        <rect x="300" y="44" width="240" height="170" fill="${th.surface}" stroke="${th.border}"/>
        <text x="352" y="76" font-family="sans-serif" font-size="16" font-weight="600" fill="${th.fg}">TenantOps</text>
        <rect x="312" y="100" width="216" height="30" rx="6" fill="${th.bg}"/>
        <text x="324" y="120" font-family="sans-serif" font-size="13" fill="${th.fg}">Sidebar lockup</text>
        <rect x="570" y="44" width="306" height="170" rx="12" fill="${th.surface}" stroke="${th.border}"/>
        <text x="653" y="94" font-family="sans-serif" font-size="22" font-weight="600" fill="${th.fg}">TenantOps</text>
        <text x="590" y="150" font-family="sans-serif" font-size="15" font-weight="600" fill="${th.fg}">Sign in</text>
        <rect x="590" y="164" width="266" height="32" rx="6" fill="${th.bg}" stroke="${th.border}"/>
      </svg>`,
    );
    parts.push({ input: await sharp(frame).png().toBuffer(), left: 0, top });
    parts.push({ input: fav16, left: 32, top: top + 52 });
    parts.push({ input: fav32, left: 160, top: top + 52 });
    parts.push({ input: side, left: 314, top: top + 54 });
    parts.push({ input: big, left: 588, top: top + 60 });
  }
  await sharp({ create: { width: W, height: rowH * 2, channels: 4, background: "#ffffff" } })
    .composite(parts)
    .png()
    .toFile(file);
  console.log(`preview: ${file}`);
}

async function main() {
  writeFileSync(join(PUBLIC, "icon.svg"), brandSvg() + "\n");
  for (const size of [192, 512]) writeFileSync(join(PUBLIC, `icon-${size}.png`), await png(brandSvg(), size));
  writeFileSync(join(PUBLIC, "apple-icon.png"), await png(brandSvg({ tile: true }), 180));
  const entries = [];
  for (const size of [16, 32, 48]) entries.push({ size, data: await png(brandSvg(), size) });
  writeFileSync(join(PUBLIC, "favicon.ico"), ico(entries));
  console.log("wrote public/icon.svg, icon-192.png, icon-512.png, apple-icon.png, favicon.ico");
  const i = process.argv.indexOf("--preview");
  if (i > 0 && process.argv[i + 1]) await preview(process.argv[i + 1]!);
}

await main();
