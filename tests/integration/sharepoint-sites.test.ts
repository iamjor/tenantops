import { afterEach, describe, expect, it } from "vitest";
import { and, eq, isNull } from "drizzle-orm";
import { db, schema } from "../../src/server/db/client";
import { addMember, makeUser, makeWorkspace } from "../helpers/fixtures";
import { clearFaults, graphFaults, psFaults } from "../helpers/faults";
import { claimSpecificJob, enqueueJob, getJobDetail } from "../../src/server/jobs/queue";
import { executeJob } from "../../src/server/jobs/framework";
import "../../src/server/jobs/handlers";
import { beginSnapshot, finishSnapshot, listInventory, upsertItems } from "../../src/server/inventory/store";
import { createPreview } from "../../src/server/operations/previews";
import { DEMO_SITE_URLS } from "../../src/server/demo/load";
import type { ScriptOutcome } from "../../src/server/powershell/runner";
import type { GraphResponse } from "../../src/server/microsoft/graph";

/**
 * SharePoint site list from Microsoft Graph with optional storage detail, concealed usage report
 * identity, and PowerShell failure diagnostics. Synthetic fixture transport and fake PowerShell
 * results only; nothing contacts Microsoft 365.
 */

const SP = ["sharepoint.sites", "sharepoint.site_usage", "sharepoint.storage"];
const RAW = "SYNTHETIC-RAW-PROVIDER-MESSAGE token=eyJsynthetic /run/secrets/read.pfx";
const HEADER =
  "Report Refresh Date,Site Id,Site URL,Owner Display Name,Is Deleted,Last Activity Date,File Count,Active File Count,Storage Used (Byte),Storage Allocated (Byte),Root Web Template,Owner Principal Name,Report Period";
const gid = (i: number) => `5e000000-0000-4000-8000-${i.toString(16).padStart(12, "0")}`;
const PLACEHOLDER = "8F3C2A1B0D9E8F7A6B5C4D3E2F1A0B9C";
const usageRow = (id: string, url: string, used: number) =>
  `2026-11-20,${id},${url},${PLACEHOLDER},False,2026-11-19,10,2,${used},${used * 4},STS#3,${PLACEHOLDER},7`;
const csv = (lines: string[]): GraphResponse => {
  const text = `\uFEFF${[HEADER, ...lines].join("\r\n")}`;
  return { status: 200, headers: new Headers({ "content-type": "text/csv" }), body: text, text };
};
const authFailure = (): ScriptOutcome => ({
  exitCode: 30,
  outcome: "auth",
  result: {
    type: "result",
    outcome: "auth",
    data: {
      error: {
        class: "auth",
        category: "service_authorization",
        stage: "read",
        reason: "service_authorization",
        httpStatus: 403,
        errorType: "ServerUnauthorizedAccessException",
        message: RAW,
      },
    },
  },
  progress: [],
  stderr: RAW,
});

afterEach(() => clearFaults());

async function setup() {
  const { ws } = await makeWorkspace("demo");
  const admin = await makeUser({ role: "admin" });
  const [conn] = await db()
    .select()
    .from(schema.tenantConnections)
    .where(eq(schema.tenantConnections.workspaceId, ws.id));
  return { ws, admin, conn: conn! };
}

async function refresh(wsId: string, connId: string, userId: string, sources = SP) {
  const job = await enqueueJob({
    workspaceId: wsId,
    connectionId: connId,
    type: "inventory.refresh",
    requestedBy: userId,
    input: { sources },
  });
  const claimed = await claimSpecificJob(job.id, "test-worker", 60);
  if (!claimed) throw new Error("job not claimable");
  await executeJob(claimed, "test-worker", 60);
  const [j] = await db().select().from(schema.jobs).where(eq(schema.jobs.id, job.id));
  return j!;
}

describe("SharePoint sites from Graph", () => {
  it("lists Graph sites when admin storage fails, with report detail and separate source status", async () => {
    const { ws, admin, conn } = await setup();
    psFaults((script) =>
      script === "sp-site-inventory" ? { mode: "replace", out: authFailure() } : { mode: "pass" },
    );
    const job = await refresh(ws.id, conn.id, admin.user.id);
    expect(job.state).toBe("partially_succeeded");
    expect((job.result as { completed: string[] }).completed).toEqual(
      expect.arrayContaining(["sharepoint.sites", "sharepoint.site_usage"]),
    );

    const list = await listInventory(admin.actor, ws.id, "sharepoint.sites", { pageSize: 200 });
    expect(list.total).toBe(DEMO_SITE_URLS.length);
    expect(list.freshness.lastStatus).toBe("complete");
    for (const it of list.items) {
      const st = it.data.storage as { source: string; usedBytes: number; asOf: string } | null;
      // Joined by site collection GUID from the usage report, never from the failed admin source.
      expect(st?.source).toBe("report");
      expect(typeof st?.usedBytes).toBe("number");
    }
    const storage = list.related.find((r) => r.source === "sharepoint.storage")!;
    expect(storage.lastStatus).toBe("failed");
    expect(storage.lastSuccessAt).toBeNull();
    expect(storage.error).toEqual({
      kind: "powershell",
      outcome: "auth",
      category: "service_authorization",
      stage: "read",
      httpStatus: 403,
      exitCode: 30,
      code: "service_authorization",
    });
    const usage = list.related.find((r) => r.source === "sharepoint.site_usage")!;
    expect(usage.lastStatus).toBe("complete");

    // Page/API, live updates (same projection) and the assistant read the same safe detail.
    const detail = await getJobDetail(admin.actor, ws.id, job.id);
    const step = detail.steps.find((s) => s.key === "sharepoint.storage")!;
    expect(step.attempts).toBe(1);
    expect(step.diagnostics?.failure).toMatchObject({
      kind: "powershell",
      category: "service_authorization",
      stage: "read",
    });
    const text = JSON.stringify({ detail, list });
    for (const leak of ["SYNTHETIC-RAW", "eyJsynthetic", "read.pfx", "ServerUnauthorizedAccessException"])
      expect(text).not.toContain(leak);
  });

  it("shows storage as unavailable (not 0) when no detail source has a value", async () => {
    const { ws, admin, conn } = await setup();
    psFaults(() => ({ mode: "replace", out: authFailure() }));
    graphFaults((_req, path) => (path.startsWith("/reports/getSharePointSiteUsageDetail") ? csv([]) : null));
    await refresh(ws.id, conn.id, admin.user.id);
    const list = await listInventory(admin.actor, ws.id, "sharepoint.sites", { pageSize: 200 });
    expect(list.total).toBeGreaterThan(0);
    expect(list.items.every((i) => i.data.storage === null)).toBe(true);
  });

  it("does not join another connection's storage and refuses other workspaces", async () => {
    const a = await setup();
    const b = await setup();
    psFaults((script) =>
      script === "sp-site-inventory" ? { mode: "replace", out: authFailure() } : { mode: "pass" },
    );
    await refresh(a.ws.id, a.conn.id, a.admin.user.id);
    clearFaults();
    await refresh(b.ws.id, b.conn.id, b.admin.user.id); // b has admin storage for the same URLs
    const listA = await listInventory(a.admin.actor, a.ws.id, "sharepoint.sites", { pageSize: 200 });
    expect(listA.items.every((i) => (i.data.storage as { source: string }).source === "report")).toBe(true);
    const listB = await listInventory(b.admin.actor, b.ws.id, "sharepoint.sites", { pageSize: 200 });
    expect(listB.items.some((i) => (i.data.storage as { source: string } | null)?.source === "admin")).toBe(
      true,
    );

    const outsider = await makeUser();
    await addMember(b.ws.id, outsider.user.id, ["tenant.read"]);
    await expect(listInventory(outsider.actor, a.ws.id, "sharepoint.sites")).rejects.toThrow();
  });

  it("a Graph-listed site does not enable cleanup previews without site inventory", async () => {
    const { ws, admin, conn } = await setup();
    const site = DEMO_SITE_URLS[1]!;
    // The synthetic connection's host, so the host guard passes and the inventory guard decides.
    await db()
      .update(schema.tenantConnections)
      .set({ sharepointHost: new URL(site).hostname })
      .where(eq(schema.tenantConnections.id, conn.id));
    await refresh(ws.id, conn.id, admin.user.id, ["sharepoint.sites"]);
    await expect(
      createPreview(admin.actor, ws.id, {
        kind: "sp.version_trim",
        siteUrl: site,
        policy: { mode: "automatic" },
      }),
    ).rejects.toMatchObject({ details: { reason: "inventory_not_collected" } });
    await expect(
      createPreview(admin.actor, ws.id, {
        kind: "sp.recycle_purge",
        siteUrl: site,
        itemIds: ["aaaaaaaa-0000-4000-8000-000000000001"],
      }),
    ).rejects.toThrow();
  });
});

describe("concealed site usage report", () => {
  async function usageItems(connId: string, missing = false) {
    return db()
      .select()
      .from(schema.inventoryItems)
      .where(
        and(
          eq(schema.inventoryItems.connectionId, connId),
          eq(schema.inventoryItems.source, "sharepoint.site_usage"),
          ...(missing ? [] : [isNull(schema.inventoryItems.missingSince)]),
        ),
      );
  }

  it("persists distinct sites by id and reconciles an earlier collided record", async () => {
    const { ws, admin, conn } = await setup();
    // The record an earlier release wrote: every concealed row keyed by the same placeholder URL.
    const legacy = await beginSnapshot(ws.id, conn.id, "sharepoint.site_usage", null);
    await upsertItems(legacy, ws.id, conn.id, "sharepoint.site_usage", [
      { externalId: PLACEHOLDER, data: { siteUrl: PLACEHOLDER, storageUsedBytes: 3 } },
    ]);
    await finishSnapshot(legacy, { status: "complete", itemCount: 1 });

    graphFaults((_req, path) =>
      path.startsWith("/reports/getSharePointSiteUsageDetail")
        ? csv([usageRow(gid(1), PLACEHOLDER, 1), usageRow(gid(2), PLACEHOLDER, 2), usageRow(gid(3), "", 3)])
        : null,
    );
    const job = await refresh(ws.id, conn.id, admin.user.id, ["sharepoint.site_usage"]);
    expect(job.state).toBe("succeeded");
    const current = await usageItems(conn.id);
    expect(current.map((i) => i.externalId).sort()).toEqual([gid(1), gid(2), gid(3)]);
    expect(current.every((i) => i.data.siteUrl === null && i.data.urlConcealed === true)).toBe(true);
    const all = await usageItems(conn.id, true);
    expect(all.find((i) => i.externalId === PLACEHOLDER)?.missingSince).not.toBeNull();
    const [snap] = await db()
      .select()
      .from(schema.inventorySnapshots)
      .where(eq(schema.inventorySnapshots.jobId, job.id));
    expect(snap!.itemCount).toBe(3);
    expect(snap!.coverage).toMatchObject({
      rowsRead: 3,
      recordsEmitted: 3,
      concealedUrlRows: 3,
      concealedUrls: true,
    });

    // A repeat refresh keeps the same identities and counts.
    const again = await refresh(ws.id, conn.id, admin.user.id, ["sharepoint.site_usage"]);
    expect(again.state).toBe("succeeded");
    expect((await usageItems(conn.id)).length).toBe(3);

    const list = await listInventory(admin.actor, ws.id, "sharepoint.site_usage", {
      filters: { urlConcealed: "true" },
    });
    expect(list.total).toBe(3);
  });

  it("is partial with counts when rows lack a unique id, and does not mark earlier rows missing", async () => {
    const { ws, admin, conn } = await setup();
    graphFaults((_req, path) =>
      path.startsWith("/reports/getSharePointSiteUsageDetail") ? csv([usageRow(gid(1), "", 1)]) : null,
    );
    await refresh(ws.id, conn.id, admin.user.id, ["sharepoint.site_usage"]);
    clearFaults();
    graphFaults((_req, path) =>
      path.startsWith("/reports/getSharePointSiteUsageDetail")
        ? csv([
            usageRow(gid(2), "", 2),
            usageRow("", "", 9),
            usageRow(gid(3), "", 3),
            usageRow(gid(3), "", 4), // conflicting values for one id
          ])
        : null,
    );
    const job = await refresh(ws.id, conn.id, admin.user.id, ["sharepoint.site_usage"]);
    const result = job.result as { completed: string[]; partial: Record<string, { reason: string }> };
    expect(result.completed).not.toContain("sharepoint.site_usage");
    expect(result.partial["sharepoint.site_usage"]!.reason).toBe("report_identity_incomplete");
    // Partial coverage never marks unseen records missing (and never resolves findings).
    expect((await usageItems(conn.id)).map((i) => i.externalId).sort()).toEqual([gid(1), gid(2)]);
    const detail = await getJobDetail(admin.actor, ws.id, job.id);
    const step = detail.steps.find((s) => s.key === "sharepoint.site_usage")!;
    expect(step.displayState).toBe("partial");
    expect(step.diagnostics).toMatchObject({
      outcome: "partial",
      items: 1,
      reason: "report_identity_incomplete",
      coverage: { rowsRead: 4, recordsEmitted: 1, unidentifiedRows: 1, ambiguousRows: 2 },
    });
  });
});
