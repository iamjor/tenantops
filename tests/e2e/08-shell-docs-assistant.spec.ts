import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { login, noHorizontalOverflow, state } from "./helpers";

const ORIGIN = `http://127.0.0.1:${Number(process.env.E2E_PORT ?? 3998)}`;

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

async function prefs(page: Page, body: { theme?: "light" | "dark"; locale?: "en" | "de" }) {
  const r = await page.request.post("/api/account/preferences", { data: body, headers: { Origin: ORIGIN } });
  expect(r.ok()).toBe(true);
}

test.describe("application shell", () => {
  test("top bar, grouped navigation, breadcrumb and keyboard behavior", async ({ page }) => {
    const s = state();
    await login(page, s.admin, s.password);
    await prefs(page, { theme: "light", locale: "en" });
    await page.goto(`/w/${s.workspaceId}`);
    const header = page.getByRole("banner");
    await expect(header.getByRole("link", { name: "Assistant" })).toBeVisible();
    await expect(header.getByRole("button", { name: /Switch workspace/ })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Breadcrumb" })).toContainText("Dashboard");
    await expect(page.locator("#app-sidebar").getByText("Monitor")).toBeVisible();
    await axe(page, "dashboard-en-light");
    await shot(page, "shell-dashboard-desktop-en-light");

    // Collapse and expand the navigation from the top bar; the state is announced via aria-expanded.
    const toggle = header.getByRole("button", { name: "Collapse sidebar" });
    await toggle.click();
    await expect(header.getByRole("button", { name: "Expand sidebar" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    await header.getByRole("button", { name: "Expand sidebar" }).click();

    await page.goto(`/w/${s.workspaceId}/users`);
    await expect(page.getByRole("navigation", { name: "Breadcrumb" })).toContainText("Users and guests");

    await prefs(page, { theme: "dark", locale: "de" });
    await page.goto(`/w/${s.workspaceId}`);
    await expect(page.locator("html")).toHaveAttribute("lang", "de");
    await axe(page, "dashboard-de-dark");
    await shot(page, "shell-dashboard-desktop-de-dark");
    await page.goto(`/w/${s.workspaceId}/users`);
    await page.locator("tbody tr td button").first().click();
    await expect(page.getByRole("dialog")).toBeVisible();
    await shot(page, "inventory-users-detail-desktop-de-dark");
    await page.keyboard.press("Escape");

    // 320 px: compact top bar, drawer navigation with Escape and focus return.
    await prefs(page, { theme: "light", locale: "en" });
    await page.setViewportSize({ width: 320, height: 800 });
    await page.goto(`/w/${s.workspaceId}`);
    await noHorizontalOverflow(page);
    await shot(page, "shell-dashboard-320-en-light");
    const menu = page.getByRole("button", { name: "Open navigation" });
    await menu.click();
    const drawer = page.getByRole("dialog", { name: "Main navigation" });
    await expect(drawer).toBeVisible();
    await expect(drawer.getByRole("link", { name: "Licenses" })).toBeVisible();
    await shot(page, "shell-navigation-drawer-320-en-light");
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    await expect(menu).toBeFocused();
    await page.goto(`/w/${s.workspaceId}/licenses`);
    await noHorizontalOverflow(page);
    await shot(page, "inventory-licenses-320-en-light");
    await page.setViewportSize({ width: 1280, height: 800 });
  });

  test("administration and settings use section navigation", async ({ page }) => {
    const s = state();
    await login(page, s.admin, s.password);
    await page.goto("/admin");
    const sections = page.getByRole("navigation", { name: "On this page" });
    await expect(sections.getByRole("link", { name: "Organization logo" })).toBeVisible();
    // Scan at the top of the page: after an anchor jump the sticky top bar covers content above
    // the target section, which axe reports as obscured targets.
    await axe(page, "admin-light");
    await shot(page, "admin-desktop-en-light");
    await sections.getByRole("link", { name: "Workspaces" }).click();
    await expect(page).toHaveURL(/#workspaces$/);
    await page.setViewportSize({ width: 320, height: 800 });
    await page.goto("/admin");
    await noHorizontalOverflow(page);
    await shot(page, "admin-320-en-light");
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`/w/${s.workspaceId}/settings`);
    await expect(
      page.getByRole("navigation", { name: "On this page" }).getByRole("link", { name: "Protected targets" }),
    ).toBeVisible();
  });
});

test.describe("assistant workspace", () => {
  test("configured provider shows a chat workspace with starter questions", async ({ page }) => {
    const s = state();
    await login(page, s.admin, s.password);
    await prefs(page, { theme: "light", locale: "en" });
    await page.goto(`/w/${s.workspaceId}/assistant`);
    await expect(page.getByRole("list", { name: "Suggested questions" })).toBeVisible();
    await page.getByRole("button", { name: "Which subscriptions have the least headroom?" }).click();
    await expect(page.getByLabel("Message")).toHaveValue("Which subscriptions have the least headroom?");
    await axe(page, "assistant-configured-light");
    await shot(page, "assistant-configured-desktop-en-light");
    await page.getByRole("button", { name: "Send" }).click();
    await expect(page.getByText(/Answered by test/)).toBeVisible({ timeout: 30_000 });
    await shot(page, "assistant-configured-answer-desktop-en-light");
    await prefs(page, { theme: "dark", locale: "de" });
    await page.setViewportSize({ width: 320, height: 800 });
    await page.goto(`/w/${s.workspaceId}/assistant`);
    await noHorizontalOverflow(page);
    await axe(page, "assistant-configured-320-de-dark");
    await shot(page, "assistant-configured-320-de-dark");
    await prefs(page, { theme: "light", locale: "en" });
    await page.setViewportSize({ width: 1280, height: 800 });
  });

  test("no provider shows an informative empty state and never a fabricated answer", async ({ page }) => {
    const s = state();
    await login(page, s.admin, s.password);
    await prefs(page, { theme: "dark", locale: "en" });
    await page.goto(`/w/${s.otherWorkspaceId}/assistant`);
    await expect(page.getByText("The assistant is not set up yet")).toBeVisible();
    await expect(page.getByRole("link", { name: "Open AI and MCP settings" })).toHaveAttribute(
      "href",
      `/w/${s.otherWorkspaceId}/integrations`,
    );
    await expect(page.getByRole("link", { name: "Read the assistant guide" })).toHaveAttribute(
      "href",
      "/docs/guides/assistant",
    );
    await expect(page.getByLabel("Message")).toBeDisabled();
    await expect(page.getByRole("button", { name: "Send" })).toBeDisabled();
    await expect(page.getByText(/Answered by/)).toHaveCount(0);
    await axe(page, "assistant-unconfigured-dark");
    await shot(page, "assistant-unconfigured-desktop-en-dark");
    await prefs(page, { theme: "light", locale: "de" });
    await page.setViewportSize({ width: 320, height: 800 });
    await page.goto(`/w/${s.otherWorkspaceId}/assistant`);
    await expect(page.getByText("Der Assistent ist noch nicht eingerichtet")).toBeVisible();
    await noHorizontalOverflow(page);
    await shot(page, "assistant-unconfigured-320-de-light");
    await prefs(page, { theme: "light", locale: "en" });
    await page.setViewportSize({ width: 1280, height: 800 });
  });
});

test.describe("knowledge center", () => {
  test("navigation, search, table of contents, code copy and diagrams", async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: ORIGIN });
    const s = state();
    await login(page, s.admin, s.password);
    await prefs(page, { theme: "light", locale: "en" });
    await page.goto("/docs");
    await expect(page.getByRole("heading", { level: 1, name: "Overview" })).toBeVisible();
    const nav = page.getByRole("navigation", { name: "Browse documentation" }).last();
    await nav.getByRole("link", { name: "Module coverage index" }).click();
    await expect(page).toHaveURL(/\/docs\/guides\/coverage$/);
    await page.locator("article").getByRole("link", { name: "SharePoint", exact: true }).first().click();
    await expect(page).toHaveURL(/\/docs\/guides\/sharepoint$/);
    // Below the 2xl breakpoint the table of contents is a collapsible panel above the article.
    await page.locator("article summary", { hasText: "On this page" }).click();
    const toc = page.getByRole("navigation", { name: "On this page" });
    await expect(toc).toBeVisible();
    await toc.getByRole("link", { name: "Troubleshooting" }).click();
    await expect(page).toHaveURL(/#troubleshooting$/);

    // Search finds a guide section and links to its anchor.
    await page.getByRole("searchbox", { name: "Search documentation" }).fill("protected targets");
    const results = page.getByRole("list", { name: /results/ });
    await expect(results).toBeVisible();
    await results.getByRole("link").first().click();
    await expect(page).toHaveURL(/\/docs\/.+/);

    // Code block copy button.
    await page.goto("/docs/guides/getting-started");
    await page.getByRole("button", { name: "Copy code to clipboard" }).first().click();
    await expect(page.getByRole("button", { name: "Copied" }).first()).toBeVisible();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    expect(copied).toContain("bootstrap-admin");

    // Diagrams render locally as accessible SVG with a text alternative.
    await page.goto("/docs/architecture");
    const figures = page.getByRole("img", { name: /System context|Containers|Authentication/ });
    await expect(figures.first()).toBeVisible();
    expect(await page.locator("figure svg[role=img]").count()).toBeGreaterThanOrEqual(7);
    await expect(page.getByText("Text description of the flows").first()).toBeVisible();
    await axe(page, "docs-architecture-light");
    await shot(page, "docs-architecture-desktop-en-light");
    await prefs(page, { theme: "dark", locale: "en" });
    // A hash-only change would not reload the page, so load another page first.
    await page.goto("/docs/index");
    await page.goto("/docs/architecture#ai-and-mcp-boundaries");
    await expect(page.locator("html")).toHaveClass(/dark/);
    await axe(page, "docs-architecture-dark");
    await shot(page, "docs-architecture-desktop-en-dark");
    await prefs(page, { theme: "light", locale: "de" });
    await page.goto("/docs/guides/sharepoint");
    await expect(page.getByText(/Die Dokumentation ist auf Englisch verfasst/)).toBeVisible();
    await shot(page, "docs-guide-desktop-de-light");
    await page.setViewportSize({ width: 320, height: 800 });
    await page.goto("/docs/guides/operations-and-approvals");
    await noHorizontalOverflow(page);
    await shot(page, "docs-guide-320-de-light");
    await prefs(page, { theme: "light", locale: "en" });
    await page.setViewportSize({ width: 1280, height: 800 });
  });

  test("audience: standard users see guides but not installation pages", async ({ page }) => {
    const s = state();
    await login(page, s.operator, s.password);
    await page.goto("/docs/guides/users-and-guests");
    await expect(page.getByRole("heading", { level: 1, name: "Users and guests" })).toBeVisible();
    const nav = page.getByRole("navigation", { name: "Browse documentation" }).last();
    await expect(nav.getByRole("link", { name: "Deployment and updates" })).toHaveCount(0);
    const res = await page.goto("/docs/deployment");
    expect(res?.status()).toBe(404);
    const search = await page.request.get("/api/docs/search?q=pg_dump");
    expect(search.ok()).toBe(true);
    const items = (await search.json()).items as Array<{ slug: string }>;
    expect(items.some((i) => ["deployment", "backup-restore", "operations"].includes(i.slug))).toBe(false);
    expect((await page.request.get("/docs?doc=index", { maxRedirects: 0 })).status()).toBe(307);
  });

  test("an account without a workspace can read onboarding and account guides", async ({ page }) => {
    const s = state();
    await login(page, s.outsider, s.password);
    await page.goto("/docs/guides/account-and-sessions");
    await expect(page.getByRole("heading", { level: 1, name: "Your account and sessions" })).toBeVisible();
    expect((await page.request.get("/api/docs/search?q=recovery")).ok()).toBe(true);
    // Unauthenticated access to documentation and search is refused.
    const anon = await page.context().browser()!.newContext();
    const p2 = await anon.newPage();
    expect((await p2.request.get(`${ORIGIN}/api/docs/search?q=recovery`)).status()).toBe(401);
    await p2.goto(`${ORIGIN}/docs/index`);
    await expect(p2).toHaveURL(/\/login/);
    await anon.close();
  });
});
