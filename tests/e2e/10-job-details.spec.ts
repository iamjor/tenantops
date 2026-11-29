import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { login, noHorizontalOverflow, state } from "./helpers";

// The seed adds a finished refresh with a complete, a partial and a failed step. The failed step's
// stored detail contains synthetic secret-like fields that must never reach the page.
const LEAKS = ["E2E-RAW-PROVIDER-MESSAGE", "E2E-SYNTHETIC-TOKEN-VALUE", "E2E-SYNTHETIC-SIG"];

const shot = (page: Page, name: string) =>
  page.screenshot({ path: `test-results/previews/${name}.png`, fullPage: true });

async function axe(page: Page, label: string) {
  const r = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  const serious = r.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(serious.map((v) => `${label}: ${v.id} ${v.nodes[0]?.target.join(" ")}`)).toEqual([]);
}

test("job steps: partial and failed states, keyboard details, safe diagnostics", async ({
  page,
  browser,
}) => {
  const s = state();
  await login(page, s.admin, s.password);
  await page.goto(`/w/${s.workspaceId}/jobs/${s.partialJobId}`);
  const steps = page.locator("ol > li", { has: page.locator("span.font-medium") });
  const partial = steps.filter({ hasText: "intune.device_policy_states" });
  const failed = steps.filter({ hasText: "entra.risky_users" });
  // The state badge sits in the step's header row; the details panel repeats outcome words.
  const header = (step: typeof partial) => step.locator(":scope > div").first();
  await expect(header(partial).getByText("Partial", { exact: true })).toBeVisible();
  await expect(header(failed).getByText("Failed", { exact: true })).toBeVisible();
  await expect(
    header(steps.filter({ hasText: "intune.managed_devices" })).getByText("Succeeded"),
  ).toBeVisible();

  // Keyboard: focus the disclosure and open it with Enter.
  const summary = partial.getByText("View details");
  await summary.focus();
  await expect(summary).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(partial.locator("details")).toHaveAttribute("open", "");
  await expect(partial.getByText(/Partially collected: 3 items\./)).toBeVisible();
  await expect(partial.getByText("3 succeeded, 0 pending, 1 unsuccessful of 4")).toBeVisible();
  await expect(partial.getByText("Forbidden (403): 1")).toBeVisible();
  await expect(partial.getByText("2 throttled requests, longest wait 3 s")).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(partial.locator("details")).not.toHaveAttribute("open", "");

  await failed.getByText("View details").click();
  await expect(failed.getByText("Collection failed. Earlier data is kept.")).toBeVisible();
  await expect(failed.getByText("Authorization_RequestDenied").first()).toBeVisible();
  const html = await page.content();
  for (const leak of LEAKS) expect(html).not.toContain(leak);
  // Rows without a usable identifier are not inventory, but they are kept as report rows.
  const usage = steps.filter({ hasText: "sharepoint.site_usage" });
  await expect(header(usage).getByText("Partial", { exact: true })).toBeVisible();
  await usage.getByText("View details").click();
  await expect(
    usage.getByText(/not added to inventory and are listed in the report rows without ID tab/),
  ).toBeVisible();
  await expect(usage.getByText(/3 read, 0 added to inventory, 3 without usable ID/)).toBeVisible();
  await expect(usage.getByText(/not stored/)).toHaveCount(0);
  await partial.getByText("View details").click();
  await axe(page, "job-details-light");
  await shot(page, "job-details-desktop-en-light");

  await page.getByRole("button", { name: "Switch to dark theme" }).click();
  await expect(page.locator("html")).toHaveClass(/dark/);
  await axe(page, "job-details-dark");

  await page.setViewportSize({ width: 320, height: 800 });
  await noHorizontalOverflow(page);
  await shot(page, "job-details-320-en-dark");
  await page.getByRole("button", { name: "Switch to light theme" }).click();
  await page.setViewportSize({ width: 1280, height: 800 });

  // German labels for the same states.
  await page.getByRole("button", { name: /Change language/ }).click();
  await page.getByRole("menuitemradio", { name: "Deutsch" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "de");
  await expect(header(partial).getByText("Teilweise", { exact: true })).toBeVisible();
  await expect(partial.getByText("Details anzeigen")).toBeVisible();
  if ((await usage.locator("details").getAttribute("open")) === null)
    await usage.getByText("Details anzeigen").click();
  await expect(
    usage.getByText(
      /nicht ins Inventar übernommen und stehen in der Registerkarte der Berichtszeilen ohne ID/,
    ),
  ).toBeVisible();
  await expect(usage.getByText(/0 ins Inventar übernommen/)).toBeVisible();
  await page.getByRole("button", { name: /Sprache ändern/ }).click();
  await page.getByRole("menuitemradio", { name: "English" }).click();
  await expect(page.locator("html")).toHaveAttribute("lang", "en");

  // A user without access to the workspace gets neither the page nor the API.
  const ctx = await browser.newContext();
  const other = await ctx.newPage();
  await login(other, s.outsider, s.password);
  const r = await other.request.get(`/api/w/${s.workspaceId}/jobs/${s.partialJobId}`);
  expect([403, 404]).toContain(r.status());
  expect(await r.text()).not.toContain("intune.device_policy_states");
  await ctx.close();
});
