import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import sharp from "sharp";
import { freshCode, login, noHorizontalOverflow, state } from "./helpers";

// The harness runs a second web server with synthetic Entra settings (scripts/e2e-env.mjs
// SYNTHETIC_SSO) on the same disposable database. Its authority is loopback HTTP, which the
// production runtime refuses, so starting sign-in fails closed without contacting Microsoft.
const PORT = Number(process.env.E2E_PORT ?? 3998);
const SSO = `http://127.0.0.1:${Number(process.env.E2E_SSO_PORT ?? PORT - 2)}`;
const ORIGIN = `http://127.0.0.1:${PORT}`;

/** Synthetic visual previews for review; written to the git-ignored test-results directory. */
const shot = (page: Page, name: string) =>
  page.screenshot({ path: `test-results/previews/${name}.png`, fullPage: true });

async function axe(page: Page, label: string) {
  const r = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  const serious = r.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(serious.map((v) => `${label}: ${v.id} ${v.nodes[0]?.target.join(" ")}`)).toEqual([]);
}

/** Synthetic sample logo: blue rounded bar with three white blocks, generated in memory. */
async function sampleLogo(width = 480, height = 120): Promise<Buffer> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    <rect width="${width}" height="${height}" rx="18" fill="#0f6b5c"/>
    <rect x="24" y="30" width="60" height="60" rx="8" fill="#ffffff"/>
    <rect x="100" y="30" width="60" height="60" rx="8" fill="#d6f2ec"/>
    <rect x="176" y="30" width="260" height="60" rx="8" fill="#ffffff" opacity="0.6"/></svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

test.describe("sign-in page", () => {
  test("without Entra configuration shows an honest local-only page with visible controls", async ({
    page,
  }) => {
    await page.goto("/login");
    await expect(page.getByRole("heading", { level: 1, name: "Sign in to TenantOps" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Sign in with Microsoft" })).toHaveCount(0);
    await expect(page.getByText("Microsoft sign-in is not configured for this installation.")).toBeVisible();
    await expect(page.getByText(/ENTRA_|_FILE|client secret/i)).toHaveCount(0);
    await shot(page, "login-local-light");
    await expect(page.getByRole("button", { name: "Switch to dark theme" })).toBeVisible();
    await expect(page.getByRole("button", { name: /Change language/ })).toBeVisible();
    for (const path of ["/forgot-password"]) {
      await page.goto(path);
      await expect(page.getByRole("button", { name: "Switch to dark theme" })).toBeVisible();
      await expect(page.getByRole("button", { name: /Change language/ })).toBeVisible();
    }
    // The MFA step keeps the controls too.
    const s = state();
    await page.goto("/login");
    await page.getByLabel("Email").fill(s.operator.email);
    await page.getByLabel("Password", { exact: true }).fill(s.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.waitForURL(/\/login\/mfa/);
    await expect(page.getByRole("button", { name: "Switch to dark theme" })).toBeVisible();
    await expect(page.getByRole("button", { name: /Change language/ })).toBeVisible();
  });

  test("with Entra configured shows Microsoft first, keeps the local account and fails closed", async ({
    page,
  }) => {
    await expect
      .poll(async () => (await page.request.get(`${SSO}/api/ready`).catch(() => null))?.status() ?? 0, {
        timeout: 60_000,
      })
      .toBe(200);
    await page.goto(`${SSO}/login`);
    const ms = page.getByRole("link", { name: "Sign in with Microsoft" });
    await expect(ms).toBeVisible();
    expect(await ms.getAttribute("href")).toMatch(/^\/api\/auth\/entra\/start\?purpose=login&returnTo=/);
    await expect(page.getByText("Work or school account", { exact: true })).toBeVisible();
    await expect(page.getByLabel("Email")).toBeVisible();
    await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
    await expect(page.getByText("Microsoft sign-in is not configured for this installation.")).toHaveCount(0);
    await axe(page, "sso-login-light");
    await shot(page, "login-sso-light");
    await page.getByRole("button", { name: "Switch to dark theme" }).click();
    await axe(page, "sso-login-dark");
    await shot(page, "login-sso-dark");
    await page.getByRole("button", { name: "Switch to light theme" }).click();
    await ms.click();
    await page.waitForURL(/\/login\?sso=/);
    await expect(page.getByText("Microsoft sign-in could not be completed. Try again.")).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await noHorizontalOverflow(page);
  });
});

test("administrator uploads, replaces and resets organization branding", async ({ page, browser }) => {
  const s = state();
  // Unauthenticated writes are refused; nothing is published.
  const anon = await page.request.post("/api/admin/branding/assets", {
    data: { kind: "logo", filename: "a.png", contentType: "image/png", data: "AAAA" },
    headers: { Origin: ORIGIN },
  });
  expect(anon.status()).toBe(401);
  expect((await page.request.get("/api/branding/logo")).status()).toBe(404);

  await login(page, s.admin, s.password);
  await page.goto("/admin");
  const confirm = page.getByRole("button", { name: "Confirm", exact: true });
  if (await confirm.isVisible()) {
    await page.locator("#reauth-password").fill(s.password);
    await page.locator("#reauth-code").fill(await freshCode(s.admin.secret));
    await confirm.click();
  }
  const save = page.getByRole("button", { name: "Save logo changes" });
  await expect(save).toBeDisabled();

  // Wrong type is refused in the browser before upload.
  await page.getByLabel("Logo", { exact: true }).setInputFiles({
    name: "logo.svg",
    mimeType: "image/svg+xml",
    buffer: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'),
  });
  await expect(page.getByText(/Use a PNG, JPEG or WebP image/)).toBeVisible();

  await page.getByLabel("Logo", { exact: true }).setInputFiles({
    name: "synthetic-logo.png",
    mimeType: "image/png",
    buffer: await sampleLogo(),
  });
  await expect(page.getByText("Preview, also shown on the sign-in page")).toBeVisible();
  await page.getByRole("heading", { name: "Organization logo" }).scrollIntoViewIfNeeded();
  // Previews follow the same contract: the selected logo replaces the T mark in light and dark.
  await expect(page.locator("[data-brand-preview]")).toHaveCount(2);
  await expect(page.locator("[data-brand-preview] [data-brand=mark]")).toHaveCount(0);
  await shot(page, "admin-branding-preview");
  // Selecting a file publishes nothing until Save.
  expect((await page.request.get("/api/branding/logo")).status()).toBe(404);
  await save.click();
  await expect(page.getByText(/Saved: 480 x 120 px/)).toBeVisible();

  const served = await page.request.get("/api/branding/logo");
  expect(served.status()).toBe(200);
  expect(served.headers()["content-type"]).toBe("image/png");
  expect(served.headers()["x-content-type-options"]).toBe("nosniff");

  // Authenticated shell: the organization logo replaces the T mark; the TenantOps name stays.
  await page.goto(`/w/${s.workspaceId}`);
  await expect(page.getByRole("img", { name: "Example Org logo" }).first()).toBeVisible();
  await expect(page.getByText("TenantOps").first()).toBeVisible();
  await expect(page.locator("header [data-brand=mark]")).toHaveCount(0);
  await shot(page, "shell-branded-light");

  // Pre-login page in a fresh context: published branding only, TenantOps still named.
  const anonCtx = await browser.newContext();
  const p2 = await anonCtx.newPage();
  await p2.goto(`${ORIGIN}/login`);
  const orgImg = p2.getByRole("img", { name: "Example Org logo" }).first();
  await expect(orgImg).toBeVisible();
  // Replacement on the sign-in page too: no T mark anywhere while a logo is saved.
  await expect(p2.locator("[data-brand=mark]")).toHaveCount(0);
  await expect(p2.getByRole("heading", { level: 1, name: "Sign in to TenantOps" })).toBeVisible();
  await axe(p2, "branded-login-light");
  await shot(p2, "login-branded-light");
  await p2.getByRole("button", { name: "Switch to dark theme" }).click();
  await expect(orgImg).toBeVisible(); // shown on the neutral plate, not inverted
  await axe(p2, "branded-login-dark");
  await shot(p2, "login-branded-dark");
  await p2.setViewportSize({ width: 390, height: 844 });
  await expect(p2.getByRole("img", { name: "Example Org logo" }).first()).toBeVisible();
  await noHorizontalOverflow(p2);
  await shot(p2, "login-branded-mobile-dark");
  await anonCtx.close();

  // Replace with a different image: the versioned URL changes.
  await page.goto("/admin");
  const before = await page.getByRole("img", { name: "Example Org logo" }).first().getAttribute("src");
  await page.getByLabel("Logo", { exact: true }).setInputFiles({
    name: "synthetic-logo-2.png",
    mimeType: "image/png",
    buffer: await sampleLogo(600, 120),
  });
  await page.getByRole("button", { name: "Save logo changes" }).click();
  await expect(page.getByText(/Saved: 600 x 120 px/)).toBeVisible();
  await page.reload();
  const after = await page.getByRole("img", { name: "Example Org logo" }).first().getAttribute("src");
  expect(after).not.toBe(before);

  // Reset restores TenantOps defaults everywhere.
  await page.getByRole("button", { name: "Reset to TenantOps default" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Reset to TenantOps default" }).click();
  // Wait for the reset itself (other slots already showed the default before it).
  await expect(page.getByText(/Saved: \d+ x \d+ px/)).toHaveCount(0);
  await expect(page.getByText("Using the TenantOps default")).toHaveCount(3);
  await expect.poll(async () => (await page.request.get("/api/branding/logo")).status()).toBe(404);
  // The T mark is back in the settings previews, the header and on the sign-in page.
  await expect(page.locator("[data-brand=mark]").first()).toBeVisible();
  await page.goto(`/w/${s.workspaceId}`);
  await expect(page.locator("header [data-brand=mark]").first()).toBeVisible();
  await expect(page.locator("header [data-brand=logo]")).toHaveCount(0);
  const anon2 = await browser.newContext();
  const p3 = await anon2.newPage();
  await p3.goto(`${ORIGIN}/login`);
  await expect(p3.locator("[data-brand=mark]:visible").first()).toBeVisible();
  await expect(p3.locator("[data-brand=logo]")).toHaveCount(0);
  await anon2.close();
});

/**
 * Measures painted header items: brand items (logo image, mark, visible wordmark) and the header
 * buttons (language, theme). Class-independent: elements are found by role and tag, and anything
 * smaller than 3 px (visually hidden text) is ignored.
 */
async function headerLayout(page: Page) {
  return page.evaluate(() => {
    const header = document.querySelector("body header");
    if (!header) throw new Error("no header");
    const box = (e: Element) => {
      const r = e.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, w: r.width, h: r.height };
    };
    const buttons = [...header.querySelectorAll("button")].map((b) => ({
      name: b.getAttribute("aria-label") ?? b.textContent ?? "",
      ...box(b),
    }));
    const inButton = (e: Element) => Boolean(e.closest("button"));
    const brand = [
      ...[...header.querySelectorAll("img")].map((e) => ({ kind: "logo", ...box(e) })),
      ...[...header.querySelectorAll("svg")]
        .filter((e) => !inButton(e))
        .map((e) => ({ kind: "mark", ...box(e) })),
      ...[...header.querySelectorAll("span, p")]
        .filter((e) => !inButton(e) && e.childElementCount === 0 && e.textContent?.trim() === "TenantOps")
        .map((e) => ({ kind: "wordmark", ...box(e) })),
    ].filter((b) => b.w > 2 && b.h > 2);
    return { vw: document.documentElement.clientWidth, buttons, brand };
  });
}

function expectNoOverlap(l: Awaited<ReturnType<typeof headerLayout>>, label: string) {
  expect(l.buttons.length, `${label}: header controls`).toBe(2);
  expect(
    l.brand.some((b) => b.kind === "logo"),
    `${label}: logo painted`,
  ).toBe(true);
  for (const btn of l.buttons) {
    expect(btn.left, `${label}: ${btn.name} inside viewport`).toBeGreaterThanOrEqual(0);
    expect(btn.right, `${label}: ${btn.name} inside viewport`).toBeLessThanOrEqual(l.vw + 0.5);
    for (const b of l.brand) {
      const overlap =
        Math.min(b.right, btn.right) - Math.max(b.left, btn.left) > 0.5 &&
        Math.min(b.bottom, btn.bottom) - Math.max(b.top, btn.top) > 0.5;
      expect(
        overlap,
        `${label}: ${b.kind} [${b.left}-${b.right}] overlaps ${btn.name} [${btn.left}-${btn.right}]`,
      ).toBe(false);
    }
  }
}

test("a saved wide organization logo never overlaps the sign-in header controls", async ({
  page,
  browser,
}) => {
  const s = state();
  await login(page, s.admin, s.password);
  // Synthetic wide wordmark-style logo (normalized to 1200 x 150 by the server).
  const wide = await sampleLogo(1600, 200);
  const saved = await page.request.post("/api/admin/branding/assets", {
    data: {
      kind: "logo",
      filename: "synthetic-wide.png",
      contentType: "image/png",
      data: wide.toString("base64"),
    },
    headers: { Origin: ORIGIN },
  });
  expect(saved.status()).toBe(200);
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  try {
    for (const width of [320, 360, 390, 768]) {
      await p.setViewportSize({ width, height: 800 });
      await p.goto(`${ORIGIN}/login`);
      await expect(p.getByRole("img", { name: "Example Org logo" }).first()).toBeVisible();
      const l = await headerLayout(p);
      expectNoOverlap(l, `en-light-${width}`);
      // Product identity stays visible in the card and footer, and the header name stays announced.
      await expect(p.getByRole("heading", { level: 1 })).toContainText("TenantOps");
      await expect(p.locator("footer")).toContainText("TenantOps");
      await expect(p.locator("body header").getByText("TenantOps", { exact: true })).toHaveCount(1);
      if (width >= 768)
        expect(
          l.brand.some((b) => b.kind === "wordmark"),
          "wordmark visible at 768",
        ).toBe(true);
      await noHorizontalOverflow(p);
    }
    await shot(p, "login-branded-header-768");
    // Dark theme and German at 320 px, switched through the real header controls.
    await p.setViewportSize({ width: 320, height: 800 });
    await p.goto(`${ORIGIN}/login`);
    await p.getByRole("button", { name: "Switch to dark theme" }).click();
    await p.getByRole("button", { name: /Change language/ }).click();
    await p.getByRole("menuitemradio", { name: "Deutsch" }).click();
    await expect(p.locator("html")).toHaveAttribute("lang", "de");
    await expect(p.getByRole("heading", { level: 1, name: "Bei TenantOps anmelden" })).toBeVisible();
    const dark = await headerLayout(p);
    expectNoOverlap(dark, "de-dark-320");
    expect(dark.buttons.map((b) => b.name).join(" ")).toMatch(/Sprache/);
    await noHorizontalOverflow(p);
    await shot(p, "login-branded-header-320-de-dark");
    await p.setViewportSize({ width: 360, height: 800 });
    expectNoOverlap(await headerLayout(p), "de-dark-360");
  } finally {
    await ctx.close();
    const r = await page.request.post("/api/admin/branding/assets/reset", {
      data: {},
      headers: { Origin: ORIGIN },
    });
    expect(r.status()).toBe(200);
  }
});

test("inventory tables: command bar, range status and detail panel focus return", async ({ page }) => {
  const s = state();
  await login(page, s.admin, s.password);
  for (const path of ["/users", "/licenses", "/sharepoint"]) {
    await page.goto(`/w/${s.workspaceId}${path}`);
    await expect(page.getByRole("button", { name: "Reload" }).first()).toBeVisible();
    await expect(
      page.getByText(/Showing \d+ to \d+ of \d+|No data has been collected yet\./).first(),
    ).toBeVisible();
  }
  await page.goto(`/w/${s.workspaceId}/users`);
  const first = page.locator("tbody tr td button").first();
  await expect(first).toBeVisible();
  await shot(page, "users-table");
  await first.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText("Last seen")).toBeVisible();
  await shot(page, "users-detail-panel");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(first).toBeFocused();
  // Search narrows the server-side result and offers a clear action.
  await page
    .getByRole("textbox", { name: /^Search: / })
    .first()
    .fill("zz-no-such-user");
  await page.keyboard.press("Enter");
  await expect(page.getByText("No items match the current filters.")).toBeVisible();
  await page.getByRole("button", { name: "Clear filters" }).first().click();
  await expect(page.getByText(/Showing 1 to \d+ of \d+/)).toBeVisible();
});
