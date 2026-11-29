import { test, expect } from "@playwright/test";
import { login, state } from "./helpers";

test("a user without membership cannot reach a workspace, its pages or its APIs", async ({ page }) => {
  const s = state();
  await login(page, s.outsider, s.password);
  await expect(page.getByText("You do not have access to any workspace yet.")).toBeVisible();
  const res = await page.goto(`/w/${s.workspaceId}/users`);
  expect(res?.status()).toBe(404);
  const api = await page.request.get(`/api/w/${s.workspaceId}/inventory/m365.users`);
  expect(api.status()).toBe(404);
  const tasks = await page.request.get(`/api/w/${s.workspaceId}/tasks`);
  expect(tasks.status()).toBe(404);
});

test("an operator cannot open another workspace or admin pages, and cross-origin writes are blocked", async ({
  page,
}) => {
  const s = state();
  await login(page, s.operator, s.password);
  expect((await page.goto(`/w/${s.otherWorkspaceId}`))?.status()).toBe(404);
  await page.goto("/admin");
  await expect(page.getByText("You do not have access to this page.")).toBeVisible();
  const csrf = await page.request.post(`/api/w/${s.workspaceId}/tasks`, {
    data: { title: "x" },
    headers: { Origin: "https://evil.example" },
  });
  expect(csrf.status()).toBe(403);
  const unauth = await page.request.post(`/api/admin/workspaces`, {
    data: { name: "x", mode: "demo" },
    headers: { Origin: "http://127.0.0.1:3998" },
  });
  expect(unauth.status()).toBe(403);
});
