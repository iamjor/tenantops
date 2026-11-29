import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { expect, type Page } from "@playwright/test";
import { Secret, TOTP } from "otpauth";

export type Seeded = { id: string; email: string; secret: string; recoveryCodes: string[] };
export type State = {
  password: string;
  admin: Seeded;
  operator: Seeded;
  outsider: Seeded;
  workspaceId: string;
  otherWorkspaceId: string;
  partialJobId: string;
  versionJobId: string;
};

export function state(): State {
  return JSON.parse(readFileSync(process.env.E2E_STATE ?? "test-results/e2e-state.json", "utf8"));
}

const STEP_FILE = "test-results/e2e-totp-steps.json";

/** Returns a TOTP code for a step not used before by this user (codes are single use). */
export async function freshCode(secret: string): Promise<string> {
  const used: Record<string, number> = existsSync(STEP_FILE)
    ? JSON.parse(readFileSync(STEP_FILE, "utf8"))
    : {};
  for (;;) {
    const step = Math.floor(Date.now() / 30000);
    if ((used[secret] ?? -1) < step) {
      used[secret] = step;
      writeFileSync(STEP_FILE, JSON.stringify(used));
      return new TOTP({ secret: Secret.fromBase32(secret) }).generate();
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

export async function login(page: Page, user: Seeded, password: string) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(user.email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.waitForURL(/\/login\/mfa/);
  await page.getByLabel("Authentication code").fill(await freshCode(user.secret));
  await page.getByRole("button", { name: "Verify" }).click();
  await page.waitForURL(/\/w\/|\/$/);
}

export async function noHorizontalOverflow(page: Page) {
  const r = await page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    // An element only widens the page if no ancestor clips it horizontally.
    const clipped = (e: Element) => {
      for (let a = e.parentElement; a && a !== document.body; a = a.parentElement) {
        if (getComputedStyle(a).overflowX !== "visible") return true;
      }
      return false;
    };
    const wide = [...document.querySelectorAll("body *")]
      .filter(
        (e) =>
          e.getBoundingClientRect().right > vw + 1 && getComputedStyle(e).position !== "fixed" && !clipped(e),
      )
      .slice(0, 5)
      .map(
        (e) =>
          `${e.tagName.toLowerCase()}.${String(e.className).slice(0, 60)} right=${Math.round(e.getBoundingClientRect().right)}`,
      );
    return { overflow: document.documentElement.scrollWidth - vw, wide };
  });
  expect(
    r.overflow,
    `page-level horizontal overflow at ${page.url()}: ${r.wide.join(" ; ")}`,
  ).toBeLessThanOrEqual(1);
}
