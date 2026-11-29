import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { db, schema } from "../../src/server/db/client";
import { addMember, makeUser, makeWorkspace } from "../helpers/fixtures";
import { clearFaults, graphFaults } from "../helpers/faults";
import { claimSpecificJob, enqueueJob, getJobDetail } from "../../src/server/jobs/queue";
import { executeJob } from "../../src/server/jobs/framework";
import "../../src/server/jobs/handlers";
import { listInventory, listReportRows } from "../../src/server/inventory/store";
import { sharepointStorage } from "../../src/server/microsoft/collectors/ps-collectors";
import { tenantClients } from "../../src/server/microsoft/clients";
import { withoutUnconfiguredOptional, refreshableSources } from "../../src/server/microsoft/catalog";
import { updateConnection } from "../../src/server/workspace/service";
import type { CollectorContext } from "../../src/server/microsoft/collectors/types";
import type { GraphResponse } from "../../src/server/microsoft/graph";

/**
 * Snapshot-scoped report rows (rows without a usable identifier) and the optional, separate
 * tenant-admin storage provider. Synthetic data and fake providers only.
 */

afterEach(() => clearFaults());

const HEADER =
  "Report Refresh Date,Site Id,Site URL,Owner Display Name,Is Deleted,Last Activity Date,File Count,Active File Count,Page View Count,Visited Page Count,Storage Used (Byte),Storage Allocated (Byte),Root Web Template,Owner Principal Name,Report Period";
const csv = (n: number, used = 100): GraphResponse => {
  const lines = [HEADER];
  for (let i = 0; i < n; i++)
    lines.push(
      `2026-11-24,00000000-0000-0000-0000-000000000000,,,False,2026-11-23,${i},1,0,0,${used + i},1000000,STS#3,,7`,
    );
  const text = `﻿${lines.join("\r\n")}`;
  return {
    status: 200,
    headers: new Headers({ "content-type": "application/octet-stream" }),
    body: undefined,
    text,
  };
};

async function setup(mode: "demo" | "live" = "demo") {
  const { ws } = await makeWorkspace(mode);
  const admin = await makeUser({ role: "admin" });
  const [conn] = await db()
    .select()
    .from(schema.tenantConnections)
    .where(eq(schema.tenantConnections.workspaceId, ws.id));
  return { ws, admin, conn: conn! };
}

async function refresh(wsId: string, connId: string, userId: string, sources: string[]) {
  const job = await enqueueJob({
    workspaceId: wsId,
    connectionId: connId,
    type: "inventory.refresh",
    requestedBy: userId,
    input: { sources },
  });
  const claimed = await claimSpecificJob(job.id, "w", 60);
  await executeJob(claimed!, "w", 60);
  const [j] = await db().select().from(schema.jobs).where(eq(schema.jobs.id, job.id));
  return j!;
}

describe("snapshot-scoped report rows", () => {
  it("keeps rows without a usable id with metrics, apart from inventory, and replaces them per report", async () => {
    const { ws, admin, conn } = await setup();
    // An earlier complete report with real GUIDs: its entity records stay, the new report cannot resolve them.
    const sites = await refresh(ws.id, conn.id, admin.user.id, ["sharepoint.sites", "sharepoint.site_usage"]);
    expect(sites.state).toBe("succeeded");
    const before = await listInventory(admin.actor, ws.id, "sharepoint.site_usage", { pageSize: 5 });
    expect(before.total).toBeGreaterThan(0);

    graphFaults((_req, path) => (path.startsWith("/reports/getSharePointSiteUsageDetail") ? csv(250) : null));
    const job = await refresh(ws.id, conn.id, admin.user.id, ["sharepoint.site_usage"]);
    expect((job.result as { completed: string[] }).completed).not.toContain("sharepoint.site_usage");
    const step = (await getJobDetail(admin.actor, ws.id, job.id)).steps.find(
      (s) => s.key === "sharepoint.site_usage",
    )!;
    expect(step.diagnostics?.coverage).toMatchObject({
      rowsRead: 250,
      placeholderNilGuidRows: 250,
      rejectedDistinct: "1",
      reportRowsStored: 250,
    });
    const rows = await listReportRows(admin.actor, ws.id, "sharepoint.site_usage", { pageSize: 10 });
    expect(rows.total).toBe(250);
    expect(rows.snapshot?.status).toBe("partial");
    expect(rows.items[0]).toMatchObject({ rowNo: 1, reason: "nil_guid" });
    expect(rows.items[0]!.data).toMatchObject({ storageUsedBytes: 100, siteId: null });
    // Entity inventory is untouched by the anonymous rows (no new records, earlier ones not missing).
    const after = await listInventory(admin.actor, ws.id, "sharepoint.site_usage", { pageSize: 5 });
    expect(after.total).toBe(before.total);
    // Sites never pick up storage from anonymous rows.
    const graphSites = await listInventory(admin.actor, ws.id, "sharepoint.sites", { pageSize: 50 });
    expect(
      graphSites.items.every((s) => (s.data.storage as { source?: string } | null)?.source !== "anonymous"),
    ).toBe(true);

    // Two newer reports: rows of only the last two report snapshots are kept; the view shows the latest.
    graphFaults((_req, path) =>
      path.startsWith("/reports/getSharePointSiteUsageDetail") ? csv(40, 5000) : null,
    );
    await refresh(ws.id, conn.id, admin.user.id, ["sharepoint.site_usage"]);
    await refresh(ws.id, conn.id, admin.user.id, ["sharepoint.site_usage"]);
    const latest = await listReportRows(admin.actor, ws.id, "sharepoint.site_usage", { pageSize: 50 });
    expect(latest.total).toBe(40);
    expect(latest.items[0]!.data.storageUsedBytes).toBe(5000);
    const stored = await db()
      .select({ snap: schema.reportRows.snapshotId })
      .from(schema.reportRows)
      .where(
        and(
          eq(schema.reportRows.connectionId, conn.id),
          eq(schema.reportRows.source, "sharepoint.site_usage"),
        ),
      );
    expect(new Set(stored.map((r) => r.snap)).size).toBe(2);
    expect(stored).toHaveLength(80);

    const filtered = await listReportRows(admin.actor, ws.id, "sharepoint.site_usage", { reason: "blank" });
    expect(filtered.total).toBe(0);
  });

  it("is refused across workspaces and for unknown sources", async () => {
    const a = await setup();
    graphFaults((_req, path) => (path.startsWith("/reports/getSharePointSiteUsageDetail") ? csv(3) : null));
    await refresh(a.ws.id, a.conn.id, a.admin.user.id, ["sharepoint.site_usage"]);
    const other = await setup();
    const outsider = await makeUser();
    await addMember(other.ws.id, outsider.user.id, ["tenant.read"]);
    await expect(listReportRows(outsider.actor, a.ws.id, "sharepoint.site_usage")).rejects.toThrow();
    expect((await listReportRows(outsider.actor, other.ws.id, "sharepoint.site_usage")).total).toBe(0);
    await expect(listReportRows(a.admin.actor, a.ws.id, "m365.users")).rejects.toThrow();
  });
});

describe("optional tenant-admin storage provider", () => {
  function ctxWith(
    psAdminStorage: Record<string, unknown> | null,
    calls: Array<Record<string, unknown>>,
  ): CollectorContext {
    return {
      source: "sharepoint.storage",
      connection: { id: "c", workspaceId: "w" } as never,
      settings: {} as never,
      graph: null,
      ps: {
        kind: "live",
        run: async (_script, input) => {
          calls.push(input.connection as Record<string, unknown>);
          return {
            exitCode: 0,
            outcome: "ok",
            result: { type: "result", outcome: "ok", data: { sites: [] } },
            progress: [],
            stderr: "",
          };
        },
      },
      psConnection: { clientId: "read-app", certPath: "read.pfx" },
      psAdminStorage,
      signal: new AbortController().signal,
      correlationId: "x",
      checkpoint: undefined,
      saveCheckpoint: async () => {},
      emit: async () => {},
      coverage: {},
      log: async () => {},
      now: new Date(),
    };
  }

  it("never falls back to the read app and skips without a request when unconfigured", async () => {
    const calls: Array<Record<string, unknown>> = [];
    const skipped = await sharepointStorage(ctxWith(null, calls));
    expect(skipped).toMatchObject({
      status: "partial",
      outcome: "skipped",
      reason: "optional_provider_not_configured",
    });
    expect(calls).toHaveLength(0);
    await sharepointStorage(ctxWith({ clientId: "admin-app", certPath: "admin.pfx" }, calls));
    expect(calls).toEqual([{ clientId: "admin-app", certPath: "admin.pfx" }]);
  });

  it("builds the admin connection only from its own fields and only for reads", async () => {
    const { conn } = await setup("live");
    const base = {
      ...conn,
      tenantId: "11111111-1111-4111-8111-111111111111",
      readClientId: "22222222-2222-4222-8222-222222222222",
      readCertRef: "read.pfx",
      sharepointHost: "contoso.sharepoint.com",
    };
    expect((await tenantClients(base, "live", "read")).psAdminStorageConnection).toBeNull();
    const withAdmin = {
      ...base,
      adminStorageClientId: "33333333-3333-4333-8333-333333333333",
      adminStorageCertRef: "admin.pfx",
    };
    expect((await tenantClients(withAdmin, "live", "read")).psAdminStorageConnection).toMatchObject({
      clientId: "33333333-3333-4333-8333-333333333333",
      certPath: "admin.pfx",
    });
    const write = await tenantClients(
      {
        ...withAdmin,
        writeClientId: "44444444-4444-4444-8444-444444444444",
        writeCertRef: "write.pfx",
        writesEnabled: true,
      },
      "live",
      "write",
    );
    expect(write.psAdminStorageConnection ?? null).toBeNull();
  });

  it("is left out of module refreshes while unconfigured, kept for explicit requests and demo", async () => {
    const none = { adminStorageClientId: null, adminStorageCertRef: null };
    expect(withoutUnconfiguredOptional(refreshableSources("sharepoint"), none, "live")).not.toContain(
      "sharepoint.storage",
    );
    expect(withoutUnconfiguredOptional(refreshableSources("sharepoint"), none, "demo")).toContain(
      "sharepoint.storage",
    );
    expect(
      withoutUnconfiguredOptional(
        refreshableSources("sharepoint"),
        { adminStorageClientId: "x", adminStorageCertRef: "y" },
        "live",
      ),
    ).toContain("sharepoint.storage");
  });

  it("rejects an incomplete admin credential and the write app as admin credential", async () => {
    const { ws, admin, conn } = await setup("live");
    const input = { displayName: "Tenant", version: conn.version };
    await expect(
      updateConnection(admin.actor, ws.id, {
        ...input,
        adminStorageClientId: "33333333-3333-4333-8333-333333333333",
      }),
    ).rejects.toMatchObject({ message: "admin_storage_credentials_incomplete" });
    await expect(
      updateConnection(admin.actor, ws.id, {
        ...input,
        writeClientId: "33333333-3333-4333-8333-333333333333",
        adminStorageClientId: "33333333-3333-4333-8333-333333333333",
        adminStorageCertRef: null,
      }),
    ).rejects.toThrow();
  });
});
