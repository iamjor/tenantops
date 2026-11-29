import { test, expect } from "@playwright/test";
import { login, state } from "./helpers";

test("task CRUD survives reload and appears in board and calendar views", async ({ page }) => {
  const s = state();
  await login(page, s.operator, s.password);
  await page.goto(`/w/${s.workspaceId}/tasks`);
  await page.getByRole("button", { name: "New task" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Title").fill("Review inactive licenses");
  await dialog.getByLabel("Visibility").selectOption("shared");
  const today = new Date().toISOString().slice(0, 10);
  await dialog.getByLabel("Due date").fill(today);
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("button", { name: "Review inactive licenses" })).toBeVisible();
  await page.reload();
  await expect(page.getByRole("button", { name: "Review inactive licenses" })).toBeVisible();
  await page.getByRole("button", { name: "Board" }).click();
  await page.getByLabel("Status: Review inactive licenses").selectOption("in_progress");
  await expect(
    page.getByRole("region", { name: "In progress" }).getByText("Review inactive licenses"),
  ).toBeVisible();
  await page.getByRole("button", { name: "Calendar" }).click();
  await expect(
    page.getByRole("region", { name: "Calendar" }).getByText("Review inactive licenses"),
  ).toBeVisible();
  await page.getByRole("button", { name: "List" }).click();
  await page.getByRole("button", { name: "Review inactive licenses" }).click();
  page.once("dialog", (d) => d.accept());
  await page.getByRole("dialog").getByRole("button", { name: "Delete" }).click();
  await expect(page.getByRole("button", { name: "Review inactive licenses" })).toHaveCount(0);
});

test("a finding produces one deduplicated task", async ({ page }) => {
  const s = state();
  await login(page, s.operator, s.password);
  await page.goto(`/w/${s.workspaceId}/findings`);
  const first = page.getByRole("button", { name: "Create task" }).first();
  await first.click();
  await expect(page.locator("#main").getByText("Task created.")).toBeVisible();
  await first.click();
  await expect(
    page.locator("#main").getByText("An open task already exists for this finding."),
  ).toBeVisible();
});
