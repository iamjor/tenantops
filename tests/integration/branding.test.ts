import { describe, expect, it } from "vitest";
import { NextRequest } from "next/server";
import { desc, eq, like } from "drizzle-orm";
import sharp from "sharp";
import { db, schema } from "../../src/server/db/client";
import { makeUser } from "../helpers/fixtures";
import { createSession } from "../../src/server/auth/sessions";
import { POST as upload } from "../../src/app/api/admin/branding/assets/route";
import { POST as reset } from "../../src/app/api/admin/branding/assets/reset/route";
import { GET as asset } from "../../src/app/api/branding/[kind]/route";
import { getPublishedBranding } from "../../src/server/branding/assets";
import { getBranding } from "../../src/server/branding/service";

const BASE = process.env.APP_BASE_URL ?? "http://127.0.0.1:3999";
const png = (w: number, h: number, r = 31) =>
  sharp({ create: { width: w, height: h, channels: 4, background: { r, g: 95, b: 191, alpha: 1 } } })
    .png()
    .toBuffer();

function post(
  path: string,
  body: unknown,
  opts: { token?: string; origin?: string | null; raw?: string } = {},
): NextRequest {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (opts.origin !== null) headers.origin = opts.origin ?? BASE;
  if (opts.token) headers.cookie = `tenantops_session=${opts.token}`;
  const text = opts.raw ?? JSON.stringify(body);
  headers["content-length"] = String(Buffer.byteLength(text));
  return new NextRequest(new URL(path, BASE), { method: "POST", headers, body: text });
}
const get = (kind: string, v?: string) =>
  asset(new NextRequest(new URL(`/api/branding/${kind}${v ? `?v=${v}` : ""}`, BASE)), {
    params: Promise.resolve({ kind }),
  });
const errorOf = async (r: Response) =>
  ((await r.json()) as { error: { code: string; reason: string } }).error;
const logoBody = async (r = 31) => ({
  kind: "logo",
  filename: "synthetic-logo.png",
  contentType: "image/png",
  data: (await png(800, 200, r)).toString("base64"),
});

describe("organization branding uploads", () => {
  it("denies unauthenticated, cross-origin, non-admin and non-reauthenticated requests", async () => {
    const body = await logoBody();
    expect((await upload(post("/api/admin/branding/assets", body))).status).toBe(401);

    const admin = await makeUser({ role: "admin" });
    const cross = await upload(
      post("/api/admin/branding/assets", body, { token: admin.token, origin: "https://evil.example" }),
    );
    expect(cross.status).toBe(403);
    expect((await errorOf(cross)).reason).toBe("cross_origin");
    const noOrigin = await upload(
      post("/api/admin/branding/assets", body, { token: admin.token, origin: null }),
    );
    expect(noOrigin.status).toBe(403);

    const standard = await makeUser({ role: "standard" });
    const denied = await upload(post("/api/admin/branding/assets", body, { token: standard.token }));
    expect(denied.status).toBe(403);
    expect((await errorOf(denied)).reason).toBe("admin_required");

    const stale = await makeUser({ role: "admin" });
    const { token } = await createSession({
      userId: stale.user.id,
      state: "active",
      authMethod: "password+totp",
    });
    const weak = await upload(post("/api/admin/branding/assets", body, { token }));
    expect(weak.status).toBe(403);
    expect((await errorOf(weak)).code).toBe("reauth_required");
    expect(await db().select().from(schema.brandingAssets)).toHaveLength(0);
  });

  it("rejects oversize bodies and invalid content before storing anything", async () => {
    const admin = await makeUser({ role: "admin" });
    const huge = JSON.stringify({
      kind: "logo",
      filename: "a.png",
      contentType: "image/png",
      data: "A".repeat(1_500_000),
    });
    const r = await upload(post("/api/admin/branding/assets", null, { token: admin.token, raw: huge }));
    expect(r.status).toBe(413);
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>').toString("base64");
    const bad = await upload(
      post(
        "/api/admin/branding/assets",
        { kind: "logo", filename: "a.svg", contentType: "image/svg+xml", data: svg },
        { token: admin.token },
      ),
    );
    expect(bad.status).toBe(422);
    expect((await errorOf(bad)).reason).toBe("image_type_unsupported");
    const unknownKind = await upload(
      post("/api/admin/branding/assets", { ...(await logoBody()), kind: "cert" }, { token: admin.token }),
    );
    expect(unknownKind.status).toBe(422);
    expect(await db().select().from(schema.brandingAssets)).toHaveLength(0);
  });

  it("saves, serves, replaces and resets assets with audit events that carry no image bytes", async () => {
    const admin = await makeUser({ role: "admin" });
    expect((await get("logo")).status).toBe(404);

    const saved = await upload(
      post("/api/admin/branding/assets", await logoBody(31), { token: admin.token }),
    );
    expect(saved.status).toBe(200);
    const first = (await saved.json()) as { version: string; width: number; height: number };
    expect([first.width, first.height]).toEqual([800, 200]);

    const pub = await getPublishedBranding();
    expect(pub.logo?.url).toBe(`/api/branding/logo?v=${first.version}`);
    expect(pub.logo_dark).toBeUndefined();

    const served = await get("logo", first.version);
    expect(served.status).toBe(200);
    expect(served.headers.get("content-type")).toBe("image/png");
    expect(served.headers.get("x-content-type-options")).toBe("nosniff");
    expect(served.headers.get("cache-control")).toContain("immutable");
    const bytes = Buffer.from(await served.arrayBuffer());
    const [row] = await db()
      .select()
      .from(schema.brandingAssets)
      .where(eq(schema.brandingAssets.kind, "logo"));
    expect(bytes.equals(row!.data)).toBe(true); // persisted in PostgreSQL, served unchanged
    expect((await get("logo", "stale")).headers.get("cache-control")).toBe("no-cache");
    expect((await get("../../etc/passwd")).status).toBe(404);
    expect((await get("logo_dark")).status).toBe(404); // path form is logo-dark only

    const replaced = await upload(
      post("/api/admin/branding/assets", await logoBody(200), { token: admin.token }),
    );
    const second = (await replaced.json()) as { version: string };
    expect(second.version).not.toBe(first.version);
    expect((await getPublishedBranding()).logo?.version).toBe(second.version);

    const icon = await upload(
      post(
        "/api/admin/branding/assets",
        {
          kind: "icon",
          filename: "i.png",
          contentType: "image/png",
          data: (await png(128, 128)).toString("base64"),
        },
        { token: admin.token },
      ),
    );
    expect(icon.status).toBe(200);

    const r = await reset(post("/api/admin/branding/assets/reset", {}, { token: admin.token }));
    expect(r.status).toBe(200);
    expect(await getPublishedBranding()).toEqual({});
    expect((await get("logo")).status).toBe(404);

    const events = await db()
      .select()
      .from(schema.auditEvents)
      .where(like(schema.auditEvents.action, "branding.asset_%"))
      .orderBy(desc(schema.auditEvents.at));
    expect(events.map((e) => e.action)).toEqual(
      expect.arrayContaining(["branding.asset_update", "branding.asset_reset"]),
    );
    for (const e of events) {
      const d = JSON.stringify(e.detail);
      expect(d).not.toContain("data");
      expect(d.length).toBeLessThan(400);
    }
  });
});

describe("footer branding defaults", () => {
  it("treats empty environment values as not set and keeps a saved setting over the environment", async () => {
    const env = { org: process.env.BRAND_ORG_NAME, label: process.env.BRAND_FOOTER_LABEL };
    const key = schema.appSettings.key;
    const [prior] = await db().select().from(schema.appSettings).where(eq(key, "branding"));
    try {
      await db().delete(schema.appSettings).where(eq(key, "branding"));
      process.env.BRAND_ORG_NAME = "";
      process.env.BRAND_FOOTER_LABEL = "  ";
      expect(await getBranding()).toEqual({ orgName: null, footerLabel: null });

      process.env.BRAND_ORG_NAME = "Example Org";
      process.env.BRAND_FOOTER_LABEL = "Example label";
      expect(await getBranding()).toEqual({ orgName: "Example Org", footerLabel: "Example label" });

      // A saved installation setting wins over a changed environment default.
      await db()
        .insert(schema.appSettings)
        .values({ key: "branding", value: { orgName: "Saved Org", footerLabel: "Saved label" } });
      process.env.BRAND_ORG_NAME = "";
      process.env.BRAND_FOOTER_LABEL = "";
      expect(await getBranding()).toEqual({ orgName: "Saved Org", footerLabel: "Saved label" });
    } finally {
      for (const [name, value] of [
        ["BRAND_ORG_NAME", env.org],
        ["BRAND_FOOTER_LABEL", env.label],
      ] as const) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      await db().delete(schema.appSettings).where(eq(key, "branding"));
      if (prior) await db().insert(schema.appSettings).values(prior);
    }
  });
});
