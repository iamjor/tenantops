import { test, expect } from "@playwright/test";
import { login, state } from "./helpers";

test.describe("authentication", () => {
  test("rejects wrong credentials with a generic message", async ({ page }) => {
    await page.goto("/login");
    await page.getByLabel("Email").fill("admin@e2e.example");
    await page.getByLabel("Password", { exact: true }).fill("definitely wrong");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(
      page.getByRole("alert").filter({ hasText: "Email or password is incorrect." }),
    ).toBeVisible();
  });

  test("signs in with password and authenticator, then signs out", async ({ page }) => {
    const s = state();
    await login(page, s.admin, s.password);
    await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
    await expect(page.getByText("Internal Application ©")).toBeVisible();
    await page.getByRole("button", { name: /Account menu/ }).click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();
    await page.waitForURL(/\/login/);
    await page.goto(`/w/${s.workspaceId}`);
    await expect(page).toHaveURL(/\/login/);
  });

  test("accepts a single-use recovery code", async ({ page }) => {
    const s = state();
    await page.goto("/login");
    await page.getByLabel("Email").fill(s.operator.email);
    await page.getByLabel("Password", { exact: true }).fill(s.password);
    await page.getByRole("button", { name: "Sign in" }).click();
    await page.getByRole("button", { name: "Use a recovery code instead" }).click();
    await page.getByLabel("Recovery code").fill(s.operator.recoveryCodes[0]!);
    await page.getByRole("button", { name: "Verify" }).click();
    await expect(page.getByRole("heading", { name: "Dashboard" })).toBeVisible();
  });

  test("shows an honest unavailable state for email recovery without SMTP", async ({ page }) => {
    await page.goto("/forgot-password");
    await expect(page.getByText("Email delivery is not configured on this installation.")).toBeVisible();
  });

  test("switches language and theme on the sign-in page", async ({ page }) => {
    await page.goto("/login");
    await page.getByRole("button", { name: /Change language/ }).click();
    await page.getByRole("menuitemradio", { name: "Deutsch" }).click();
    await expect(page.getByRole("heading", { name: "Bei TenantOps anmelden" })).toBeVisible();
    await page.getByRole("button", { name: "Zum dunklen Design wechseln" }).click();
    await expect(page.locator("html")).toHaveClass(/dark/);
    await page.reload();
    await expect(page.locator("html")).toHaveClass(/dark/);
    await page.getByRole("button", { name: /Sprache ändern/ }).click();
    await page.getByRole("menuitemradio", { name: "English" }).click();
    await page.getByRole("button", { name: "Switch to light theme" }).click();
  });
});
