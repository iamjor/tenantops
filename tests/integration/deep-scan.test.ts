import { afterEach, describe, expect, it } from "vitest";
import { and, eq, isNull } from "drizzle-orm";
import { db, schema } from "../../src/server/db/client";
import { addMember, makeUser, makeWorkspace } from "../helpers/fixtures";
import { clearFaults, graphFaults, graphJson } from "../helpers/faults";
import { claimSpecificJob, enqueueJob, getJobDetail, requestCancel } from "../../src/server/jobs/queue";
import { executeJob } from "../../src/server/jobs/framework";
import "../../src/server/jobs/handlers";
import { listInventory } from "../../src/server/inventory/store";
import { queueDeepScan } from "../../src/server/inventory/deep-scan";
import { refreshableSources, SOURCES } from "../../src/server/microsoft/catalog";
import { assertReadUrl } from "../../src/server/microsoft/collectors/read-paths";

/**
 * Operator-selected deep scans (file versions, experimental recycle bin) against the synthetic
 * fixture transport with injected faults. Nothing contacts Microsoft 365.
 */

afterEach(() => clearFaults());

async function setup() {
  const { ws } = await makeWorkspace("demo");
  const admin = await makeUser({ role: "admin" });
  const [conn] = await db()
    .select()
    .from(schema.tenantConnections)
    .where(eq(schema.tenantConnections.workspaceId, ws.id));
  await runJob(
    (
      await enqueueJob({
        workspaceId: ws.id,
        connectionId: conn!.id,
        type: "inventory.refresh",
        requestedBy: admin.user.id,
        input: { sources: ["sharepoint.sites"] },
      })
    ).id,
  );
  const sites = await listInventory(admin.actor, ws.id, "sharepoint.sites", { pageSize: 50 });
  const byName = (n: string) => String(sites.items.find((i) => i.data.displayName === n)!.data.id);
  return { ws, admin, conn: conn!, byName };
}

async function runJob(jobId: string, owner = "test-worker") {
  const job = await claimSpecificJob(jobId, owner, 60);
  if (!job) throw new Error("job not claimable");
  await executeJob(job, owner, 60);
  const [j] = await db().select().from(schema.jobs).where(eq(schema.jobs.id, jobId));
  return j!;
}

async function items(connId: string, source: string) {
  return db()
    .select()
    .from(schema.inventoryItems)
    .where(
      and(
        eq(schema.inventoryItems.connectionId, connId),
        eq(schema.inventoryItems.source, source),
        isNull(schema.inventoryItems.missingSince),
      ),
    );
}

async function snaps(jobId: string) {
  return db().select().from(schema.inventorySnapshots).where(eq(schema.inventorySnapshots.jobId, jobId));
}

const step = async (jobId: string, key: string, actor: Parameters<typeof getJobDetail>[0], ws: string) =>
  (await getJobDetail(actor, ws, jobId)).steps.find((s) => s.key === key)!;

describe("deep scans stay out of ordinary refreshes", () => {
  it("are not refreshable, scheduled or queued without explicit scope", async () => {
    const deep = SOURCES.filter((s) => s.deepScan).map((s) => s.key);
    expect(deep.sort()).toEqual([
      "sharepoint.file_versions",
      "sharepoint.libraries_graph",
      "sharepoint.recycle_bin_beta",
    ]);
    for (const k of deep) expect(refreshableSources()).not.toContain(k);
    expect(refreshableSources("sharepoint")).not.toContain("sharepoint.file_versions");
  });

  it("validates scope, workspace, count and the experimental acknowledgment", async () => {
    const a = await setup();
    const b = await setup();
    const fin = a.byName("Finance Team");
    await expect(
      queueDeepScan(a.admin.actor, a.ws.id, { kind: "file_versions", siteIds: [] }),
    ).rejects.toThrow();
    await expect(
      queueDeepScan(a.admin.actor, a.ws.id, { kind: "file_versions", siteIds: ["contoso.example,x,y"] }),
    ).rejects.toThrow();
    const six = Array.from({ length: 6 }, (_, i) => fin.replace(/.$/, String(i)));
    await expect(
      queueDeepScan(a.admin.actor, a.ws.id, { kind: "file_versions", siteIds: six }),
    ).rejects.toThrow();
    await expect(
      queueDeepScan(a.admin.actor, a.ws.id, { kind: "recycle_beta", siteIds: [fin] }),
    ).rejects.toMatchObject({ details: { reason: "experimental_ack_required" } });
    // Same synthetic site id, but a member of the other workspace only has no access here.
    const memberB = await makeUser();
    await addMember(b.ws.id, memberB.user.id, ["tenant.read", "scans.run"]);
    expect(
      (await queueDeepScan(memberB.actor, b.ws.id, { kind: "file_versions", siteIds: [fin] })).jobId,
    ).toBeTruthy();
    await expect(
      queueDeepScan(memberB.actor, a.ws.id, { kind: "file_versions", siteIds: [fin] }),
    ).rejects.toThrow();
    const reader = await makeUser();
    await addMember(a.ws.id, reader.user.id, ["tenant.read"]);
    await expect(
      queueDeepScan(reader.actor, a.ws.id, { kind: "file_versions", siteIds: [fin] }),
    ).rejects.toThrow();
    // A site id that is not current Graph inventory of this connection is refused.
    await db()
      .update(schema.inventoryItems)
      .set({ missingSince: new Date() })
      .where(
        and(
          eq(schema.inventoryItems.connectionId, a.conn.id),
          eq(schema.inventoryItems.source, "sharepoint.sites"),
        ),
      );
    await expect(
      queueDeepScan(a.admin.actor, a.ws.id, { kind: "file_versions", siteIds: [fin] }),
    ).rejects.toMatchObject({
      details: { reason: "site_not_in_inventory" },
    });
  });
});

describe("file version scan", () => {
  it("reads libraries, nested files and paged versions with GET-only allowlisted requests", async () => {
    const { ws, admin, conn, byName } = await setup();
    const seen: Array<{ method: string; url: string }> = [];
    graphFaults((req) => {
      seen.push({ method: req.method, url: req.url });
      return null;
    });
    const { jobId } = await queueDeepScan(admin.actor, ws.id, {
      kind: "file_versions",
      siteIds: [byName("Finance Team"), byName("IT Operations")],
    });
    const job = await runJob(jobId);
    expect(job.state).toBe("succeeded");
    for (const r of seen) {
      expect(r.method).toBe("GET");
      expect(new URL(r.url).pathname).not.toMatch(/\/content|restore|delete/i);
      expect(() => assertReadUrl(r.url)).not.toThrow();
    }
    // Two pages of delta (folders and the tombstone are not files) and two pages for file 5.
    expect(seen.some((r) => r.url.includes("/root/delta") && r.url.includes("skiptoken"))).toBe(true);
    expect(seen.some((r) => /items\/01I\d+DOCS5\/versions.*skiptoken/.test(r.url))).toBe(true);

    const rows = await items(conn.id, "sharepoint.file_versions");
    expect(rows).toHaveLength(30); // 2 sites x (12 + 3) files
    const get = (suffix: string) => rows.find((r) => r.externalId.endsWith(suffix))!.data;
    const f3 = get("DOCS3");
    expect(f3).toMatchObject({
      versionsStatus: "ok",
      currentVersionId: "3.0",
      versionCount: 3,
      versionBytesReturned: 30_000 + 29_500 + 29_000,
      historicalBytes: 29_500 + 29_000,
      currentInList: true,
      path: "/Reports/2025",
    });
    // No publication evidence: current version and historical bytes stay unknown.
    const f2 = get("DOCS2");
    expect(f2.currentVersionId).toBeNull();
    expect(f2.historicalBytes).toBeNull();
    expect((f2.versions as Array<{ isCurrent: unknown }>).every((v) => v.isCurrent === null)).toBe(true);
    expect(get("DOCS5").versionCount).toBe(12);

    const [snap] = await snaps(jobId);
    expect(snap!.status).toBe("complete");
    expect(snap!.itemCount).toBe(30);
    expect(snap!.coverage).toMatchObject({
      scope: "selected_sites",
      sites: 2,
      sitesListed: 2,
      drives: 4,
      drivesComplete: 4,
      filesDiscovered: 30,
      succeeded: 30,
      pending: 0,
      unsuccessful: 0,
    });
    const s = await step(jobId, "sharepoint.file_versions", admin.actor, ws.id);
    expect(s.attempts).toBe(1);
    const detail = JSON.stringify(await getJobDetail(admin.actor, ws.id, jobId));
    for (const leak of ["Synthetic file", "b!demo", "/Reports"]) expect(detail).not.toContain(leak);

    // Workspace isolation for the inventory view.
    const other = (await makeWorkspace("demo")).ws;
    const outsider = await makeUser();
    await addMember(other.id, outsider.user.id, ["tenant.read"]);
    await expect(listInventory(outsider.actor, ws.id, "sharepoint.file_versions")).rejects.toThrow();
    expect((await listInventory(admin.actor, ws.id, "sharepoint.file_versions", { pageSize: 5 })).total).toBe(
      30,
    );
  });

  it("defers on a long Retry-After, continues in the same job and snapshot, and keeps counts stable", async () => {
    const { ws, admin, conn, byName } = await setup();
    let throttled = 0;
    graphFaults((_req, path) => {
      if (/\/versions$/.test(path) && path.includes("DOCS7") && throttled === 0) {
        throttled++;
        return {
          ...graphJson(429, { error: { code: "TooManyRequests", message: "SYNTHETIC-RAW" } }),
          headers: new Headers({ "content-type": "application/json", "retry-after": "900" }),
        };
      }
      return null;
    });
    const { jobId } = await queueDeepScan(admin.actor, ws.id, {
      kind: "file_versions",
      siteIds: [byName("Legal")],
    });
    const first = await runJob(jobId);
    expect(first.state).toBe("queued");
    expect(first.runAfter!.getTime() - Date.now()).toBeGreaterThan(800_000);
    const s1 = await step(jobId, "sharepoint.file_versions", admin.actor, ws.id);
    expect(s1.displayState).toBe("deferred");
    expect(s1.diagnostics?.continuation?.reason).toBe("retry_after");
    await db().update(schema.jobs).set({ runAfter: new Date() }).where(eq(schema.jobs.id, jobId));
    const second = await runJob(jobId, "worker-b");
    expect(second.state).toBe("succeeded");
    const all = await snaps(jobId);
    expect(all).toHaveLength(1);
    expect(all[0]!.itemCount).toBe(15);
    expect(
      (await items(conn.id, "sharepoint.file_versions")).every((r) => r.data.versionsStatus === "ok"),
    ).toBe(true);
    expect((await step(jobId, "sharepoint.file_versions", admin.actor, ws.id)).attempts).toBe(2);
  });

  it("records per-file and per-library failures without marking them done or resolving anything", async () => {
    const { ws, admin, conn, byName } = await setup();
    graphFaults((_req, path) => {
      if (/DOCS4\/versions$/.test(path))
        return graphJson(403, { error: { code: "accessDenied", message: "SYNTHETIC-RAW" } });
      if (/b!demo-\d+-assets\/root\/delta$/.test(path))
        return graphJson(404, { error: { code: "itemNotFound" } });
      return null;
    });
    const { jobId } = await queueDeepScan(admin.actor, ws.id, {
      kind: "file_versions",
      siteIds: [byName("Legal")],
    });
    const job = await runJob(jobId);
    expect(job.state).toBe("partially_succeeded");
    const result = job.result as { completed: string[]; partial: Record<string, { reason: string }> };
    expect(result.completed).not.toContain("sharepoint.file_versions");
    expect(result.partial["sharepoint.file_versions"]!.reason).toBe("unsuccessful_targets");
    const rows = await items(conn.id, "sharepoint.file_versions");
    expect(rows).toHaveLength(12); // the failed library contributed nothing
    expect(rows.find((r) => r.externalId.endsWith("DOCS4"))!.data).toMatchObject({
      versionsStatus: "failed",
      failureCategory: "forbidden",
    });
    const s = await step(jobId, "sharepoint.file_versions", admin.actor, ws.id);
    expect(s.displayState).toBe("partial");
    expect(s.diagnostics?.coverage).toMatchObject({
      drives: 2,
      drivesUnsuccessful: 1,
      succeeded: 11,
      unsuccessful: 2,
      failureCategories: { forbidden: 1, not_found: 1 },
    });
    expect(JSON.stringify(s)).not.toContain("SYNTHETIC-RAW");
  });

  it("a cancel requested while deferred ends the job and closes the snapshot", async () => {
    const { ws, admin, byName } = await setup();
    graphFaults((_req, path) =>
      /\/versions$/.test(path)
        ? {
            ...graphJson(429, { error: { code: "TooManyRequests" } }),
            headers: new Headers({ "content-type": "application/json", "retry-after": "900" }),
          }
        : null,
    );
    const { jobId } = await queueDeepScan(admin.actor, ws.id, {
      kind: "file_versions",
      siteIds: [byName("Legal")],
    });
    expect((await runJob(jobId)).state).toBe("queued");
    await requestCancel(admin.actor, ws.id, jobId);
    const [j] = await db().select().from(schema.jobs).where(eq(schema.jobs.id, jobId));
    expect(["cancelled", "cancel_requested"]).toContain(j!.state);
    expect((await snaps(jobId)).every((s) => s.status !== "running")).toBe(true);
  });

  it("a worker that loses its lease leaves the scan to resume in the same snapshot", async () => {
    const { ws, admin, conn, byName } = await setup();
    let calls = 0;
    let jobId = "";
    graphFaults(async (_req, path) => {
      if (!/\/versions$/.test(path)) return null;
      calls++;
      if (calls === 6)
        await db()
          .update(schema.jobs)
          .set({ leaseOwner: "other-worker", leaseExpiresAt: new Date(Date.now() - 1000) })
          .where(eq(schema.jobs.id, jobId));
      return null;
    });
    jobId = (await queueDeepScan(admin.actor, ws.id, { kind: "file_versions", siteIds: [byName("Legal")] }))
      .jobId;
    const interrupted = await runJob(jobId, "worker-a");
    expect(interrupted.state).toBe("running");
    const resumed = await runJob(jobId, "worker-b");
    expect(resumed.state).toBe("succeeded");
    const all = await snaps(jobId);
    expect(all).toHaveLength(1);
    expect(all[0]!.itemCount).toBe(15);
    const rows = await items(conn.id, "sharepoint.file_versions");
    expect(rows).toHaveLength(15);
    expect(rows.every((r) => r.data.versionsStatus === "ok" && r.lastSnapshotId === all[0]!.id)).toBe(true);
  });
});

describe("experimental recycle bin read (beta)", () => {
  it("is skipped without the acknowledgment even when queued directly", async () => {
    const { ws, admin, conn, byName } = await setup();
    const seen: string[] = [];
    graphFaults((req) => {
      seen.push(req.url);
      return null;
    });
    const job = await enqueueJob({
      workspaceId: ws.id,
      connectionId: conn.id,
      type: "inventory.refresh",
      requestedBy: admin.user.id,
      input: { sources: ["sharepoint.recycle_bin_beta"], siteIds: [byName("Legal")] },
    });
    await runJob(job.id);
    expect(seen.some((u) => u.includes("/beta/"))).toBe(false);
    const s = await step(job.id, "sharepoint.recycle_bin_beta", admin.actor, ws.id);
    expect(s.displayState).toBe("skipped");
    expect(s.diagnostics?.reason).toBe("experimental_not_enabled");
  });

  it("separates empty, unsupported and inaccessible sites and never reports stage coverage", async () => {
    const { ws, admin, conn, byName } = await setup();
    const legal = byName("Legal");
    const finance = byName("Finance Team");
    graphFaults((_req, path) => {
      if (path.startsWith("/beta/sites/") && path.includes(finance))
        return graphJson(400, { error: { code: "invalidRequest", message: "SYNTHETIC-RAW" } });
      if (path.startsWith("/beta/sites/") && path.includes(byName("IT Operations")))
        return graphJson(403, { error: { code: "accessDenied" } });
      return null;
    });
    const { jobId } = await queueDeepScan(admin.actor, ws.id, {
      kind: "recycle_beta",
      siteIds: [legal, byName("Archive 2019"), finance, byName("IT Operations")],
      acknowledgeExperimental: true,
    });
    const job = await runJob(jobId);
    expect(job.state).toBe("partially_succeeded");
    const rows = await items(conn.id, "sharepoint.recycle_bin_beta");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.data.stage === null && r.externalId.startsWith(`${legal}|`))).toBe(true);
    const s = await step(jobId, "sharepoint.recycle_bin_beta", admin.actor, ws.id);
    expect(s.diagnostics?.coverage).toMatchObject({
      sites: 4,
      sitesListed: 2,
      sitesEmpty: 1,
      sitesUnsupported: 1,
      sitesInaccessible: 1,
      stageCoverage: "not_reported",
    });
    expect(JSON.stringify(s)).not.toContain("SYNTHETIC-RAW");
  });

  it("all sites refused: the source fails, earlier data stays and nothing broader is tried", async () => {
    const { ws, admin, conn, byName } = await setup();
    const legal = byName("Legal");
    const ok = await queueDeepScan(admin.actor, ws.id, {
      kind: "recycle_beta",
      siteIds: [legal],
      acknowledgeExperimental: true,
    });
    await runJob(ok.jobId);
    const before = (await items(conn.id, "sharepoint.recycle_bin_beta")).length;
    expect(before).toBeGreaterThan(0);
    const seen: string[] = [];
    graphFaults((req, path) => {
      seen.push(req.url);
      return path.startsWith("/beta/") ? graphJson(403, { error: { code: "accessDenied" } }) : null;
    });
    const { jobId } = await queueDeepScan(admin.actor, ws.id, {
      kind: "recycle_beta",
      siteIds: [legal],
      acknowledgeExperimental: true,
    });
    const job = await runJob(jobId);
    expect(job.state).toBe("failed");
    expect(seen.every((u) => u.includes("/beta/sites/") && u.includes("/recycleBin/items"))).toBe(true);
    expect((await items(conn.id, "sharepoint.recycle_bin_beta")).length).toBe(before);
    const s = await step(jobId, "sharepoint.recycle_bin_beta", admin.actor, ws.id);
    expect(s.diagnostics?.failure).toMatchObject({ kind: "graph", httpStatus: 403 });
  });
});
