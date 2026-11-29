import { test, expect, type Page } from "@playwright/test";
import AxeBuilder from "@axe-core/playwright";
import { login, noHorizontalOverflow, state } from "./helpers";

// The harness serves a synthetic n8n stand-in on loopback (scripts/e2e-mock-n8n.mjs) at
// E2E_PORT + 5 and allowlists only that origin. No real n8n, provider or tenant is contacted.
const PORT = Number(process.env.E2E_PORT ?? 3998);
const MOCK = `http://127.0.0.1:${PORT + 5}`;
const SECRET = "e2e-synthetic-n8n-header-value";
const ORIGIN = `http://127.0.0.1:${PORT}`;

const shot = (page: Page, name: string) =>
  page.screenshot({ path: `test-results/previews/${name}.png`, fullPage: true });

async function axe(page: Page, label: string) {
  const r = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  const serious = r.violations.filter((v) => v.impact === "serious" || v.impact === "critical");
  expect(serious.map((v) => `${label}: ${v.id} ${v.nodes[0]?.target.join(" ")}`)).toEqual([]);
}

async function send(page: Page, text: string) {
  await page.getByLabel("Message").fill(text);
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByRole("status").filter({ hasText: /Plan: up to/ })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible({ timeout: 30_000 });
}

test("assistant memory: off by default, deliberate remember, use, proposals and forget", async ({ page }) => {
  const s = state();
  await login(page, s.operator, s.password);
  await page.request.post("/api/account/preferences", {
    data: { theme: "light", locale: "en" },
    headers: { Origin: ORIGIN },
  });
  await page.goto(`/w/${s.workspaceId}/assistant`);
  await expect(page.getByRole("button", { name: "Memory off" })).toBeVisible();

  // Without memory enabled nothing is used.
  await send(page, "what do you remember");
  await expect(page.getByText("I have no remembered notes.")).toBeVisible();

  // Enable memory in the panel; the disclosure explains provider transmission and deletion limits.
  await page.getByRole("button", { name: "Memory off" }).click();
  const panel = page.getByRole("dialog", { name: "Memory" });
  await expect(panel.getByText(/cannot take back what a provider already received/)).toBeVisible();
  await panel.getByLabel("Use my saved memories in new answers in this workspace").check();
  await panel.getByRole("button", { name: "Save", exact: true }).first().click();
  await expect(panel.getByText("No saved memories.")).toBeVisible();
  await axe(page, "memory-panel");
  await page.keyboard.press("Escape");

  // "Remember this" on a message is a deliberate, editable action.
  await page.getByRole("button", { name: "Remember this" }).first().click();
  const dlg = page.getByRole("dialog", { name: "Remember this" });
  await dlg.getByLabel("What to remember").fill("I prefer answers as short synthetic tables.");
  await dlg.getByLabel("Type").selectOption("preference");
  await dlg.getByRole("button", { name: "Save" }).click();
  await expect(dlg).toHaveCount(0);

  // A new conversation uses the accepted memory and shows which memory was used.
  await page.getByRole("button", { name: "New conversation" }).click();
  await send(page, "what do you remember");
  await expect(page.getByText("I have 1 remembered notes for this workspace.")).toBeVisible();
  await page.getByText("Used 1 memories").click();
  await expect(page.getByText("I prefer answers as short synthetic tables.").first()).toBeVisible();
  await shot(page, "assistant-memory-used-desktop-en-light");

  // An assistant proposal waits for review and is not used until accepted.
  await send(page, "please remember weekly reports go to the synthetic IT channel");
  await expect(page.getByRole("button", { name: /Memory on/ })).toContainText("1 to review");
  await page.getByRole("button", { name: /Memory on/ }).click();
  await expect(panel.getByText("Proposed by the assistant").first()).toBeVisible();
  await panel.getByRole("button", { name: "Accept" }).click();
  await expect(panel.getByText("Saved memories (2 of 50)")).toBeVisible();
  await shot(page, "assistant-memory-panel-desktop-en-light");

  // Forget both; future answers no longer use them.
  for (let i = 0; i < 2; i++)
    await panel
      .getByRole("button", { name: /^Forget:/ })
      .first()
      .click();
  await expect(panel.getByText("No saved memories.")).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "New conversation" }).click();
  await send(page, "what do you remember");
  await expect(page.getByText("I have no remembered notes.").last()).toBeVisible();

  // Run limits are visible: an endless tool loop stops at the step limit with a terminal status.
  await send(page, "loop forever on health");
  await expect(page.getByText(/Stopped at a limit \(step limit\)/).first()).toBeVisible();
  await expect(page.getByText("Cost unknown (no rates configured)").first()).toBeVisible();
  await page.setViewportSize({ width: 320, height: 800 });
  await noHorizontalOverflow(page);
  await page.setViewportSize({ width: 1280, height: 800 });
});

test("automations: connection, read-only check, paused binding, runs, uncertainty and access", async ({
  page,
  browser,
}) => {
  const s = state();
  await login(page, s.admin, s.password);
  await page.request.post("/api/account/preferences", {
    data: { theme: "light", locale: "en" },
    headers: { Origin: ORIGIN },
  });
  await page.goto(`/w/${s.workspaceId}/automations`);
  await expect(page.getByRole("heading", { level: 1, name: "Automations" })).toBeVisible();
  await expect(page.getByText("TenantOps calls n8n (this page)")).toBeVisible();
  await expect(page.getByText("MCP clients call TenantOps (AI and MCP page)")).toBeVisible();

  // A non-allowlisted origin is refused.
  await page.getByRole("button", { name: "Add connection" }).click();
  let dlg = page.getByRole("dialog", { name: "Add connection" });
  await dlg.getByLabel("Name", { exact: true }).fill("Synthetic n8n");
  await dlg.getByLabel("n8n address (origin)").fill("https://n8n.example.org");
  await dlg.getByLabel("Header name").fill("X-TenantOps-Token");
  await dlg.getByLabel("Header value (secret)").fill(SECRET);
  await dlg.getByRole("button", { name: "Save" }).click();
  await expect(
    page.getByText("This address is not on the operator allowlist for automations."),
  ).toBeVisible();
  await dlg.getByLabel("n8n address (origin)").fill(MOCK);
  await dlg.getByRole("button", { name: "Save" }).click();
  await expect(dlg).toHaveCount(0);
  await expect(page.getByText(/secret stored/)).toBeVisible();
  await expect(page.getByText(SECRET)).toHaveCount(0);

  await page.getByRole("button", { name: "Check reachability" }).click();
  await expect(page.getByText(/Last check: reachable/)).toBeVisible();

  // Binding: starts paused; test run works, normal run needs activation.
  await page.getByRole("button", { name: "Add workflow binding" }).click();
  dlg = page.getByRole("dialog", { name: "Add workflow binding" });
  await dlg.getByLabel("Name", { exact: true }).fill("Weekly findings summary");
  await dlg.getByLabel("Result type").selectOption("findings_summary");
  await dlg.getByLabel("Webhook path").fill("tenantops-findings-summary");
  await dlg.getByLabel("TenantOps context").selectOption("findings");
  await dlg.getByLabel("Timeout (seconds)").fill("10");
  await dlg
    .getByLabel("Typed inputs (JSON)")
    .fill('[{"name":"period","label":"Period","type":"enum","required":true,"options":["week","month"]}]');
  await dlg.getByRole("button", { name: "Save" }).click();
  await expect(dlg).toHaveCount(0);
  const card = page.locator("li", { hasText: "Weekly findings summary" });
  await expect(card.getByText("Paused")).toBeVisible();
  await expect(card.getByRole("button", { name: "Run", exact: true })).toBeDisabled();
  await card.getByRole("button", { name: "Test run" }).click();
  dlg = page.getByRole("dialog", { name: /Test run Weekly findings summary/ });
  await dlg.getByLabel("Period *").selectOption("month");
  await dlg.getByRole("button", { name: "Test run" }).click();
  await expect(page.locator("#main").getByText(/Run queued\. Correlation ID/)).toBeVisible();
  const runs = page.getByRole("region", { name: "Run history" });
  await expect(runs.getByText("Completed").first()).toBeVisible({ timeout: 30_000 });
  await expect(runs.getByText(/Synthetic month summary: \d+ open findings\./)).toBeVisible();

  await card.getByRole("button", { name: "Activate" }).click();
  await expect(card.getByText("Active", { exact: true })).toBeVisible();
  await card.getByRole("button", { name: "Run", exact: true }).click();
  dlg = page.getByRole("dialog", { name: /Run Weekly findings summary/ });
  await dlg.getByLabel("Period *").selectOption("week");
  await dlg.getByRole("button", { name: "Run", exact: true }).click();
  await expect(runs.getByText(/Synthetic week summary/)).toBeVisible({ timeout: 30_000 });

  // "Workflow got started" is not completion evidence: the run is uncertain and can be reviewed.
  await page.getByRole("button", { name: "Add workflow binding" }).click();
  dlg = page.getByRole("dialog", { name: "Add workflow binding" });
  await dlg.getByLabel("Name", { exact: true }).fill("Fire and forget example");
  await dlg.getByLabel("Webhook path").fill("tenantops-started");
  await dlg.getByRole("button", { name: "Save" }).click();
  const card2 = page.locator("li", { hasText: "Fire and forget example" });
  await card2.getByRole("button", { name: "Activate" }).click();
  await card2.getByRole("button", { name: "Run", exact: true }).click();
  await page
    .getByRole("dialog", { name: /Run Fire and forget example/ })
    .getByRole("button", { name: "Run", exact: true })
    .click();
  await expect(runs.getByText("Uncertain").first()).toBeVisible({ timeout: 30_000 });
  await expect(runs.getByText("no_completion_evidence")).toBeVisible();
  await runs.getByRole("button", { name: "Acknowledge" }).click();
  await expect(runs.getByText("Reviewed")).toBeVisible();
  await card.getByRole("button", { name: "Pause" }).click();
  await expect(card.getByText("Paused")).toBeVisible();
  await axe(page, "automations-light");
  await shot(page, "automations-desktop-en-light");
  await page.setViewportSize({ width: 320, height: 800 });
  await noHorizontalOverflow(page);
  await shot(page, "automations-320-en-light");
  await page.setViewportSize({ width: 1280, height: 800 });

  // A member without automations.run sees neither the page nor the navigation item.
  const ctx = await browser.newContext();
  const op = await ctx.newPage();
  await login(op, s.operator, s.password);
  await op.goto(`${ORIGIN}/w/${s.workspaceId}/automations`);
  await expect(op.getByText("You do not have access to this page.")).toBeVisible();
  await expect(op.locator("#app-sidebar").getByRole("link", { name: "Automations" })).toHaveCount(0);
  expect((await op.request.get(`${ORIGIN}/api/w/${s.workspaceId}/automations`)).status()).toBe(403);
  await ctx.close();
});
