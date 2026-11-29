import { describe, expect, it } from "vitest";
import sharp from "sharp";
import {
  isAnimatedPng,
  MAX_INPUT_BYTES,
  normalizeBrandImage,
  sniffFormat,
} from "../../src/server/branding/assets";
import { DomainError } from "../../src/server/errors";

// Synthetic images only, generated in memory.
const solid = (w: number, h: number) =>
  sharp({ create: { width: w, height: h, channels: 4, background: { r: 31, g: 95, b: 191, alpha: 1 } } });
const reason = (e: unknown) => (e instanceof DomainError ? String(e.details?.reason) : String(e));
const run = (kind: "logo" | "logo_dark" | "icon", data: Buffer, contentType: string, filename: string) =>
  normalizeBrandImage({ kind, data, contentType, filename }).catch(reason);

/** Inserts an APNG animation-control chunk before the first IDAT (CRC is not validated by the check). */
function withActl(png: Buffer): Buffer {
  const idat = png.indexOf(Buffer.from("IDAT")) - 4;
  const chunk = Buffer.alloc(20);
  chunk.writeUInt32BE(8, 0);
  chunk.write("acTL", 4, "latin1");
  chunk.writeUInt32BE(2, 8);
  return Buffer.concat([png.subarray(0, idat), chunk, png.subarray(idat)]);
}

describe("organization branding image normalization", () => {
  it("accepts PNG, JPEG and WebP and re-encodes them as PNG within the logo bounds", async () => {
    for (const [fmt, mime, name] of [
      ["png", "image/png", "logo.png"],
      ["jpeg", "image/jpeg", "logo.JPG"],
      ["webp", "image/webp", "logo.webp"],
    ] as const) {
      const input = await solid(1600, 400).toFormat(fmt).toBuffer();
      const out = await normalizeBrandImage({ kind: "logo", data: input, contentType: mime, filename: name });
      expect(sniffFormat(out.data)).toBe("png");
      expect(out.width).toBe(1200);
      expect(out.height).toBe(300); // aspect ratio preserved
      expect(out.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it("strips metadata (EXIF) from the stored image", async () => {
    const input = await solid(300, 100)
      .jpeg()
      .withExif({ IFD0: { Copyright: "synthetic-exif-marker", Artist: "example" } })
      .toBuffer();
    expect((await sharp(input).metadata()).exif).toBeDefined();
    const out = await normalizeBrandImage({
      kind: "logo",
      data: input,
      contentType: "image/jpeg",
      filename: "a.jpeg",
    });
    const meta = await sharp(out.data).metadata();
    expect(meta.exif).toBeUndefined();
    expect(meta.xmp).toBeUndefined();
    expect(out.data.includes(Buffer.from("synthetic-exif-marker"))).toBe(false);
  });

  it("normalizes a square icon to 256 px and rejects non-square or tiny icons", async () => {
    const icon = await normalizeBrandImage({
      kind: "icon",
      data: await solid(512, 512).png().toBuffer(),
      contentType: "image/png",
      filename: "icon.png",
    });
    expect([icon.width, icon.height]).toEqual([256, 256]);
    expect(await run("icon", await solid(600, 200).png().toBuffer(), "image/png", "wide.png")).toBe(
      "image_not_square",
    );
    expect(await run("icon", await solid(16, 16).png().toBuffer(), "image/png", "tiny.png")).toBe(
      "image_too_small",
    );
  });

  it("rejects SVG, HTML, GIF and unknown content regardless of the declared type", async () => {
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>');
    expect(await run("logo", svg, "image/svg+xml", "logo.svg")).toBe("image_type_unsupported");
    expect(await run("logo", svg, "image/png", "logo.png")).toBe("image_type_unsupported");
    expect(await run("logo", Buffer.from("<html><script>x</script></html>"), "image/png", "a.png")).toBe(
      "image_type_unsupported",
    );
    const gif = await solid(40, 40).gif().toBuffer();
    expect(await run("logo", gif, "image/gif", "a.gif")).toBe("image_type_unsupported");
    expect(await run("logo", Buffer.alloc(0), "image/png", "a.png")).toBe("image_invalid");
  });

  it("rejects MIME and extension spoofing", async () => {
    const png = await solid(200, 50).png().toBuffer();
    expect(await run("logo", png, "image/jpeg", "logo.jpg")).toBe("image_type_mismatch");
    expect(await run("logo", png, "image/png", "logo.jpg")).toBe("image_type_mismatch");
    expect(await run("logo", png, "image/png", "logo.png.html")).toBe("image_type_mismatch");
  });

  it("rejects animated PNG and WebP", async () => {
    const png = await solid(64, 64).png().toBuffer();
    const apng = withActl(png);
    expect(isAnimatedPng(apng)).toBe(true);
    expect(isAnimatedPng(png)).toBe(false);
    expect(await run("logo", apng, "image/png", "a.png")).toBe("image_animated");
    const frames = [await solid(64, 64).png().toBuffer(), await solid(64, 64).negate().png().toBuffer()];
    const webp = await sharp(frames, { join: { animated: true } })
      .webp()
      .toBuffer();
    expect((await sharp(webp).metadata()).pages).toBe(2);
    expect(await run("logo", webp, "image/webp", "a.webp")).toBe("image_animated");
  });

  it("rejects oversize input, oversize dimensions and truncated data", async () => {
    const big = Buffer.concat([await solid(10, 10).png().toBuffer(), Buffer.alloc(MAX_INPUT_BYTES)]);
    expect(await run("logo", big, "image/png", "a.png")).toBe("image_too_large");
    const wide = await solid(2049, 20).png().toBuffer();
    expect(await run("logo", wide, "image/png", "a.png")).toBe("image_dimensions");
    // A small file that decodes to many pixels is refused before the full decode.
    const bomb = await solid(2100, 2100).png({ compressionLevel: 9 }).toBuffer();
    expect(bomb.length).toBeLessThan(MAX_INPUT_BYTES);
    expect(await run("logo", bomb, "image/png", "a.png")).toBe("image_dimensions");
    const good = await sharp({
      create: {
        width: 400,
        height: 200,
        channels: 3,
        background: "#000000",
        noise: { type: "gaussian", mean: 128, sigma: 40 },
      },
    })
      .png()
      .toBuffer();
    expect(await run("logo", good.subarray(0, Math.floor(good.length / 2)), "image/png", "a.png")).toBe(
      "image_invalid",
    );
  });
});
