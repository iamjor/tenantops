import { test, expect } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { login, noHorizontalOverflow, state } from "./helpers";

const PAGES = [
  "",
  "/users",
  "/licenses",
  "/sharepoint",
  "/findings",
  "/tasks",
  "/jobs",
  "/connection",
  "/assistant",
  "/identity",
];

async function axe(page: import("@playwright/test").Page, label: string) {
  // After a locale switch the page refreshes; scan the settled document, not the transition.
  await expect(page).toHaveTitle(/TenantOps/);
  const r = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  const serious = r.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(serious.map((v) => `${label}: ${v.id} (${v.nodes.length}) ${v.nodes[0]?.target.join(" ")}`)).toEqual(
    [],
  );
}

test("login page passes automated accessibility checks in both themes and languages", async ({ page }) => {
  await page.goto("/login");
  await axe(page, "login-en-light");
  await page.getByRole("button", { name: "Switch to dark theme" }).click();
  await axe(page, "login-en-dark");
  await page.getByRole("button", { name: /Change language/ }).click();
  await page.getByRole("menuitemradio", { name: "Deutsch" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "de");
  await axe(page, "login-de-dark");
  await page.getByRole("button", { name: "Zum hellen Design wechseln" }).click();
  await page.getByRole("button", { name: /Sprache ändern/ }).click();
  await page.getByRole("menuitemradio", { name: "English" }).click();
});

test("application pages pass automated accessibility checks (light and dark)", async ({ page }) => {
  const s = state();
  await login(page, s.admin, s.password);
  for (const theme of ["light", "dark"] as const) {
    await page.request.post("/api/account/preferences", {
      data: { theme },
      headers: { Origin: "http://127.0.0.1:3998" },
    });
    for (const p of PAGES) {
      await page.goto(`/w/${s.workspaceId}${p}`);
      await page.waitForLoadState("networkidle");
      await axe(page, `${p || "/"}-${theme}`);
    }
  }
  await page.request.post("/api/account/preferences", {
    data: { theme: "light", locale: "de" },
    headers: { Origin: "http://127.0.0.1:3998" },
  });
  for (const p of ["", "/sharepoint", "/tasks"]) {
    await page.goto(`/w/${s.workspaceId}${p}`);
    await page.waitForLoadState("networkidle");
    await axe(page, `${p || "/"}-de`);
  }
  await page.request.post("/api/account/preferences", {
    data: { locale: "en" },
    headers: { Origin: "http://127.0.0.1:3998" },
  });
});

for (const width of [320, 390, 768, 1024, 1440]) {
  test(`no page-level horizontal overflow at ${width}px`, async ({ page }) => {
    const s = state();
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/login");
    await noHorizontalOverflow(page);
    await login(page, s.admin, s.password);
    for (const p of ["", "/users", "/sharepoint", "/tasks", "/connection"]) {
      await page.goto(`/w/${s.workspaceId}${p}`);
      await page.waitForLoadState("networkidle");
      await noHorizontalOverflow(page);
    }
    if (width < 768) {
      await page.getByRole("button", { name: "Open navigation" }).click();
      const nav = page.getByRole("dialog", { name: "Main navigation" });
      await expect(nav).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(nav).toBeHidden();
    }
  });
}

test("keyboard: skip link moves focus to main content", async ({ page }) => {
  const s = state();
  await login(page, s.admin, s.password);
  await page.goto(`/w/${s.workspaceId}`);
  await page.keyboard.press("Tab");
  await expect(page.getByRole("link", { name: "Skip to main content" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/#main$/);
});
