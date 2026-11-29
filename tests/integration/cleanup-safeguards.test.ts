import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { addMember, makeUser, makeWorkspace } from "../helpers/fixtures";
import { clearFaults, psFaults, scripted } from "../helpers/faults";
import { loadDemoData, DEMO_SITE_URLS } from "../../src/server/demo/load";
import {
  acknowledgeScopeHold,
  approvePreview,
  createPreview,
  requestHoldReconcile,
} from "../../src/server/operations/previews";
import { listInventory } from "../../src/server/inventory/store";
import { runJobsInline } from "../../src/server/jobs/inline";
import { claimSpecificJob, enqueueJob, requestCancel } from "../../src/server/jobs/queue";
import { executeJob } from "../../src/server/jobs/framework";
import { db, schema } from "../../src/server/db/client";
import { setAccountStatus } from "../../src/server/auth/service";
import { DomainError } from "../../src/server/errors";
import { setPurgeBatchSizeForTests } from "../../src/server/jobs/handlers/sharepoint-ops";
import { siteGroupIdentities } from "../../src/server/microsoft/collectors/ps-collectors";

const site = (suffix: string) =>
  DEMO_SITE_URLS.find((u) => (suffix ? u.endsWith(suffix) : /\.com$/.test(u)))!;
const ROOT = site("");
const FINANCE = site("/sites/Finance");
const ATLAS = site("/sites/ProjectAtlas");
const DESIGN = site("/sites/ProjectAtlas-Design");
const IT = site("/sites/IT");

async function jobOf(id: string) {
  const [j] = await db().select().from(schema.jobs).where(eq(schema.jobs.id, id));
  return j!;
}
async function eventsOf(id: string) {
  return (await db().select().from(schema.jobEvents).where(eq(schema.jobEvents.jobId, id))).map(
    (e) => e.message,
  );
}
async function expectCode(p: Promise<unknown>, reason: string) {
  await expect(p).rejects.toSatisfy(
    (e: unknown) =>
      e instanceof DomainError && (e.details?.reason === reason || e.message === reason || e.code === reason),
  );
}
async function recycleIds(
  actor: Parameters<typeof listInventory>[0],
  ws: string,
  url: string,
  stage: "first" | "second",
  n: number,
) {
  const r = await listInventory(actor, ws, "sharepoint.recycle_bin", {
    pageSize: 200,
    scopePrefix: `${url}|`,
  });
  return r.items
    .filter((i) => i.data.stage === stage && !i.data.fromPreservationHold)
    .slice(0, n)
    .map((i) => String(i.data.id));
}
async function evidence(connectionId: string, url: string) {
  const [e] = await db()
    .select()
    .from(schema.retentionEvidence)
    .where(
      and(eq(schema.retentionEvidence.connectionId, connectionId), eq(schema.retentionEvidence.siteUrl, url)),
    );
  return e!;
}
async function setEvidence(
  connectionId: string,
  url: string,
  patch: Partial<{ state: string; evidence: Record<string, unknown>; collectedAt: Date }>,
) {
  await db()
    .update(schema.retentionEvidence)
    .set(patch)
    .where(
      and(eq(schema.retentionEvidence.connectionId, connectionId), eq(schema.retentionEvidence.siteUrl, url)),
    );
}

afterEach(() => {
  clearFaults();
  setPurgeBatchSizeForTests(null);
});

describe("recycle purge permanence and retention eligibility", () => {
  let ws: string;
  let cid: string;
  let admin: Awaited<ReturnType<typeof makeUser>>;

  beforeAll(async () => {
    const w = await makeWorkspace("demo");
    ws = w.ws.id;
    cid = w.conn.id;
    admin = await makeUser({ role: "admin" });
    await loadDemoData(ws, { inline: true });
  });

  it("marks a first-stage-only purge as permanent and deletes the items from both stages", async () => {
    const ids = await recycleIds(admin.actor, ws, ROOT, "first", 2);
    const { preview, jobId } = await createPreview(admin.actor, ws, {
      kind: "sp.recycle_purge",
      siteUrl: ROOT,
      itemIds: ids,
    });
    expect(preview.permanent).toBe(true);
    expect(preview.summary.firstStage).toBe(2);
    expect(preview.summary.secondStage).toBe(0);
    expect((preview.scope.retentionEvidence as { digest: string }).digest).toMatch(/^[0-9a-f]{64}$/);
    await approvePreview(admin.actor, ws, preview.id, preview.hash);
    await runJobsInline([jobId]);
    const j = await jobOf(jobId);
    expect(j.state).toBe("succeeded");
    expect((j.result as { permanent: boolean }).permanent).toBe(true);
    const after = await listInventory(admin.actor, ws, "sharepoint.recycle_bin", {
      pageSize: 200,
      scopePrefix: `${ROOT}|`,
    });
    const present = new Set(after.items.map((i) => String(i.data.id)));
    for (const id of ids) expect(present.has(id)).toBe(false);
  });

  it("covers group-connected sites through the Microsoft 365 Group location", async () => {
    const groups = await siteGroupIdentities(cid, [
      FINANCE,
      ATLAS,
      DESIGN,
      ROOT,
      "https://contoso.sharepoint.com/sites/NotInventoried",
    ]);
    expect(groups[FINANCE]).toMatchObject({ status: "connected", identityComplete: true });
    expect(groups[FINANCE]).toMatchObject({ mail: "finance@contoso.example", inInventory: true });
    expect(groups[DESIGN]).toMatchObject({ status: "not_connected" });
    expect(groups[ROOT]).toMatchObject({ status: "not_connected" });
    expect(groups["https://contoso.sharepoint.com/sites/NotInventoried"]).toMatchObject({
      status: "unknown",
    });
    expect((await evidence(cid, ATLAS)).state).toBe("retention_or_hold_present");
    expect((await evidence(cid, FINANCE)).state).toBe("none_found");
    const atlasIds = await recycleIds(admin.actor, ws, ATLAS, "second", 1);
    await expect(
      createPreview(admin.actor, ws, { kind: "sp.recycle_purge", siteUrl: ATLAS, itemIds: atlasIds }),
    ).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof DomainError &&
        (e.details?.exclusions as Array<{ reason: string }>).every(
          (x) => x.reason === "retention_or_hold_present",
        ),
    );
  });

  it("blocks cleanup on stale, incomplete, missing or failed evidence", async () => {
    const ids = await recycleIds(admin.actor, ws, DESIGN, "second", 1);
    const original = await evidence(cid, DESIGN);
    await setEvidence(cid, DESIGN, { collectedAt: new Date(Date.now() - 25 * 3_600_000) });
    await expect(
      createPreview(admin.actor, ws, { kind: "sp.recycle_purge", siteUrl: DESIGN, itemIds: ids }),
    ).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof DomainError &&
        (e.details?.exclusions as Array<{ reason: string }>)[0]?.reason === "retention_evidence_stale",
    );
    await setEvidence(cid, DESIGN, {
      collectedAt: new Date(),
      evidence: { state: "none_found", policies: [] },
    });
    await expectCode(
      createPreview(admin.actor, ws, {
        kind: "sp.version_trim",
        siteUrl: DESIGN,
        policy: { mode: "automatic" },
      }),
      "retention_coverage_incomplete",
    );
    // A failed collection overwrites an earlier "none_found" with "unknown".
    await setEvidence(cid, DESIGN, { evidence: original.evidence, collectedAt: new Date() });
    psFaults((s) =>
      s === "sp-retention-evidence"
        ? { mode: "replace", out: scripted("auth", { error: { class: "auth" } }) }
        : { mode: "pass" },
    );
    const scan = await enqueueJob({
      workspaceId: ws,
      connectionId: cid,
      type: "inventory.refresh",
      requestedBy: admin.user.id,
      input: { sources: ["sharepoint.retention_evidence"], siteUrls: [DESIGN] },
    });
    await runJobsInline([scan.id]);
    const failed = await evidence(cid, DESIGN);
    expect(failed.state).toBe("unknown");
    expect(failed.evidence.reason).toBe("collection_auth");
    await expectCode(
      createPreview(admin.actor, ws, {
        kind: "sp.version_trim",
        siteUrl: DESIGN,
        policy: { mode: "automatic" },
      }),
      "retention_eligibility_unknown",
    );
    clearFaults();
    await db()
      .delete(schema.retentionEvidence)
      .where(
        and(eq(schema.retentionEvidence.connectionId, cid), eq(schema.retentionEvidence.siteUrl, DESIGN)),
      );
    await expectCode(
      createPreview(admin.actor, ws, {
        kind: "sp.version_trim",
        siteUrl: DESIGN,
        policy: { mode: "automatic" },
      }),
      "retention_evidence_missing",
    );
    const rescan = await enqueueJob({
      workspaceId: ws,
      connectionId: cid,
      type: "inventory.refresh",
      requestedBy: admin.user.id,
      input: { sources: ["sharepoint.retention_evidence"], siteUrls: [DESIGN] },
    });
    await runJobsInline([rescan.id]);
    expect((await evidence(cid, DESIGN)).state).toBe("none_found");
  });

  it("refuses approval when evidence changed after the preview, even if still none_found", async () => {
    const ids = await recycleIds(admin.actor, ws, FINANCE, "second", 1);
    const { preview } = await createPreview(admin.actor, ws, {
      kind: "sp.recycle_purge",
      siteUrl: FINANCE,
      itemIds: ids,
    });
    const before = await evidence(cid, FINANCE);
    await setEvidence(cid, FINANCE, { evidence: { ...before.evidence, policies: ["new unrelated policy"] } });
    await expectCode(approvePreview(admin.actor, ws, preview.id, preview.hash), "retention_evidence_changed");
    await setEvidence(cid, FINANCE, { evidence: before.evidence });
    // Refreshing evidence with identical content keeps the preview approvable.
    await setEvidence(cid, FINANCE, { collectedAt: new Date() });
    await approvePreview(admin.actor, ws, preview.id, preview.hash);
    const [job] = await db().select().from(schema.jobs).where(eq(schema.jobs.previewId, preview.id));
    await runJobsInline([job!.id]);
    expect((await jobOf(job!.id)).state).toBe("succeeded");
  });

  it("a hold that appears after approval stops execution before any deletion", async () => {
    const ids = await recycleIds(admin.actor, ws, FINANCE, "second", 1);
    const { preview, jobId } = await createPreview(admin.actor, ws, {
      kind: "sp.recycle_purge",
      siteUrl: FINANCE,
      itemIds: ids,
    });
    await approvePreview(admin.actor, ws, preview.id, preview.hash);
    const before = await evidence(cid, FINANCE);
    await setEvidence(cid, FINANCE, {
      state: "retention_or_hold_present",
      evidence: { state: "retention_or_hold_present", policies: ["Case X"] },
    });
    const ps = psFaults();
    await runJobsInline([jobId]);
    const j = await jobOf(jobId);
    expect(j.state).toBe("failed");
    expect(j.error).toMatchObject({ reason: "retention_or_hold_present", changed: false });
    expect(ps.calls("sp-recycle-purge")).toBe(0);
    await setEvidence(cid, FINANCE, {
      state: before.state,
      evidence: before.evidence,
      collectedAt: new Date(),
    });
  });

  it("a resumed chunked purge re-checks evidence before each batch and keeps earlier outcomes", async () => {
    setPurgeBatchSizeForTests(1);
    const ids = await recycleIds(admin.actor, ws, FINANCE, "first", 3);
    const { preview, jobId } = await createPreview(admin.actor, ws, {
      kind: "sp.recycle_purge",
      siteUrl: FINANCE,
      itemIds: ids,
    });
    await approvePreview(admin.actor, ws, preview.id, preview.hash);
    const before = await evidence(cid, FINANCE);
    const ps = psFaults((s, n) =>
      s === "sp-recycle-purge" && n === 1
        ? {
            mode: "then",
            fn: () =>
              setEvidence(cid, FINANCE, {
                state: "retention_or_hold_present",
                evidence: { state: "retention_or_hold_present", policies: ["Hold added mid-run"] },
              }),
          }
        : { mode: "pass" },
    );
    await runJobsInline([jobId]);
    const j = await jobOf(jobId);
    expect(ps.calls("sp-recycle-purge")).toBe(1);
    expect(j.state).toBe("partially_succeeded");
    expect(j.result).toMatchObject({ confirmed: 1, pending: 2, stoppedReason: "retention_or_hold_present" });
    expect(String((j.result as { note: string }).note)).toMatch(/permanently deleted/);
    expect(
      (await eventsOf(jobId)).some((m) => m.includes("retention eligibility is no longer confirmed")),
    ).toBe(true);
    await setEvidence(cid, FINANCE, {
      state: before.state,
      evidence: before.evidence,
      collectedAt: new Date(),
    });
  });

  it("authority revoked between batches stops further deletions and reports the partial outcome", async () => {
    setPurgeBatchSizeForTests(1);
    const operator = await makeUser({ role: "standard" });
    await addMember(ws, operator.user.id, ["tenant.read", "previews.create", "cleanup.approve"]);
    const ids = await recycleIds(admin.actor, ws, ROOT, "second", 3);
    const { preview, jobId } = await createPreview(operator.actor, ws, {
      kind: "sp.recycle_purge",
      siteUrl: ROOT,
      itemIds: ids,
    });
    await approvePreview(operator.actor, ws, preview.id, preview.hash);
    const ps = psFaults((s, n) =>
      s === "sp-recycle-purge" && n === 1
        ? { mode: "then", fn: () => setAccountStatus(admin.user, operator.user.id, "disabled") }
        : { mode: "pass" },
    );
    await runJobsInline([jobId]);
    const j = await jobOf(jobId);
    expect(ps.calls("sp-recycle-purge")).toBe(1);
    expect(j.state).toBe("partially_succeeded");
    expect(String((j.result as { stoppedReason: string }).stoppedReason)).toMatch(/actor_disabled/);
    expect((j.result as { confirmed: number }).confirmed).toBe(1);
    const msgs = await eventsOf(jobId);
    expect(msgs.some((m) => m.includes("nothing was changed"))).toBe(false);
  });
});

describe("version trim remote boundaries", () => {
  let ws: string;
  let admin: Awaited<ReturnType<typeof makeUser>>;

  beforeAll(async () => {
    const w = await makeWorkspace("demo");
    ws = w.ws.id;
    admin = await makeUser({ role: "admin" });
    await loadDemoData(ws, { inline: true });
  });

  /** A separate demo workspace for tests that leave a site held (holds are permanent without evidence). */
  async function isolatedWs() {
    const w = await makeWorkspace("demo");
    await loadDemoData(w.ws.id, { inline: true });
    return w.ws.id;
  }

  async function approvedTrim(url: string, actor = admin.actor, w = ws) {
    const { preview, jobId } = await createPreview(actor, w, {
      kind: "sp.version_trim",
      siteUrl: url,
      policy: { mode: "delete_before_days", days: 365 },
    });
    await approvePreview(actor, w, preview.id, preview.hash);
    return { preview, jobId };
  }

  it("a typed pre-submit failure is a definite failure with nothing submitted and no scope hold", async () => {
    const { jobId } = await approvedTrim(IT);
    const ps = psFaults((s) =>
      s === "sp-version-trim-submit"
        ? { mode: "replace", out: scripted("auth", { phase: "pre_submit", error: { class: "auth" } }) }
        : { mode: "pass" },
    );
    await runJobsInline([jobId]);
    const j = await jobOf(jobId);
    expect(j.state).toBe("failed");
    expect(j.error).toMatchObject({ phase: "pre_submit", changed: false });
    expect(j.scopeHold).toBe(false);
    expect(ps.calls("sp-version-trim-submit")).toBe(1);
    expect(ps.calls("sp-version-trim-status")).toBe(0);
    // The scope is free again for a new preview.
    const again = await createPreview(admin.actor, ws, {
      kind: "sp.version_trim",
      siteUrl: IT,
      policy: { mode: "automatic" },
    });
    expect(again.preview.id).toBeTruthy();
  });

  it("a lost response after Microsoft accepted the job reconciles read-only without resubmitting", async () => {
    const { jobId } = await approvedTrim(FINANCE);
    const ps = psFaults((s) =>
      s === "sp-version-trim-submit" ? { mode: "after", out: scripted("cancelled") } : { mode: "pass" },
    );
    const owner = "w1";
    const job = (await claimSpecificJob(jobId, owner, 60))!;
    await executeJob(job, owner, 60);
    expect((await jobOf(jobId)).state).toBe("submitted_external");
    await runJobsInline([jobId], { maxRounds: 12 });
    const j = await jobOf(jobId);
    expect(j.state).toBe("succeeded");
    expect(ps.calls("sp-version-trim-submit")).toBe(1);
    expect((await eventsOf(jobId)).some((m) => m.includes("submitted by this execution"))).toBe(true);
  });

  it("an unexpected error after acceptance is rescheduled for read-only reconciliation", async () => {
    const { jobId } = await approvedTrim(DESIGN);
    const ps = psFaults((s) =>
      s === "sp-version-trim-submit"
        ? { mode: "throwAfter", error: new Error("db_connection_lost") }
        : { mode: "pass" },
    );
    const job = (await claimSpecificJob(jobId, "w2", 60))!;
    await executeJob(job, "w2", 60);
    const mid = await jobOf(jobId);
    expect(mid.state).toBe("submitted_external");
    expect((mid.error as { reason: string }).reason).toBe("handler_error_will_reconcile");
    await runJobsInline([jobId], { maxRounds: 12 });
    expect((await jobOf(jobId)).state).toBe("succeeded");
    expect(ps.calls("sp-version-trim-submit")).toBe(1);
  });

  it("an unconfirmed submission holds the site; acknowledgement and evidence-free reconciliation do not release it", async () => {
    const w = await isolatedWs();
    const { jobId } = await approvedTrim(ROOT, admin.actor, w);
    const ps = psFaults((s) =>
      s === "sp-version-trim-submit" ? { mode: "replace", out: scripted("timeout") } : { mode: "pass" },
    );
    await runJobsInline([jobId], { maxRounds: 12 });
    const j = await jobOf(jobId);
    expect(j.state).toBe("unknown_external_outcome");
    expect(j.scopeHold).toBe(true);
    expect((j.error as { reason: string }).reason).toBe("submission_unconfirmed");
    expect(ps.calls("sp-version-trim-submit")).toBe(1);
    expect(ps.calls("sp-version-trim-status")).toBe(3);
    const blocked = () =>
      createPreview(admin.actor, w, {
        kind: "sp.version_trim",
        siteUrl: ROOT,
        policy: { mode: "automatic" },
      });
    await expectCode(blocked(), "scope_unresolved");
    await expectCode(
      acknowledgeScopeHold({ kind: "mcp", user: admin.user, clientId: "c", tools: [] }, w, jobId),
      "human_session_required",
    );
    const stale = {
      ...admin.actor,
      session: { ...admin.actor.session, strongReauthAt: new Date(Date.now() - 3_600_000) },
    };
    await expectCode(acknowledgeScopeHold(stale, w, jobId), "reauth_required");
    expect(await acknowledgeScopeHold(admin.actor, w, jobId)).toMatchObject({
      acknowledged: true,
      released: false,
    });
    expect((await jobOf(jobId)).scopeHoldAcknowledgedBy).toBe(admin.user.id);
    await expectCode(acknowledgeScopeHold(admin.actor, w, jobId), "no_scope_hold");
    // Acknowledgement did not release anything.
    await expectCode(blocked(), "scope_unresolved");
    // Read-only reconciliation finds no correlated Microsoft job: no evidence, the hold stays.
    const { reconcileJobId } = await requestHoldReconcile(admin.actor, w, jobId);
    await runJobsInline([reconcileJobId]);
    expect((await jobOf(reconcileJobId)).state).toBe("partially_succeeded");
    expect((await jobOf(jobId)).scopeHoldResolvedAt).toBeNull();
    await expectCode(blocked(), "scope_unresolved");
    expect(ps.calls("sp-version-trim-submit")).toBe(1);
  });

  it("cancellation during reconciliation never submits and only stops a confirmed job", async () => {
    // Case 1: no remote job can be confirmed -> unknown outcome, no stop, no resubmission.
    const w1 = await isolatedWs();
    const a = await approvedTrim(IT, admin.actor, w1);
    let ps = psFaults((s) =>
      s === "sp-version-trim-submit"
        ? { mode: "replace", out: scripted("uncertain", { phase: "submit_call" }) }
        : { mode: "pass" },
    );
    let job = (await claimSpecificJob(a.jobId, "w3", 60))!;
    await executeJob(job, "w3", 60);
    await requestCancel(admin.actor, w1, a.jobId);
    await runJobsInline([a.jobId], { maxRounds: 6 });
    let j = await jobOf(a.jobId);
    expect(j.state).toBe("unknown_external_outcome");
    expect(ps.calls("sp-version-trim-submit")).toBe(1);
    expect(ps.calls("sp-version-trim-stop")).toBe(0);
    expect((await eventsOf(a.jobId)).some((m) => m.includes("nothing was resubmitted"))).toBe(true);
    expect(j.scopeHold).toBe(true);
    clearFaults();

    // Case 2: Microsoft accepted the job but the response was lost -> the confirmed job is stopped.
    const w2 = await isolatedWs();
    const b = await approvedTrim(IT, admin.actor, w2);
    ps = psFaults((s) =>
      s === "sp-version-trim-submit"
        ? { mode: "after", out: scripted("uncertain", { phase: "submit_call" }) }
        : { mode: "pass" },
    );
    job = (await claimSpecificJob(b.jobId, "w4", 60))!;
    await executeJob(job, "w4", 60);
    await requestCancel(admin.actor, w2, b.jobId);
    await runJobsInline([b.jobId], { maxRounds: 6 });
    j = await jobOf(b.jobId);
    expect(j.state).toBe("cancelled");
    expect((j.result as { restoration: string }).restoration).toBe("not_possible");
    expect(ps.calls("sp-version-trim-submit")).toBe(1);
    expect(ps.calls("sp-version-trim-stop")).toBe(1);
    // A stop request is not proof that processing ended: the site stays held.
    expect(j.result).toMatchObject({ remoteStopped: "unconfirmed" });
    expect(j.scopeHold).toBe(true);
  });

  it("authority revoked after submission: observe read-only, never stop or resubmit, report truthfully", async () => {
    const operator = await makeUser({ role: "standard" });
    await addMember(ws, operator.user.id, ["tenant.read", "previews.create", "cleanup.approve"]);
    const { jobId } = await approvedTrim(FINANCE, operator.actor);
    const ps = psFaults();
    const job = (await claimSpecificJob(jobId, "w5", 60))!;
    await executeJob(job, "w5", 60);
    expect((await jobOf(jobId)).state).toBe("submitted_external");
    await setAccountStatus(admin.user, operator.user.id, "disabled");
    await requestCancel(admin.actor, ws, jobId);
    await runJobsInline([jobId], { maxRounds: 12 });
    const j = await jobOf(jobId);
    expect(ps.calls("sp-version-trim-submit")).toBe(1);
    expect(ps.calls("sp-version-trim-stop")).toBe(0);
    expect(["succeeded", "partially_succeeded"]).toContain(j.state);
    expect(String((j.result as { authorityLost: string }).authorityLost)).toMatch(/actor_disabled/);
    const msgs = await eventsOf(jobId);
    expect(msgs.some((m) => m.includes("changes already made in Microsoft 365 remain"))).toBe(true);
    expect(msgs.some((m) => m.includes("nothing was changed"))).toBe(false);
  });

  it("a new trim job never adopts the Microsoft job of an earlier TenantOps job on the same scope", async () => {
    const first = await approvedTrim(DESIGN);
    await runJobsInline([first.jobId], { maxRounds: 12 });
    expect((await jobOf(first.jobId)).state).toBe("succeeded");
    // Immediately afterwards (inside the clock-skew allowance) a second job on the same scope.
    const second = await approvedTrim(DESIGN);
    const ps = psFaults();
    const job = (await claimSpecificJob(second.jobId, "w6", 60))!;
    await executeJob(job, "w6", 60);
    const [step] = await db()
      .select()
      .from(schema.jobSteps)
      .where(and(eq(schema.jobSteps.jobId, second.jobId), eq(schema.jobSteps.key, "submit")));
    expect(ps.calls("sp-version-trim-submit")).toBe(1);
    expect(step!.detail).toMatchObject({ phase: "accepted", reconciled: false });
    await runJobsInline([second.jobId], { maxRounds: 12 });
    expect((await jobOf(second.jobId)).state).toBe("succeeded");
  });

  it("a lease takeover during submission fences out the stale worker; the next owner reconciles", async () => {
    const { jobId } = await approvedTrim(IT);
    const ps = psFaults((s) =>
      s === "sp-version-trim-submit"
        ? {
            mode: "before",
            fn: async () => {
              // Another worker takes the job over (and also stalls) while this call is in flight.
              await db()
                .update(schema.jobs)
                .set({ leaseOwner: "other", leaseExpiresAt: new Date(Date.now() - 1000) })
                .where(eq(schema.jobs.id, jobId));
            },
          }
        : { mode: "pass" },
    );
    const job = (await claimSpecificJob(jobId, "stale", 60))!;
    await executeJob(job, "stale", 60);
    const mid = await jobOf(jobId);
    expect(mid.leaseOwner).toBe("other");
    expect((mid.checkpoint as { phase: string }).phase).toBe("reconcile");
    expect((await eventsOf(jobId)).some((m) => m.includes("accepted by Microsoft"))).toBe(false);
    await runJobsInline([jobId], { maxRounds: 12 });
    expect((await jobOf(jobId)).state).toBe("succeeded");
    expect(ps.calls("sp-version-trim-submit")).toBe(1);
  });
});
