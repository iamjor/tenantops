import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { login, noHorizontalOverflow, state } from "./helpers";

// The seed gives the demo workspace a failed latest admin-storage attempt (earlier data kept),
// usage report rows with concealed URLs and a PowerShell failure step with secret-like fields.
const LEAKS = ["E2E-RAW-PROVIDER-MESSAGE", "E2E-SYNTHETIC-CERT"];

const shot = (page: Page, name: string) =>
  page.screenshot({ path: `test-results/previews/${name}.png`, fullPage: true });

async function axe(page: Page, label: string) {
  const r = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  const serious = r.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(serious.map((v) => `${label}: ${v.id} ${v.nodes[0]?.target.join(" ")}`)).toEqual([]);
}

test("sites from Graph with separate storage status, concealed usage rows and PowerShell diagnostics", async ({
  page,
}) => {
  const s = state();
  await login(page, s.admin, s.password);
  await page.goto(`/w/${s.workspaceId}/sharepoint`);
  const panel = page.getByRole("tabpanel");
  // Graph site list, with storage detail named by source.
  await expect(panel.getByRole("button", { name: "IT Operations" })).toBeVisible();
  await expect(panel.getByText("SharePoint admin").first()).toBeVisible();
  // Each detail source keeps its own status; the failed admin attempt is not hidden.
  const related = panel.getByRole("list", { name: "Optional detail sources" });
  await expect(related.getByRole("listitem").filter({ hasText: "Site storage" })).toContainText(
    "Last attempt failed",
  );
  await expect(related.getByRole("listitem").filter({ hasText: "Site usage report" })).toContainText(
    "Last attempt incomplete",
  );
  await axe(page, "sites-light");
  await shot(page, "sp-sites-desktop-en-light");

  // Keyboard: move from the Sites tab to the Usage report tab with the arrow keys.
  // Radix moves roving focus in a timer after each key and activates the tab, so wait for every
  // step: pressing the next key before focus has moved targets the same tab twice.
  await page.getByRole("tab", { name: "Sites" }).focus();
  for (const name of ["Recycle bin", "Libraries", "Usage report"]) {
    await page.keyboard.press("ArrowRight");
    await expect(page.getByRole("tab", { name, exact: true })).toBeFocused();
  }
  await page.keyboard.press("Enter");
  const usage = page.getByRole("tabpanel");
  await usage.getByLabel("URL").selectOption("true");
  await expect(usage.locator("tbody tr")).toHaveCount(2);
  await expect(usage.locator("tbody").getByText("Concealed by report privacy").first()).toBeVisible();
  await expect(usage.getByText("c0000000-0000-4000-8000-000000000001")).toBeVisible();
  // No cleanup selection on report rows.
  await expect(usage.locator("tbody input[type=checkbox]")).toHaveCount(0);
  await axe(page, "usage-light");

  await page.getByRole("button", { name: "Switch to dark theme" }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await axe(page, "usage-dark");
  await page.setViewportSize({ width: 320, height: 800 });
  await noHorizontalOverflow(page);
  await shot(page, "sp-usage-320-en-dark");
  await page.getByRole("button", { name: "Switch to light theme" }).click();
  await page.setViewportSize({ width: 1280, height: 800 });

  // CSV keeps the concealed state explicit and adds the storage source for sites.
  const usageCsv = await (
    await page.request.get(
      `/api/w/${s.workspaceId}/inventory/sharepoint.site_usage/export?f.urlConcealed=true`,
    )
  ).text();
  expect(usageCsv.split("\n")[0]).toContain("urlConcealed");
  expect(usageCsv).toContain("c0000000-0000-4000-8000-000000000002");
  const sitesCsv = await (
    await page.request.get(`/api/w/${s.workspaceId}/inventory/sharepoint.sites/export`)
  ).text();
  expect(sitesCsv.split("\n")[0]).toContain("storageSource");
  const api = await (
    await page.request.get(`/api/w/${s.workspaceId}/inventory/sharepoint.sites?pageSize=5`)
  ).text();
  for (const leak of LEAKS) expect(api + usageCsv + sitesCsv).not.toContain(leak);

  // PowerShell failure details: bounded category and stage, older step without an execution count.
  await page.goto(`/w/${s.workspaceId}/jobs/${s.partialJobId}`);
  const step = page.locator("ol > li", { has: page.locator("span.font-medium") }).filter({
    hasText: "sharepoint.storage",
  });
  await step.getByText("View details").click();
  await expect(
    step.getByText("The service refused the authenticated request (role or permission not sufficient)"),
  ).toBeVisible();
  await expect(step.getByText("Reading data")).toBeVisible();
  await expect(step.getByText("Not recorded")).toBeVisible();
  const html = await page.content();
  for (const leak of LEAKS) expect(html).not.toContain(leak);
  await axe(page, "job-ps-light");

  await page.getByRole("button", { name: /Change language/ }).click();
  await page.getByRole("menuitemradio", { name: "Deutsch" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "de");
  await expect(step.getByText("Daten lesen")).toBeVisible();
  await page.goto(`/w/${s.workspaceId}/sharepoint`);
  await expect(page.getByText("SharePoint-Verwaltung").first()).toBeVisible();
  await shot(page, "sp-sites-desktop-de-light");
  await page.getByRole("button", { name: /Sprache ändern/ }).click();
  await page.getByRole("menuitemradio", { name: "English" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");
});
