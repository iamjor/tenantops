import { afterEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { db, schema } from "../../src/server/db/client";
import { makeUser, makeWorkspace } from "../helpers/fixtures";
import { clearFaults, graphFaults, graphJson } from "../helpers/faults";
import { claimSpecificJob, enqueueJob, getJobDetail } from "../../src/server/jobs/queue";
import { executeJob } from "../../src/server/jobs/framework";
import "../../src/server/jobs/handlers";
import { listInventory } from "../../src/server/inventory/store";
import { queueDeepScan } from "../../src/server/inventory/deep-scan";

/**
 * File version scans beyond the former 1,000-file terminal cap: operator budgets, exact resume
 * inside a delta page, lease loss during enumeration and malformed 200 responses. A synthetic
 * library of 2,600 files (pages of 400) is served by an injected fake transport.
 */

afterEach(() => clearFaults());

const TOTAL = 2600;
const PAGE = 400;
const DRIVE = "b!big-library";

function bigLibrary(opts: { onDelta?: (page: number) => Promise<void> | void } = {}) {
  const calls = { delta: 0, versions: 0 };
  graphFaults(async (req, path) => {
    const url = new URL(req.url);
    if (/^\/sites\/[^/]+\/drives$/.test(path))
      return graphJson(200, { value: [{ id: DRIVE, name: "Big library", driveType: "documentLibrary" }] });
    if (path === `/drives/${DRIVE}/root/delta`) {
      const page = Number(url.searchParams.get("$skiptoken") ?? "0");
      calls.delta++;
      await opts.onDelta?.(page);
      const items: Record<string, unknown>[] = [];
      for (let i = page * PAGE; i < Math.min(TOTAL, (page + 1) * PAGE); i++)
        items.push({
          id: `01BIG${i}`,
          name: `Synthetic ${i}.docx`,
          size: 1000 + i,
          file: {},
          parentReference: { path: `/drives/${DRIVE}/root:/Folder ${i % 7}` },
          publication: { versionId: "2.0" },
        });
      // A folder and a repeated item inside the page: neither may become a second record.
      items.push({ id: `01FOLDER${page}`, name: "Folder", folder: {} });
      if (page > 0) items.push({ ...items[0]!, id: `01BIG${page * PAGE - 1}` });
      const next = (page + 1) * PAGE < TOTAL ? new URL(req.url) : null;
      next?.searchParams.set("$skiptoken", String(page + 1));
      return graphJson(200, { value: items, ...(next ? { "@odata.nextLink": next.href } : {}) });
    }
    if (/^\/drives\/[^/]+\/items\/01BIG\d+\/versions$/.test(path)) {
      calls.versions++;
      return graphJson(200, {
        value: [
          { id: "2.0", size: 2000, lastModifiedDateTime: "2026-11-01T00:00:00Z" },
          { id: "1.0", size: 1000, lastModifiedDateTime: "2026-10-01T00:00:00Z" },
        ],
      });
    }
    return null;
  });
  return calls;
}

async function setup() {
  const { ws } = await makeWorkspace("demo");
  const admin = await makeUser({ role: "admin" });
  const [conn] = await db()
    .select()
    .from(schema.tenantConnections)
    .where(eq(schema.tenantConnections.workspaceId, ws.id));
  const job = await enqueueJob({
    workspaceId: ws.id,
    connectionId: conn!.id,
    type: "inventory.refresh",
    requestedBy: admin.user.id,
    input: { sources: ["sharepoint.sites"] },
  });
  await runJob(job.id);
  const sites = await listInventory(admin.actor, ws.id, "sharepoint.sites", { pageSize: 50 });
  const site = String(sites.items.find((i) => i.data.displayName === "IT Operations")!.data.id);
  return { ws, admin, conn: conn!, site };
}

async function runJob(jobId: string, owner = "test-worker") {
  const job = await claimSpecificJob(jobId, owner, 60);
  if (!job) throw new Error("job not claimable");
  await executeJob(job, owner, 60);
  const [j] = await db().select().from(schema.jobs).where(eq(schema.jobs.id, jobId));
  return j!;
}

async function fileRows(connId: string) {
  return db()
    .select()
    .from(schema.inventoryItems)
    .where(
      and(
        eq(schema.inventoryItems.connectionId, connId),
        eq(schema.inventoryItems.source, "sharepoint.file_versions"),
      ),
    );
}

describe("file version scan budgets", () => {
  it("validates the budget and sizes the job's execution budget from it", async () => {
    const { ws, admin, site } = await setup();
    for (const maxFiles of [99, 50_001, 1.5])
      await expect(
        queueDeepScan(admin.actor, ws.id, { kind: "file_versions", siteIds: [site], maxFiles }),
      ).rejects.toMatchObject({
        details: { reason: "scan_budget" },
      });
    await expect(
      queueDeepScan(admin.actor, ws.id, { kind: "file_versions", siteIds: [site], versionPages: 51 }),
    ).rejects.toThrow();
    await expect(
      queueDeepScan(admin.actor, ws.id, { kind: "file_versions", siteIds: [site], driveIds: ["bad/id"] }),
    ).rejects.toThrow();
    const { jobId } = await queueDeepScan(admin.actor, ws.id, {
      kind: "file_versions",
      siteIds: [site],
      maxFiles: 10_000,
    });
    const [j] = await db().select().from(schema.jobs).where(eq(schema.jobs.id, jobId));
    expect(j!.maxAttempts).toBe(23);
    expect(j!.input).toMatchObject({ scanBudget: { maxFiles: 10_000, versionPages: 5 } });
  });

  it("stops exactly at a budget reached inside a delta page and says so", async () => {
    const { ws, admin, conn, site } = await setup();
    bigLibrary();
    const { jobId } = await queueDeepScan(admin.actor, ws.id, {
      kind: "file_versions",
      siteIds: [site],
      maxFiles: 1500,
    });
    const job = await runJob(jobId);
    expect(job.state).toBe("partially_succeeded");
    const rows = await fileRows(conn.id);
    expect(rows).toHaveLength(1500);
    expect(new Set(rows.map((r) => r.externalId)).size).toBe(1500);
    expect(rows.every((r) => r.data.versionsStatus === "ok" && r.data.historicalBytes === 1000)).toBe(true);
    const step = (await getJobDetail(admin.actor, ws.id, jobId)).steps.find(
      (s) => s.key === "sharepoint.file_versions",
    )!;
    expect(step.diagnostics?.reason).toBe("target_limit");
    expect(step.diagnostics?.coverage).toMatchObject({
      budgetFiles: 1500,
      filesDiscovered: 1500,
      filesCapped: true,
      truncatedAt: 1500,
      succeeded: 1500,
      drivesComplete: 0,
    });
  });

  it("reads all 2,600 files across a lease loss mid-enumeration without skips or duplicates", async () => {
    const { ws, admin, conn, site } = await setup();
    let jobId = "";
    let stolen = false;
    const calls = bigLibrary({
      onDelta: async (page) => {
        if (page === 3 && !stolen) {
          stolen = true;
          await db()
            .update(schema.jobs)
            .set({ leaseOwner: "other-worker", leaseExpiresAt: new Date(Date.now() - 1000) })
            .where(eq(schema.jobs.id, jobId));
        }
      },
    });
    jobId = (
      await queueDeepScan(admin.actor, ws.id, { kind: "file_versions", siteIds: [site], maxFiles: 5000 })
    ).jobId;
    const first = await runJob(jobId, "worker-a");
    expect(first.state).toBe("running");
    const second = await runJob(jobId, "worker-b");
    expect(second.state).toBe("succeeded");
    const rows = await fileRows(conn.id);
    expect(rows).toHaveLength(TOTAL);
    expect(rows.every((r) => r.data.versionsStatus === "ok")).toBe(true);
    // Each version list read once per file (no reread of completed files after the resume).
    expect(calls.versions).toBe(TOTAL);
    const snaps = await db()
      .select()
      .from(schema.inventorySnapshots)
      .where(eq(schema.inventorySnapshots.jobId, jobId));
    expect(snaps).toHaveLength(1);
    expect(snaps[0]!.status).toBe("complete");
    expect(snaps[0]!.itemCount).toBe(TOTAL);
  }, 120_000);

  it("treats a 200 without a collection as malformed, never as empty", async () => {
    const { ws, admin, site } = await setup();
    graphFaults((_req, path) => {
      if (/^\/beta\/sites\/[^/]+\/recycleBin\/items$/.test(path)) return graphJson(200, { unexpected: true });
      if (/^\/drives\/[^/]+\/root\/delta$/.test(path)) return graphJson(200, {});
      return null;
    });
    const rb = await queueDeepScan(admin.actor, ws.id, {
      kind: "recycle_beta",
      siteIds: [site],
      acknowledgeExperimental: true,
    });
    const rbJob = await runJob(rb.jobId);
    // Nothing collected: the job fails as a whole; the step is partial with the site unsupported.
    expect(rbJob.state).toBe("failed");
    const rbStep = (await getJobDetail(admin.actor, ws.id, rb.jobId)).steps.find(
      (s) => s.key === "sharepoint.recycle_bin_beta",
    )!;
    expect(rbStep.displayState).toBe("partial");
    expect(rbStep.diagnostics?.coverage).toMatchObject({
      sitesListed: 0,
      sitesEmpty: 0,
      sitesUnsupported: 1,
    });
    const fv = await queueDeepScan(admin.actor, ws.id, { kind: "file_versions", siteIds: [site] });
    await runJob(fv.jobId);
    const fvStep = (await getJobDetail(admin.actor, ws.id, fv.jobId)).steps.find(
      (s) => s.key === "sharepoint.file_versions",
    )!;
    expect(fvStep.diagnostics?.coverage?.failureCategories).toMatchObject({ malformed_response: 2 });
  });
});
