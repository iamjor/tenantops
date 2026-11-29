import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { login, noHorizontalOverflow, state } from "./helpers";

// The seed collected the demo tenant (including groups) and ran a scoped file version scan.
const shot = (page: Page, name: string) =>
  page.screenshot({ path: `test-results/previews/${name}.png`, fullPage: true });

async function axe(page: Page, label: string) {
  const r = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  const serious = r.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(serious.map((v) => `${label}: ${v.id} ${v.nodes[0]?.target.join(" ")}`)).toEqual([]);
}

test("capability table separates support, connection and evidence; groups show read status", async ({
  page,
}) => {
  const s = state();
  await login(page, s.admin, s.password);
  await page.goto(`/w/${s.workspaceId}/connection`);
  const table = page.getByRole("region", { name: /capabilit/i }).locator("table");
  await expect(table.getByRole("columnheader", { name: "Product support" })).toBeVisible();
  await expect(table.getByRole("columnheader", { name: "This connection" })).toBeVisible();
  const versions = table.locator("tr", { hasText: "File versions (scoped scan)" });
  await expect(versions).toContainText("Verified for selected sites");
  await expect(versions).toContainText("selected sites only");
  await expect(table.locator("tr", { hasText: "Recycle bin (Graph beta, experimental)" })).toContainText(
    "Experimental (beta API)",
  );
  // The native version report is presented as a remote write needing the write app.
  await expect(table.locator("tr", { hasText: "Version storage analysis" })).toContainText(/remote write/i);
  // Keyboard: the scrollable table region is focusable.
  await page.getByRole("region", { name: /capabilit/i }).focus();
  await expect(page.getByRole("region", { name: /capabilit/i })).toBeFocused();
  await axe(page, "capabilities-light");
  await shot(page, "capabilities-en-light");

  await page.getByRole("button", { name: "Switch to dark theme" }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await axe(page, "capabilities-dark");
  await page.setViewportSize({ width: 320, height: 800 });
  await noHorizontalOverflow(page);
  await page.getByRole("button", { name: "Switch to light theme" }).click();
  await page.setViewportSize({ width: 1280, height: 800 });

  // Groups: counts where the reads completed, never a guessed zero.
  await page.goto(`/w/${s.workspaceId}/groups`);
  const panel = page.getByRole("tabpanel").first();
  await expect(panel.locator("tbody tr").first()).toBeVisible();
  await expect(panel.getByRole("columnheader", { name: /Owners/ })).toBeVisible();
  await axe(page, "groups-light");
  await shot(page, "groups-en-light");

  await page.getByRole("button", { name: /Change language/ }).click();
  await page.getByRole("menuitemradio", { name: "Deutsch" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "de");
  await page.goto(`/w/${s.workspaceId}/connection`);
  await expect(page.getByRole("columnheader", { name: "Produktunterstützung" })).toBeVisible();
  await expect(page.getByText("Für ausgewählte Websites bestätigt").first()).toBeVisible();
  await shot(page, "capabilities-de-light");
  await page.getByRole("button", { name: /Sprache ändern/ }).click();
  await page.getByRole("menuitemradio", { name: "English" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
});
