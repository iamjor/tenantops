import { test, expect } from "@playwright/test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { freshCode, login, state } from "./helpers";

test("provider API keys are write-only, and an MCP token works with the official SDK client", async ({
  page,
  baseURL,
}) => {
  const s = state();
  await login(page, s.admin, s.password);
  await page.goto(`/w/${s.workspaceId}/integrations`);
  // Admin sessions from a fresh TOTP login count as recently reauthenticated.
  const card = page
    .locator("section")
    .filter({ has: page.getByRole("heading", { name: "openai", exact: true }) })
    .last();
  await card.getByLabel("Enabled").check();
  await card.getByLabel("Model ID").fill("gpt-e2e");
  await card.getByLabel("API key").fill("sk-e2e-secret-value-12345");
  await card.getByRole("button", { name: "Save" }).click();
  await expect(card.getByText("Stored (...2345)")).toBeVisible();
  expect(await page.content()).not.toContain("sk-e2e-secret-value-12345");
  const api = await page.request.get(`/api/w/${s.workspaceId}/ai/providers`);
  expect(await api.text()).not.toContain("sk-e2e-secret-value-12345");
  // Restore the seeded state: later specs use the local test provider. The key stays stored and
  // write-only; a disabled public provider is never called (the app processes also run behind the in-process egress guard).
  await card.getByLabel("Enabled").uncheck();
  await card.getByRole("button", { name: "Save" }).click();
  await expect(card.getByLabel("Enabled")).not.toBeChecked();
  await expect(card.getByText("Stored (...2345)")).toBeVisible();

  const mcp = page.locator("section", { has: page.getByRole("heading", { name: "MCP clients" }) });
  await mcp.getByLabel("Client name").fill("E2E SDK client");
  await mcp.getByRole("button", { name: "Create token" }).click();
  // The full one-time token, not the "tok_mcp_xxxx..." prefix shown in the client list.
  const token = (await mcp.locator("code", { hasText: /^tok_mcp_[^.]+$/ }).innerText()).trim();
  const client = new Client({ name: "e2e", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${baseURL}/api/mcp/${s.workspaceId}`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  const tools = await client.listTools();
  expect(tools.tools.map((t) => t.name)).toContain("list_findings");
  const r = await client.callTool({ name: "list_health_summary", arguments: {} });
  expect(r.isError).toBeFalsy();
  await client.close();
  const row = mcp.locator("li", { hasText: "E2E SDK client" });
  await row.getByRole("button", { name: "Revoke" }).click();
  await expect(row.getByText("Revoked")).toBeVisible();
  const denied = await fetch(`${baseURL}/api/mcp/${s.workspaceId}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  expect(denied.status).toBe(401);
  void freshCode;
});

test("assistant answers with the test provider and labels the provider", async ({ page }) => {
  const s = state();
  await login(page, s.operator, s.password);
  await page.goto(`/w/${s.workspaceId}/assistant`);
  await page.getByLabel("Message").fill("Which findings matter most?");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Used list_findings")).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/Answered by test/)).toBeVisible();
  await page.getByLabel("Message").fill("Please approve the cleanup");
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText(/cannot approve or execute changes/)).toBeVisible({ timeout: 30_000 });
});
