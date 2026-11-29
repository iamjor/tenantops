import { type NextRequest } from "next/server";
import { kindFromPath, readBrandingAsset } from "@/server/branding/assets";

/**
 * Public, same-origin delivery of saved organization branding (shown on the sign-in page).
 * Only the three fixed kinds exist; the response is always the stored normalized PNG with a fixed
 * content type. A request carrying the current version is cacheable; anything else revalidates.
 */
const BASE_HEADERS = {
  "Content-Type": "image/png",
  "X-Content-Type-Options": "nosniff",
  "Content-Security-Policy": "default-src 'none'; sandbox",
  "Cross-Origin-Resource-Policy": "same-origin",
} as const;

export async function GET(req: NextRequest, ctx: { params: Promise<{ kind: string }> }) {
  const kind = kindFromPath((await ctx.params).kind);
  const notFound = () =>
    new Response(null, {
      status: 404,
      headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
    });
  if (!kind) return notFound();
  let row;
  try {
    row = await readBrandingAsset(kind);
  } catch {
    return new Response(null, { status: 503, headers: { "Cache-Control": "no-store" } });
  }
  if (!row) return notFound();
  const version = row.sha256.slice(0, 12);
  const etag = `"${version}"`;
  const cache =
    req.nextUrl.searchParams.get("v") === version ? "public, max-age=31536000, immutable" : "no-cache";
  if (req.headers.get("if-none-match") === etag)
    return new Response(null, { status: 304, headers: { ETag: etag, "Cache-Control": cache } });
  return new Response(new Uint8Array(row.data), {
    status: 200,
    headers: {
      ...BASE_HEADERS,
      "Content-Length": String(row.data.length),
      ETag: etag,
      "Cache-Control": cache,
    },
  });
}
