import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { login, noHorizontalOverflow, state } from "./helpers";

// The seed ran a file version scan and an experimental recycle bin read for two synthetic sites.
const shot = (page: Page, name: string) =>
  page.screenshot({ path: `test-results/previews/${name}.png`, fullPage: true });

async function axe(page: Page, label: string) {
  const r = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  const serious = r.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(serious.map((v) => `${label}: ${v.id} ${v.nodes[0]?.target.join(" ")}`)).toEqual([]);
}

test("scoped version scan, versions view, beta explanation and opt-in", async ({ page }) => {
  const s = state();
  await login(page, s.admin, s.password);
  await page.goto(`/w/${s.workspaceId}/sharepoint`);
  const panel = page.getByRole("tabpanel");
  await expect(panel.getByRole("button", { name: "IT Operations" })).toBeVisible();

  // Scope selection: two sites, then the scope, estimate and limits before anything is queued.
  await panel.getByRole("checkbox", { name: /IT Operations/ }).check();
  await panel.getByRole("checkbox", { name: /Legal/ }).check();
  await page.getByRole("button", { name: "Scan file versions" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByText("Selected sites: 2 of at most 5")).toBeVisible();
  await expect(dialog.getByText(/Limits per scan: 5 sites, 10 libraries per site/)).toBeVisible();
  await expect(dialog.getByText(/files in the usage report/).first()).toBeVisible();
  await axe(page, "versions-dialog");
  await shot(page, "deep-versions-dialog-en-light");
  await dialog.getByRole("button", { name: "Close" }).click();

  // Experimental read: explanation first, button disabled until the operator opts in.
  await page.getByRole("button", { name: "Experimental recycle-bin read" }).click();
  const beta = page.getByRole("dialog");
  await expect(beta.getByText(/Microsoft Graph beta APIs can change/)).toBeVisible();
  const submit = beta.getByRole("button", { name: "Queue experimental read" });
  await expect(submit).toBeDisabled();
  await beta.getByLabel(/I understand that this is an experimental beta read/).check();
  await expect(submit).toBeEnabled();
  await axe(page, "beta-dialog");
  await beta.getByRole("button", { name: "Close" }).click();

  // Queue the version scan with the keyboard and land on its job.
  await page.getByRole("button", { name: "Scan file versions" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Queue version scan" }).focus();
  await page.keyboard.press("Enter");
  await page.waitForURL(/\/jobs\//);
  await expect(
    page.locator("ol > li span.font-medium", { hasText: "sharepoint.file_versions" }),
  ).toBeVisible();

  // Versions view from the seeded scan: unknown current version stays unknown.
  await page.goto(`/w/${s.workspaceId}/sharepoint`);
  await page.getByRole("tab", { name: "File versions" }).click();
  const versions = page.getByRole("tabpanel");
  await expect(versions.getByText(/Version metadata from operator-selected scans/)).toBeVisible();
  await versions.getByRole("textbox").first().fill("Synthetic file 2.docx");
  await versions.getByRole("button", { name: "Search" }).click();
  const row = versions.locator("tbody tr").first();
  await expect(row).toContainText("Unknown");
  await versions.getByRole("textbox").first().fill("Synthetic file 3.docx");
  await versions.getByRole("button", { name: "Search" }).click();
  await expect(versions.locator("tbody tr").first()).toContainText("3.0");
  await versions.locator("tbody tr").first().getByRole("button").first().click();
  await expect(page.getByRole("dialog").getByText(/isCurrent: true/)).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
  await axe(page, "versions-light");
  await shot(page, "deep-versions-tab-en-light");

  // Beta recycle bin tab: warning, stage not reported, no selection for cleanup.
  await page.getByRole("tab", { name: "Recycle bin (Graph beta)" }).click();
  const rb = page.getByRole("tabpanel");
  await expect(rb.getByText(/does not prove that the first and second stage are empty/)).toBeVisible();
  await expect(rb.getByText("Not reported").first()).toBeVisible();
  await expect(rb.locator("tbody input[type=checkbox]")).toHaveCount(0);

  await page.getByRole("button", { name: "Switch to dark theme" }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await axe(page, "recycle-beta-dark");
  await page.setViewportSize({ width: 320, height: 800 });
  await noHorizontalOverflow(page);
  await shot(page, "deep-recycle-beta-320-en-dark");
  await page.getByRole("button", { name: "Switch to light theme" }).click();
  await page.setViewportSize({ width: 1280, height: 800 });

  // Job details of the seeded scan: bounded counts, no file names in the diagnostics block.
  await page.goto(`/w/${s.workspaceId}/jobs/${s.versionJobId}`);
  const st = page.locator("ol > li", { has: page.locator("span.font-medium") }).filter({
    hasText: "sharepoint.file_versions",
  });
  await st.getByText("View details").click();
  await expect(st.getByText(/of 2 read completely|read completely/).first()).toBeVisible();
  await expect(st.locator("pre")).not.toContainText("Synthetic file");

  await page.getByRole("button", { name: /Change language/ }).click();
  await page.getByRole("menuitemradio", { name: "Deutsch" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "de");
  await page.goto(`/w/${s.workspaceId}/sharepoint`);
  await page.getByRole("tab", { name: "Dateiversionen" }).click();
  await expect(page.getByRole("tabpanel").getByText(/Versionsmetadaten/)).toBeVisible();
  await shot(page, "deep-versions-tab-de-light");
  await page.getByRole("button", { name: /Sprache ändern/ }).click();
  await page.getByRole("menuitemradio", { name: "English" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");

  // The ordinary refresh route refuses deep-scan sources.
  const r = await page.request.post(`/api/w/${s.workspaceId}/refresh`, {
    data: { sources: ["sharepoint.recycle_bin_beta"] },
    headers: { origin: new URL(page.url()).origin },
  });
  expect(r.status()).toBe(422);
  expect((await r.json()).error.reason).toBe("deep_scan_route_required");
});
