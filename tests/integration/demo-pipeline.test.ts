import { describe, expect, it } from "vitest";
import { makeUser, makeWorkspace } from "../helpers/fixtures";
import { loadDemoData } from "../../src/server/demo/load";
import { listInventory } from "../../src/server/inventory/store";
import { listFindings } from "../../src/server/findings/service";
import { capabilityMatrix } from "../../src/server/microsoft/capabilities";
import { db, schema } from "../../src/server/db/client";
import { eq } from "drizzle-orm";

describe("demo pipeline (synthetic fixtures, no Microsoft calls)", () => {
  it("collects every tenant source, records coverage gaps and produces findings", async () => {
    const { ws } = await makeWorkspace("demo");
    const admin = await makeUser({ role: "admin" });
    const { jobIds } = await loadDemoData(ws.id, { inline: true });
    const jobs = await db().select().from(schema.jobs).where(eq(schema.jobs.workspaceId, ws.id));
    expect(jobs.map((j) => j.state).sort()).toEqual(expect.arrayContaining(["succeeded"]));
    expect(jobIds).toHaveLength(3);
    const users = await listInventory(admin.actor, ws.id, "m365.users", { pageSize: 200 });
    expect(users.total).toBe(32);
    expect(users.freshness.lastSuccessAt).not.toBeNull();
    const skus = await listInventory(admin.actor, ws.id, "m365.subscribed_skus");
    expect(skus.items.length).toBe(4);
    // Entra ID P2 is absent from the demo tenant: risky users must be "not licensed", not empty/green.
    const matrix = await capabilityMatrix(admin.actor, ws.id);
    expect(matrix.find((m) => m.capability === "entra.risky_users")?.state).toBe("not_licensed");
    const refresh = jobs.find(
      (j) => j.type === "inventory.refresh" && !(j.input as { siteUrls?: unknown }).siteUrls,
    )!;
    expect(refresh.state).toBe("partially_succeeded");
    expect(Object.keys((refresh.result as { failed: Record<string, unknown> }).failed)).toEqual([
      "entra.risky_users",
    ]);
    const findings = await listFindings(admin.actor, ws.id, { pageSize: 200 });
    const kinds = new Set(findings.items.map((f) => f.kind));
    for (const k of [
      "license_headroom_low",
      "inactive_licensed_user",
      "soft_deleted_user_recovery_window",
      "sharepoint_storage_high",
      "intune_device_not_compliant",
      "mfa_not_registered",
      "app_credential_expiring",
      "mailbox_near_quota",
      "defender_alert",
      "group_without_owner",
    ]) {
      expect(kinds, k).toContain(k);
    }
    expect(kinds).not.toContain("risky_user");
    const recycle = await listInventory(admin.actor, ws.id, "sharepoint.recycle_bin", { pageSize: 200 });
    expect(recycle.total).toBeGreaterThan(20);
  });
});
