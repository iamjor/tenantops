import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { login, noHorizontalOverflow, state } from "./helpers";

// The seed stored three report rows without identifiers for the usage and Teams reports and ran a
// Graph library scan for two synthetic sites.
const shot = (page: Page, name: string) =>
  page.screenshot({ path: `test-results/previews/${name}.png`, fullPage: true });

async function axe(page: Page, label: string) {
  const r = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  const serious = r.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(serious.map((v) => `${label}: ${v.id} ${v.nodes[0]?.target.join(" ")}`)).toEqual([]);
}

test("report rows without ID, Teams activity, Graph libraries and the optional admin storage card", async ({
  page,
}) => {
  const s = state();
  await login(page, s.admin, s.password);

  // SharePoint: rows without a usable site id, labelled as not inventory.
  await page.goto(`/w/${s.workspaceId}/sharepoint`);
  await page.getByRole("tab", { name: "Usage report rows without ID" }).click();
  const rows = page.getByRole("tabpanel");
  await expect(rows.getByText(/They are not inventory/)).toBeVisible();
  await expect(rows.locator("tbody tr")).toHaveCount(3);
  await expect(rows.locator("tbody").getByText("Nil GUID").first()).toBeVisible();
  await expect(rows.locator("tbody input[type=checkbox]")).toHaveCount(0);
  await rows.getByLabel("Why no ID").selectOption("blank");
  await expect(rows.locator("tbody tr")).toHaveCount(1); // the empty-state row
  await rows.getByLabel("Why no ID").selectOption("");
  const csv = await (
    await page.request.get(`/api/w/${s.workspaceId}/report-rows/sharepoint.site_usage/export`)
  ).text();
  expect(csv.split("\n")[0]).toContain("snapshotRow");
  expect(csv.split("\n")[0]).toContain("reason");
  await axe(page, "usage-rows-light");
  await shot(page, "usage-rows-en-light");

  // Graph libraries with the drive quota as reported.
  await page.getByRole("tab", { name: "Libraries (Graph)" }).click();
  const libs = page.getByRole("tabpanel");
  await expect(libs.getByText(/Graph does not document what that quota covers/)).toBeVisible();
  await expect(libs.locator("tbody").getByText("Documents").first()).toBeVisible();
  await expect(libs.getByRole("columnheader", { name: /Drive quota used/ })).toBeVisible();

  // Groups: Teams activity and Teams rows without ID.
  await page.goto(`/w/${s.workspaceId}/groups`);
  await page.getByRole("tab", { name: "Teams activity" }).click();
  await expect(page.getByRole("tabpanel").locator("tbody tr").first()).toBeVisible();
  await page.getByRole("tab", { name: "Teams report rows without ID" }).click();
  await expect(page.getByRole("tabpanel").getByText("E2E anonymous team 1")).toBeVisible();
  await page.getByRole("button", { name: "Switch to dark theme" }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await axe(page, "teams-rows-dark");
  await page.setViewportSize({ width: 320, height: 800 });
  await noHorizontalOverflow(page);
  await shot(page, "teams-rows-320-en-dark");
  await page.getByRole("button", { name: "Switch to light theme" }).click();
  await page.setViewportSize({ width: 1280, height: 800 });

  // Connection: the optional, separate admin storage credential is explained (demo is fixed).
  await page.goto(`/w/${s.workspaceId}/connection`);
  await expect(
    page.getByRole("heading", { name: "Optional: tenant admin storage (separate app)" }),
  ).toBeVisible();
  await expect(page.getByText(/never as a fallback for other sources and never for changes/)).toBeVisible();

  await page.getByRole("button", { name: /Change language/ }).click();
  await page.getByRole("menuitemradio", { name: "Deutsch" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "de");
  await page.goto(`/w/${s.workspaceId}/sharepoint`);
  await page.getByRole("tab", { name: "Nutzungsberichtszeilen ohne ID" }).click();
  await expect(page.getByRole("tabpanel").getByText(/Sie sind kein Inventar/)).toBeVisible();
  await page.getByRole("button", { name: /Sprache ändern/ }).click();
  await page.getByRole("menuitemradio", { name: "English" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
});
