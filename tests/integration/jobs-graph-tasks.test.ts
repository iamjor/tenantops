import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { addMember, makeUser, makeWorkspace } from "../helpers/fixtures";
import { clearFaults, graphFaults, graphJson, psFaults } from "../helpers/faults";
import { loadDemoData, DEMO_SITE_URLS } from "../../src/server/demo/load";
import { approvePreview, createPreview, requestHoldReconcile } from "../../src/server/operations/previews";
import { listInventory } from "../../src/server/inventory/store";
import { runJobsInline } from "../../src/server/jobs/inline";
import {
  addEvent,
  claimSpecificJob,
  enqueueJob,
  heartbeat,
  LeaseLostError,
  leaseOf,
  saveCheckpoint,
  transitionJob,
  upsertStep,
} from "../../src/server/jobs/queue";
import { executeJob } from "../../src/server/jobs/framework";
import { db, schema } from "../../src/server/db/client";
import { setAccountStatus } from "../../src/server/auth/service";
import { DomainError } from "../../src/server/errors";
import { createTaskFromFinding, updateTask } from "../../src/server/tasks/service";

async function jobOf(id: string) {
  const [j] = await db().select().from(schema.jobs).where(eq(schema.jobs.id, id));
  return j!;
}
async function records(jobId: string) {
  return db().select().from(schema.mutationRecords).where(eq(schema.mutationRecords.jobId, jobId));
}

afterEach(() => clearFaults());

describe("lease fencing", () => {
  let ws: string;
  let cid: string;
  let admin: Awaited<ReturnType<typeof makeUser>>;

  beforeAll(async () => {
    const w = await makeWorkspace("demo");
    ws = w.ws.id;
    cid = w.conn.id;
    admin = await makeUser({ role: "admin" });
  });

  it("a worker that lost its lease cannot write checkpoints, steps, events or transitions", async () => {
    const job = await enqueueJob({
      workspaceId: ws,
      connectionId: cid,
      type: "noop.test",
      requestedBy: null,
      input: {},
    });
    const a = (await claimSpecificJob(job.id, "worker-a", 60))!;
    const leaseA = leaseOf(a);
    await saveCheckpoint(leaseA, { step: 1 });
    await db()
      .update(schema.jobs)
      .set({ leaseExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.jobs.id, job.id));
    // The same owner string reclaiming gets a new generation: the old claim stays fenced out.
    const b = (await claimSpecificJob(job.id, "worker-a", 60))!;
    const leaseB = leaseOf(b);
    expect(leaseB.generation).toBe(leaseA.generation + 1);
    await expect(saveCheckpoint(leaseA, { step: 2 })).rejects.toBeInstanceOf(LeaseLostError);
    await expect(upsertStep(leaseA, 1, "s", "stale step", { state: "running" })).rejects.toBeInstanceOf(
      LeaseLostError,
    );
    await expect(addEvent(job.id, "info", "stale event", undefined, leaseA)).rejects.toBeInstanceOf(
      LeaseLostError,
    );
    expect(await heartbeat(leaseA, 60)).toBe(false);
    expect(await transitionJob(leaseA, { state: "failed" })).toBe(false);
    expect((await jobOf(job.id)).checkpoint).toEqual({ step: 1 });
    await saveCheckpoint(leaseB, { step: 3 });
    expect(await heartbeat(leaseB, 60)).toBe(true);
    expect(await transitionJob(leaseB, { state: "succeeded" })).toBe(true);
    const done = await jobOf(job.id);
    expect(done.state).toBe("succeeded");
    expect(done.checkpoint).toEqual({ step: 3 });
    expect(await db().select().from(schema.jobSteps).where(eq(schema.jobSteps.jobId, job.id))).toHaveLength(
      0,
    );
  });

  it("a stale executeJob after takeover writes no mutation records and makes no remote call", async () => {
    await loadDemoData(ws, { inline: true });
    const url = DEMO_SITE_URLS.find((u) => u.endsWith("/sites/IT"))!;
    const inv = await listInventory(admin.actor, ws, "sharepoint.recycle_bin", {
      pageSize: 200,
      scopePrefix: `${url}|`,
    });
    const ids = inv.items
      .filter((i) => i.data.stage === "second" && !i.data.fromPreservationHold)
      .slice(0, 1)
      .map((i) => String(i.data.id));
    const { preview, jobId } = await createPreview(admin.actor, ws, {
      kind: "sp.recycle_purge",
      siteUrl: url,
      itemIds: ids,
    });
    await approvePreview(admin.actor, ws, preview.id, preview.hash);
    const stale = (await claimSpecificJob(jobId, "stale", 60))!;
    await db()
      .update(schema.jobs)
      .set({ leaseExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.jobs.id, jobId));
    await claimSpecificJob(jobId, "fresh", 60);
    const ps = psFaults();
    await executeJob(stale, "stale", 60);
    expect(ps.calls("sp-recycle-purge")).toBe(0);
    expect(await records(jobId)).toHaveLength(0);
    expect((await jobOf(jobId)).leaseOwner).toBe("fresh");
    await db()
      .update(schema.jobs)
      .set({ leaseExpiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.jobs.id, jobId));
    await runJobsInline([jobId]);
    expect((await jobOf(jobId)).state).toBe("succeeded");
    expect(ps.calls("sp-recycle-purge")).toBe(1);
  });
});

describe("Graph actions: verification, eligibility and authority", () => {
  let ws: string;
  let cid: string;
  let admin: Awaited<ReturnType<typeof makeUser>>;
  let members: string[];
  let vpnGroup: string;

  beforeAll(async () => {
    const w = await makeWorkspace("demo");
    ws = w.ws.id;
    cid = w.conn.id;
    admin = await makeUser({ role: "admin" });
    await loadDemoData(ws, { inline: true });
    const users = await listInventory(admin.actor, ws, "m365.users", { pageSize: 200 });
    const priv = new Set(
      (await listInventory(admin.actor, ws, "entra.privileged_roles", { pageSize: 500 })).items.map((r) =>
        String(r.data.principalId),
      ),
    );
    members = users.items
      .filter(
        (u) =>
          u.data.userType === "Member" &&
          u.data.accountEnabled === true &&
          !u.data.onPremisesSyncEnabled &&
          !priv.has(u.externalId),
      )
      .map((u) => u.externalId);
    expect(members.length).toBeGreaterThanOrEqual(8);
    const breakGlass = users.items.find((u) => String(u.data.displayName) === "Break Glass 01")!;
    await db().insert(schema.protectedTargets).values({
      workspaceId: ws,
      connectionId: cid,
      targetType: "user",
      externalId: breakGlass.externalId,
      label: "Break Glass 01",
      reason: "emergency access",
      createdBy: admin.user.id,
    });
    const groups = await listInventory(admin.actor, ws, "groups.groups", { pageSize: 200 });
    vpnGroup = groups.items.find((g) => g.data.displayName === "VPN Users")!.externalId;
  });

  async function approvedBlock(userIds: string[], actor = admin.actor) {
    const { preview, jobId } = await createPreview(actor, ws, { kind: "identity.block", userIds });
    await approvePreview(actor, ws, preview.id, preview.hash);
    return jobId;
  }

  it("an accepted change whose verification read fails is reconciled read-only, never replayed", async () => {
    const target = members[0]!;
    let failNext = 0;
    const g = graphFaults((req, path, counts) => {
      if (req.method === "PATCH" && path === `/users/${target}`) failNext = 1;
      else if (
        req.method === "GET" &&
        path === `/users/${target}` &&
        failNext > 0 &&
        counts[`PATCH /users/${target}`]
      ) {
        failNext--;
        return graphJson(500, { error: { code: "InternalServerError", message: "synthetic" } });
      }
      return null;
    });
    const jobId = await approvedBlock([target]);
    await runJobsInline([jobId], { maxRounds: 6 });
    const j = await jobOf(jobId);
    expect(g.count("PATCH", `/users/${target}`)).toBe(1);
    expect(j.state).toBe("succeeded");
    const [rec] = await records(jobId);
    expect(rec!.state).toBe("confirmed");
    expect(rec!.detail).toMatchObject({ reconciled: true, readOnly: true });
  });

  it("verification that never succeeds ends unknown with a scope hold, still without replay", async () => {
    const target = members[1]!;
    const g = graphFaults((req, path, counts) =>
      req.method === "GET" && path === `/users/${target}` && counts[`PATCH /users/${target}`]
        ? graphJson(500, { error: { code: "InternalServerError", message: "synthetic" } })
        : null,
    );
    const jobId = await approvedBlock([target]);
    await runJobsInline([jobId], { maxRounds: 8 });
    const j = await jobOf(jobId);
    expect(g.count("PATCH", `/users/${target}`)).toBe(1);
    expect(j.state).toBe("unknown_external_outcome");
    expect(j.scopeHold).toBe(true);
    expect((await records(jobId))[0]!.state).toBe("uncertain");
    // The hold is released only by read-only reconciliation that observes the target state.
    const again = await requestHoldReconcile(admin.actor, ws, jobId);
    await runJobsInline([again.reconcileJobId]);
    expect((await jobOf(jobId)).scopeHoldResolvedAt).toBeNull();
    clearFaults();
    const ok = await requestHoldReconcile(admin.actor, ws, jobId);
    await runJobsInline([ok.reconcileJobId]);
    expect((await jobOf(jobId)).scopeHoldResolvedAt).not.toBeNull();
    expect((await records(jobId))[0]!.state).toBe("confirmed");
    expect(g.count("PATCH", `/users/${target}`)).toBe(1);
  });

  it("re-checks privileged roles, protection and group type immediately before each change", async () => {
    const [p1, p2, p3] = [members[2]!, members[3]!, members[4]!];
    // Privileged role assigned after the preview.
    let g = graphFaults((req, path) =>
      path === "/roleManagement/directory/roleAssignments" && decodeURIComponent(req.url).includes(p1)
        ? graphJson(200, {
            value: [{ id: "ra-synthetic", roleDefinitionId: "62e90394-69f5-4237-9190-012177145e10" }],
          })
        : null,
    );
    let jobId = await approvedBlock([p1]);
    await runJobsInline([jobId]);
    const j = await jobOf(jobId);
    expect(g.count("PATCH", `/users/${p1}`)).toBe(0);
    expect(j.state).toBe("failed");
    expect((await records(jobId))[0]!.detail).toMatchObject({
      reason: "privileged_role_holder",
      changed: false,
    });
    clearFaults();

    // Added to the protected-target list after the preview.
    jobId = await approvedBlock([p2]);
    await db().insert(schema.protectedTargets).values({
      workspaceId: ws,
      connectionId: cid,
      targetType: "user",
      externalId: p2,
      label: "late",
      reason: "added after preview",
      createdBy: admin.user.id,
    });
    g = graphFaults();
    await runJobsInline([jobId]);
    expect(g.count("PATCH", `/users/${p2}`)).toBe(0);
    expect((await records(jobId))[0]!.detail).toMatchObject({ reason: "protected_target" });
    clearFaults();

    // Role assignments cannot be read: unknown eligibility blocks the change.
    g = graphFaults((_req, path) =>
      path === "/roleManagement/directory/roleAssignments"
        ? graphJson(403, { error: { code: "Authorization_RequestDenied", message: "synthetic" } })
        : null,
    );
    jobId = await approvedBlock([p3]);
    await runJobsInline([jobId]);
    expect(g.count("PATCH", `/users/${p3}`)).toBe(0);
    expect((await records(jobId))[0]!.detail).toMatchObject({ reason: "privilege_unassessable" });
    clearFaults();

    // The group became dynamic after the preview.
    const { preview, jobId: gj } = await createPreview(admin.actor, ws, {
      kind: "group.member_add",
      groupId: vpnGroup,
      userIds: [members[5]!],
    });
    await approvePreview(admin.actor, ws, preview.id, preview.hash);
    g = graphFaults((req, path) =>
      req.method === "GET" && path === `/groups/${vpnGroup}`
        ? graphJson(200, {
            id: vpnGroup,
            groupTypes: ["DynamicMembership"],
            onPremisesSyncEnabled: null,
            isAssignableToRole: false,
          })
        : null,
    );
    await runJobsInline([gj]);
    expect(g.count("POST", `/groups/${vpnGroup}/members/$ref`)).toBe(0);
    expect((await records(gj))[0]!.detail).toMatchObject({ reason: "dynamic_membership" });
  });

  it("authority revoked between targets stops further changes and keeps the partial outcome", async () => {
    const operator = await makeUser({ role: "standard" });
    await addMember(ws, operator.user.id, ["tenant.read", "previews.create", "identity.act"]);
    const [t1, t2] = [members[6]!, members[7]!];
    let disabled = false;
    const g = graphFaults(async (req) => {
      if (req.method === "PATCH" && !disabled) {
        // The operator is disabled while the first change is in flight.
        disabled = true;
        await setAccountStatus(admin.user, operator.user.id, "disabled");
      }
      return null;
    });
    const jobId = await approvedBlock([t1, t2], operator.actor);
    await runJobsInline([jobId]);
    const j = await jobOf(jobId);
    const patches = Object.entries(g.counts)
      .filter(([k]) => k.startsWith("PATCH "))
      .reduce((a, [, n]) => a + n, 0);
    expect(patches).toBe(1);
    expect(j.state).toBe("partially_succeeded");
    expect(String((j.result as { haltedReason: string }).haltedReason)).toMatch(/actor_disabled/);
  });
});

describe("finding-derived task deduplication respects visibility", () => {
  let ws: string;
  let ws2: string;
  let a: Awaited<ReturnType<typeof makeUser>>;
  let b: Awaited<ReturnType<typeof makeUser>>;
  let findingId: string;

  beforeAll(async () => {
    const w = await makeWorkspace("demo");
    ws = w.ws.id;
    ws2 = (await makeWorkspace("demo")).ws.id;
    await loadDemoData(ws, { inline: true });
    a = await makeUser();
    b = await makeUser();
    for (const u of [a, b]) {
      await addMember(ws, u.user.id, ["tenant.read", "tasks.manage"]);
      await addMember(ws2, u.user.id, ["tenant.read", "tasks.manage"]);
    }
    const [f] = await db()
      .select()
      .from(schema.findings)
      .where(and(eq(schema.findings.workspaceId, ws), eq(schema.findings.securitySensitive, false)))
      .limit(1);
    findingId = f!.id;
  });

  it("concurrent requests by one owner create one private task", async () => {
    const [r1, r2] = await Promise.all([
      createTaskFromFinding(a.actor, ws, findingId, { visibility: "private" }),
      createTaskFromFinding(a.actor, ws, findingId, { visibility: "private" }),
    ]);
    expect(r1.task.id).toBe(r2.task.id);
    expect([r1.deduplicated, r2.deduplicated].sort()).toEqual([false, true]);
  });

  it("another user's private task neither blocks nor leaks", async () => {
    const mine = await createTaskFromFinding(a.actor, ws, findingId, { visibility: "private" });
    const theirs = await createTaskFromFinding(b.actor, ws, findingId, { visibility: "private" });
    expect(theirs.deduplicated).toBe(false);
    expect(theirs.task.id).not.toBe(mine.task.id);
    expect(JSON.stringify(theirs)).not.toContain(mine.task.id);
    // A shared task is still possible and deduplicates for everyone who can see it.
    const shared = await createTaskFromFinding(b.actor, ws, findingId, { visibility: "shared" });
    expect(shared.deduplicated).toBe(false);
    const again = await createTaskFromFinding(a.actor, ws, findingId, { visibility: "shared" });
    expect(again).toMatchObject({ deduplicated: true, task: { id: shared.task.id } });
    // Making a private task shared while a shared one exists is a conflict about the visible task only.
    await expect(
      updateTask(a.actor, ws, mine.task.id, { visibility: "shared", version: mine.task.version }),
    ).rejects.toSatisfy(
      (e: unknown) =>
        e instanceof DomainError &&
        e.details?.reason === "duplicate_finding_task" &&
        !JSON.stringify(e.details).includes(theirs.task.id),
    );
  });

  it("findings from another workspace are not found", async () => {
    await expect(createTaskFromFinding(a.actor, ws2, findingId)).rejects.toSatisfy(
      (e: unknown) => e instanceof DomainError && e.code === "not_found",
    );
  });
});

describe("authority loss before execution", () => {
  it("does not consume the approval or mark the preview executed", async () => {
    const w = await makeWorkspace("demo");
    const admin = await makeUser({ role: "admin" });
    await loadDemoData(w.ws.id, { inline: true });
    const operator = await makeUser({ role: "standard" });
    await addMember(w.ws.id, operator.user.id, ["tenant.read", "previews.create", "cleanup.approve"]);
    const url = DEMO_SITE_URLS.find((u) => u.endsWith("/sites/IT"))!;
    const inv = await listInventory(admin.actor, w.ws.id, "sharepoint.recycle_bin", {
      pageSize: 200,
      scopePrefix: `${url}|`,
    });
    const ids = inv.items
      .filter((i) => i.data.stage === "second" && !i.data.fromPreservationHold)
      .slice(0, 1)
      .map((i) => String(i.data.id));
    // The admin approves a preview the operator created; then the operator (requester) is disabled.
    const { preview, jobId } = await createPreview(operator.actor, w.ws.id, {
      kind: "sp.recycle_purge",
      siteUrl: url,
      itemIds: ids,
    });
    await approvePreview(admin.actor, w.ws.id, preview.id, preview.hash);
    await setAccountStatus(admin.user, operator.user.id, "disabled");
    const ps = psFaults();
    await runJobsInline([jobId]);
    const j = await jobOf(jobId);
    expect(j.state).toBe("failed");
    expect(j.error).toMatchObject({ changed: false });
    expect(ps.calls("sp-recycle-purge")).toBe(0);
    const [approval] = await db()
      .select()
      .from(schema.approvals)
      .where(eq(schema.approvals.previewId, preview.id));
    expect(approval!.consumedAt).toBeNull();
    const [p] = await db().select().from(schema.previews).where(eq(schema.previews.id, preview.id));
    expect(p!.status).toBe("approved");
  });
});
