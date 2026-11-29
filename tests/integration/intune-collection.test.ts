import { afterEach, describe, expect, it } from "vitest";
import { and, eq, isNotNull } from "drizzle-orm";
import { db, schema } from "../../src/server/db/client";
import { addMember, makeUser, makeWorkspace } from "../helpers/fixtures";
import { clearFaults, graphFaults, graphJson } from "../helpers/faults";
import { claimSpecificJob, enqueueJob, getJobDetail } from "../../src/server/jobs/queue";
import { executeJob } from "../../src/server/jobs/framework";
import "../../src/server/jobs/handlers";
import { POLICY_STATE_LIMITS } from "../../src/server/microsoft/collectors/graph-collectors";
import { listFindings } from "../../src/server/findings/service";

/**
 * Intune policy-state collection against the synthetic fixture transport with injected faults:
 * resumable, honest about partial results, and safe in the diagnostics it exposes.
 */

const POLICY = /^\/deviceManagement\/managedDevices\/([^/]+)\/deviceCompliancePolicyStates$/;
const SOURCES = ["intune.managed_devices", "intune.device_policy_states"];
const synthetic = (status: number, code: string) =>
  graphJson(status, { error: { code, message: "SYNTHETIC-RAW-PROVIDER-MESSAGE contoso.example" } });
const throttle = (seconds: string) => ({
  ...synthetic(429, "TooManyRequests"),
  headers: new Headers({ "content-type": "application/json", "retry-after": seconds }),
});
const policyPage = (id: string, extra: Record<string, unknown> = {}) =>
  graphJson(200, {
    value: [
      {
        id: `pol-${id.slice(0, 4)}`,
        displayName: "Synthetic baseline",
        state: "nonCompliant",
        settingStates: [],
      },
    ],
    ...extra,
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

async function refresh(wsId: string, connId: string, userId: string, sources = SOURCES) {
  const job = await enqueueJob({
    workspaceId: wsId,
    connectionId: connId,
    type: "inventory.refresh",
    requestedBy: userId,
    input: { sources },
  });
  return job.id;
}

/** One worker execution: claim (also after an expired lease) and run once. */
async function executeOnce(jobId: string, owner = "test-worker") {
  const job = await claimSpecificJob(jobId, owner, 60);
  if (!job) throw new Error("job not claimable");
  await executeJob(job, owner, 60);
  const [j] = await db().select().from(schema.jobs).where(eq(schema.jobs.id, jobId));
  return j!;
}

async function snapshots(jobId: string, source = "intune.device_policy_states") {
  return db()
    .select()
    .from(schema.inventorySnapshots)
    .where(and(eq(schema.inventorySnapshots.jobId, jobId), eq(schema.inventorySnapshots.source, source)));
}

async function policyItems(connId: string) {
  return db()
    .select()
    .from(schema.inventoryItems)
    .where(
      and(
        eq(schema.inventoryItems.connectionId, connId),
        eq(schema.inventoryItems.source, "intune.device_policy_states"),
      ),
    );
}

async function step(jobId: string, admin: Awaited<ReturnType<typeof makeUser>>, wsId: string) {
  const d = await getJobDetail(admin.actor, wsId, jobId);
  return d.steps.find((s) => s.key === "intune.device_policy_states")!;
}

describe("Intune policy-state collection", () => {
  it("collects every selected device completely and states the investigation scope", async () => {
    const { ws, admin, conn } = await setup();
    // One device pages its policy states: both pages must be read.
    let paged = "";
    const g = graphFaults((req, path) => {
      const m = POLICY.exec(path);
      if (!m) return null;
      paged ||= m[1]!;
      if (m[1] !== paged) return null;
      return req.url.includes("skiptoken")
        ? policyPage(m[1]!)
        : policyPage(`${m[1]!}x`, {
            "@odata.nextLink": `https://graph.microsoft.com/v1.0/deviceManagement/managedDevices/${m[1]}/deviceCompliancePolicyStates?$skiptoken=p2`,
          });
    });
    const jobId = await refresh(ws.id, conn.id, admin.user.id);
    const j = await executeOnce(jobId);
    expect(j.state).toBe("succeeded");
    const [snap] = await snapshots(jobId);
    expect(snap!.status).toBe("complete");
    expect(snap!.itemCount).toBe(4);
    expect(snap!.coverage).toMatchObject({
      scope: "selected_devices",
      managedDevices: 12,
      eligible: 4,
      targets: 4,
      succeeded: 4,
      pending: 0,
      unsuccessful: 0,
      policiesTruncated: 0,
    });
    const pagedItem = (await policyItems(conn.id)).find((i) => i.externalId === paged)!;
    expect((pagedItem.data.policies as unknown[]).length).toBe(2);
    expect(g.count("GET", `/deviceManagement/managedDevices/${paged}/deviceCompliancePolicyStates`)).toBe(2);
    const s = await step(jobId, admin, ws.id);
    expect(s.displayState).toBe("succeeded");
    expect(s.diagnostics).toMatchObject({ outcome: "complete", items: 4 });
  });

  it("marks capped policy pages and the target limit as partial, never complete", async () => {
    const { ws, admin, conn } = await setup();
    // 305 synthetic noncompliant devices: more than the investigation limit.
    const devices = Array.from({ length: 305 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      deviceName: `SYN-${i}`,
      complianceState: "noncompliant",
      userPrincipalName: `user${i}@contoso.example`,
    }));
    const endless = devices[0]!.id;
    graphFaults((req, path) => {
      if (path === "/deviceManagement/managedDevices") return graphJson(200, { value: devices });
      const m = POLICY.exec(path);
      if (!m) return null;
      // One device always returns another page: capped after maxPagesPerDevice.
      if (m[1] === endless)
        return policyPage(m[1]!, {
          "@odata.nextLink": `https://graph.microsoft.com/v1.0/deviceManagement/managedDevices/${m[1]}/deviceCompliancePolicyStates?$skiptoken=n`,
        });
      return policyPage(m[1]!);
    });
    const jobId = await refresh(ws.id, conn.id, admin.user.id);
    const j = await executeOnce(jobId);
    expect(j.state).toBe("partially_succeeded");
    const [snap] = await snapshots(jobId);
    expect(snap!.status).toBe("partial");
    expect(snap!.itemCount).toBe(POLICY_STATE_LIMITS.maxTargets);
    expect(snap!.coverage).toMatchObject({
      eligible: 305,
      targets: POLICY_STATE_LIMITS.maxTargets,
      truncatedAt: POLICY_STATE_LIMITS.maxTargets,
      succeeded: POLICY_STATE_LIMITS.maxTargets,
      policiesTruncated: 1,
    });
    const result = j.result as { completed: string[]; partial: Record<string, Record<string, unknown>> };
    expect(result.completed).toEqual(["intune.managed_devices"]);
    expect(result.partial["intune.device_policy_states"]).toMatchObject({
      outcome: "partial",
      items: POLICY_STATE_LIMITS.maxTargets,
      reason: "target_limit",
    });
    expect((await step(jobId, admin, ws.id)).displayState).toBe("partial");
  }, 60_000);

  it("retries a throttled request after Retry-After and records the throttling", async () => {
    const { ws, admin, conn } = await setup();
    let throttled = false;
    graphFaults((req, path) => {
      if (POLICY.test(path) && !throttled) {
        throttled = true;
        return throttle("0");
      }
      return null;
    });
    const jobId = await refresh(ws.id, conn.id, admin.user.id);
    expect((await executeOnce(jobId)).state).toBe("succeeded");
    const s = await step(jobId, admin, ws.id);
    expect(s.diagnostics).toMatchObject({ outcome: "complete", retry: { throttled: 1, maxWaitSeconds: 0 } });
  });

  it("defers instead of retrying early, then resumes into the same snapshot without losing records", async () => {
    const { ws, admin, conn } = await setup();
    let deferredId = "";
    const g = graphFaults((req, path) => {
      const m = POLICY.exec(path);
      if (m && !deferredId) {
        deferredId = m[1]!;
        return throttle("600");
      }
      return null;
    });
    const jobId = await refresh(ws.id, conn.id, admin.user.id);
    const before = Date.now();
    const first = await executeOnce(jobId);
    const listCalls = g.count("GET", "/deviceManagement/managedDevices");
    // Not terminal: queued again no earlier than the server-requested wait.
    expect(first.state).toBe("queued");
    expect(first.runAfter.getTime()).toBeGreaterThanOrEqual(before + 600_000 - 1000);
    expect(
      g.count("GET", `/deviceManagement/managedDevices/${deferredId}/deviceCompliancePolicyStates`),
    ).toBe(1);
    const s1 = await step(jobId, admin, ws.id);
    expect(s1.displayState).toBe("deferred");
    expect(s1.diagnostics).toMatchObject({
      outcome: "deferred",
      reason: "retry_after",
      continuation: { reason: "retry_after", notBefore: expect.any(String) },
    });
    const [running] = await snapshots(jobId);
    expect(running!.status).toBe("running");
    const earlier = (await policyItems(conn.id)).filter((i) => i.lastSnapshotId === running!.id);
    expect(earlier.length).toBeGreaterThan(0);
    expect(earlier.length).toBeLessThan(4);

    const second = await executeOnce(jobId);
    expect(second.state).toBe("succeeded");
    const snaps = await snapshots(jobId);
    expect(snaps).toHaveLength(1);
    expect(snaps[0]!.id).toBe(running!.id);
    expect(snaps[0]!.status).toBe("complete");
    expect(snaps[0]!.itemCount).toBe(4);
    const items = await policyItems(conn.id);
    expect(items).toHaveLength(4);
    expect(items.every((i) => i.lastSnapshotId === running!.id && i.missingSince === null)).toBe(true);
    // The managed-device source finished in the first execution and was not collected again.
    expect(g.count("GET", "/deviceManagement/managedDevices")).toBe(listCalls);
    expect(
      g.count("GET", `/deviceManagement/managedDevices/${deferredId}/deviceCompliancePolicyStates`),
    ).toBe(2);
  });

  it("exhausted throttling stays pending, continues within the attempt budget, then ends partial", async () => {
    const { ws, admin, conn } = await setup();
    let victim = "";
    const g = graphFaults((req, path) => {
      const m = POLICY.exec(path);
      if (!m) return null;
      victim ||= m[1]!;
      return m[1] === victim ? throttle("0") : null;
    });
    const jobId = await refresh(ws.id, conn.id, admin.user.id);
    const e1 = await executeOnce(jobId);
    expect(e1.state).toBe("queued");
    expect((await step(jobId, admin, ws.id)).diagnostics).toMatchObject({
      outcome: "deferred",
      reason: "transient_failures",
      coverage: { succeeded: 3, pending: 1, unsuccessful: 0, pendingCategories: { throttled: 1 } },
    });
    expect((await executeOnce(jobId)).state).toBe("queued");
    const e3 = await executeOnce(jobId);
    expect(e3.state).toBe("partially_succeeded");
    expect(e3.attempts).toBe(e3.maxAttempts);
    // Bounded: (maxRetries + 1) requests per execution, three executions, no outer retry loop.
    expect(g.count("GET", `/deviceManagement/managedDevices/${victim}/deviceCompliancePolicyStates`)).toBe(
      18,
    );
    const result = e3.result as { partial: Record<string, Record<string, unknown>> };
    expect(result.partial["intune.device_policy_states"]).toMatchObject({
      outcome: "partial",
      items: 3,
      reason: "unsuccessful_targets",
      coverage: { succeeded: 3, unsuccessful: 1, failureCategories: { throttled: 1 } },
    });
    const snaps = await snapshots(jobId);
    expect(snaps).toHaveLength(1);
    expect(snaps[0]!.status).toBe("partial");
    expect(snaps[0]!.itemCount).toBe(3);
  });

  it("one device failing while others succeed is partial with a safe category", async () => {
    const { ws, admin, conn } = await setup();
    let victim = "";
    graphFaults((req, path) => {
      const m = POLICY.exec(path);
      if (!m) return null;
      victim ||= m[1]!;
      return m[1] === victim ? synthetic(403, "Forbidden") : null;
    });
    const jobId = await refresh(ws.id, conn.id, admin.user.id);
    const j = await executeOnce(jobId);
    expect(j.state).toBe("partially_succeeded");
    const s = await step(jobId, admin, ws.id);
    expect(s.displayState).toBe("partial");
    expect(s.diagnostics).toMatchObject({
      outcome: "partial",
      items: 3,
      reason: "unsuccessful_targets",
      coverage: { succeeded: 3, unsuccessful: 1, failureCategories: { forbidden: 1 } },
    });
    const all = JSON.stringify(await getJobDetail(admin.actor, ws.id, jobId));
    expect(all).not.toContain("SYNTHETIC-RAW-PROVIDER-MESSAGE");
    expect(all).not.toContain("contoso.example");
  });

  it("401/403 for every device tried is a source failure classified by permissions, not throttling", async () => {
    const { ws, admin, conn } = await setup();
    const g = graphFaults((req, path) => (POLICY.test(path) ? synthetic(403, "Forbidden") : null));
    const jobId = await refresh(ws.id, conn.id, admin.user.id);
    const j = await executeOnce(jobId);
    expect(j.state).toBe("partially_succeeded");
    const calls = Object.entries(g.counts).filter(([k]) => POLICY.test(k.replace(/^GET /, "")));
    expect(calls.reduce((n, [, c]) => n + c, 0)).toBeLessThanOrEqual(4);
    const failed = (j.result as { failed: Record<string, Record<string, unknown>> }).failed;
    expect(failed["intune.device_policy_states"]).toMatchObject({ kind: "graph", httpStatus: 403 });
    const s = await step(jobId, admin, ws.id);
    expect(s.displayState).toBe("failed");
    expect(s.diagnostics?.failure).toMatchObject({ kind: "graph", httpStatus: 403, code: "Forbidden" });
    expect(s.diagnostics?.failure?.capabilityState).not.toBe("temporarily_unavailable");
  });

  it("an interrupted worker resumes: earlier records kept, failed targets retried, counts stable", async () => {
    const { ws, admin, conn } = await setup();
    const devices = Array.from({ length: 305 }, (_, i) => ({
      id: `00000000-0000-4000-9000-${String(i).padStart(12, "0")}`,
      deviceName: `SYN-${i}`,
      complianceState: "error",
    }));
    const flaky = devices[4]!.id;
    let calls = 0;
    let jobId = "";
    let stolen = false;
    graphFaults(async (req, path) => {
      if (path === "/deviceManagement/managedDevices") return graphJson(200, { value: devices });
      const m = POLICY.exec(path);
      if (!m) return null;
      calls++;
      if (m[1] === flaky && !stolen) return synthetic(500, "InternalServerError");
      if (calls === 45 && !stolen) {
        // Another worker takes over: this worker's next fenced write fails with lease loss.
        stolen = true;
        await db()
          .update(schema.jobs)
          .set({ leaseOwner: "other-worker", leaseExpiresAt: new Date(Date.now() - 1000) })
          .where(eq(schema.jobs.id, jobId));
      }
      return policyPage(m[1]!);
    });
    jobId = await refresh(ws.id, conn.id, admin.user.id);
    const interrupted = await executeOnce(jobId, "worker-a");
    expect(interrupted.state).toBe("running");
    const firstCalls = calls;
    const [snap] = await snapshots(jobId);
    expect(snap!.status).toBe("running");
    const kept = (await policyItems(conn.id)).length;
    expect(kept).toBeGreaterThan(0);
    const [cpRow] = await db().select().from(schema.jobs).where(eq(schema.jobs.id, jobId));
    const savedCp = (cpRow!.checkpoint as { sourceCp?: { ok?: string[] } }).sourceCp;
    const savedOk = savedCp?.ok?.length ?? 0;

    const resumed = await executeOnce(jobId, "worker-b");
    expect(resumed.state).toBe("partially_succeeded");
    const snaps = await snapshots(jobId);
    expect(snaps).toHaveLength(1);
    expect(snaps[0]!.status).toBe("partial");
    expect(snaps[0]!.itemCount).toBe(POLICY_STATE_LIMITS.maxTargets);
    expect(snaps[0]!.coverage).toMatchObject({
      targets: POLICY_STATE_LIMITS.maxTargets,
      succeeded: POLICY_STATE_LIMITS.maxTargets,
      pending: 0,
      unsuccessful: 0,
      truncatedAt: POLICY_STATE_LIMITS.maxTargets,
    });
    const items = await policyItems(conn.id);
    expect(items).toHaveLength(POLICY_STATE_LIMITS.maxTargets);
    expect(items.every((i) => i.lastSnapshotId === snap!.id && i.missingSince === null)).toBe(true);
    // The flaky device failed before the interruption and was collected after it.
    expect(items.some((i) => i.externalId === flaky)).toBe(true);
    // Resumed from the checkpoint (saved every 10 settled targets), not from the beginning: only
    // targets settled after the last save, plus in-flight ones, are requested again. The exact
    // request count before the lease loss is noticed depends on scheduling (53 to 55 observed), so
    // the bound uses the checkpoint the resumed execution started from: it requests exactly the
    // targets not recorded as succeeded there (one request each, no failures after the takeover).
    const resumedCalls = calls - firstCalls;
    expect(firstCalls).toBeGreaterThanOrEqual(45);
    expect(savedOk).toBeGreaterThanOrEqual(30);
    expect(resumedCalls).toBe(POLICY_STATE_LIMITS.maxTargets - savedOk);
  }, 60_000);

  it("a missing or failed managed-device inventory is skipped, not a successful zero", async () => {
    const { ws, admin, conn } = await setup();
    const g = graphFaults(() => null);
    const missing = await refresh(ws.id, conn.id, admin.user.id, ["intune.device_policy_states"]);
    const j1 = await executeOnce(missing);
    expect(j1.state).toBe("failed");
    expect(
      (j1.result as { partial: Record<string, unknown> }).partial["intune.device_policy_states"],
    ).toMatchObject({
      outcome: "skipped",
      items: 0,
      reason: "prerequisite_missing",
    });
    const [snap] = await snapshots(missing);
    expect(snap!.status).toBe("partial");
    const s1 = await step(missing, admin, ws.id);
    expect(s1.state).toBe("skipped");
    expect(s1.diagnostics).toMatchObject({
      outcome: "skipped",
      reason: "prerequisite_missing",
      coverage: { prerequisite: "intune.managed_devices", prerequisiteStatus: "missing" },
    });
    expect(Object.keys(g.counts).some((k) => k.includes("deviceCompliancePolicyStates"))).toBe(false);

    clearFaults();
    graphFaults((req, path) =>
      path === "/deviceManagement/managedDevices" ? synthetic(403, "Forbidden") : null,
    );
    const parentFailed = await refresh(ws.id, conn.id, admin.user.id);
    const j2 = await executeOnce(parentFailed);
    expect(j2.state).toBe("failed");
    expect(
      (j2.result as { partial: Record<string, unknown> }).partial["intune.device_policy_states"],
    ).toMatchObject({
      outcome: "skipped",
      reason: "prerequisite_incomplete",
      coverage: { prerequisiteStatus: "failed" },
    });
  });

  it("incomplete device coverage never resolves open findings", async () => {
    const { ws, admin, conn } = await setup();
    expect((await executeOnce(await refresh(ws.id, conn.id, admin.user.id))).state).toBe("succeeded");
    const open = async () =>
      (await listFindings(admin.actor, ws.id, { pageSize: 200 })).items.filter(
        (f) => f.kind === "intune_device_not_compliant" && f.status === "open",
      ).length;
    const before = await open();
    expect(before).toBeGreaterThan(0);
    // Page 1 claims every device is compliant, page 2 fails: the source is incomplete.
    graphFaults((req, path) => {
      if (path !== "/deviceManagement/managedDevices") return null;
      return req.url.includes("skiptoken")
        ? synthetic(500, "InternalServerError")
        : graphJson(200, {
            value: [{ id: "00000000-0000-4000-8000-000000000001", complianceState: "compliant" }],
            "@odata.nextLink":
              "https://graph.microsoft.com/v1.0/deviceManagement/managedDevices?$skiptoken=2",
          });
    });
    const j = await executeOnce(await refresh(ws.id, conn.id, admin.user.id));
    expect(j.state).toBe("failed");
    expect(await open()).toBe(before);
    const missingMarked = await db()
      .select()
      .from(schema.inventoryItems)
      .where(
        and(
          eq(schema.inventoryItems.connectionId, conn.id),
          eq(schema.inventoryItems.source, "intune.managed_devices"),
          isNotNull(schema.inventoryItems.missingSince),
        ),
      );
    expect(missingMarked).toHaveLength(0);
  });

  it("job details are refused across workspaces and never expose raw stored detail", async () => {
    const { ws, admin, conn } = await setup();
    const jobId = await refresh(ws.id, conn.id, admin.user.id);
    await executeOnce(jobId);
    await db()
      .update(schema.jobSteps)
      .set({
        state: "failed",
        detail: {
          status: "partial",
          items: 2,
          message: "SYNTHETIC-RAW-PROVIDER-MESSAGE",
          accessToken: "eyJsynthetic.token.value",
          clientSecret: "synthetic-client-secret",
          certPath: "/run/secrets/read.pfx",
          reportUrl: "https://contoso.sharepoint.com/r.csv?sig=synthetic",
          coverage: { failedSites: ["https://contoso.sharepoint.com/sites/Private"], token: "x" },
        },
      })
      .where(and(eq(schema.jobSteps.jobId, jobId), eq(schema.jobSteps.key, "intune.device_policy_states")));
    const text = JSON.stringify(await getJobDetail(admin.actor, ws.id, jobId));
    for (const leak of [
      "SYNTHETIC-RAW",
      "eyJsynthetic",
      "synthetic-client-secret",
      "read.pfx",
      "sig=",
      "sites/Private",
    ])
      expect(text).not.toContain(leak);
    const s = await step(jobId, admin, ws.id);
    expect(s.displayState).toBe("partial");
    expect(s.diagnostics).toEqual({ outcome: "partial", items: 2, coverage: { failedSites: 1 } });

    const other = (await makeWorkspace("demo")).ws;
    const outsider = await makeUser();
    await addMember(other.id, outsider.user.id, ["tenant.read"]);
    await expect(getJobDetail(outsider.actor, ws.id, jobId)).rejects.toThrow();
    await expect(getJobDetail(outsider.actor, other.id, jobId)).rejects.toThrow();
  });
});
