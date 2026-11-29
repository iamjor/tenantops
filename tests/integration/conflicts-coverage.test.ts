import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { and, eq, isNull } from "drizzle-orm";
import { makeUser, makeWorkspace } from "../helpers/fixtures";
import { clearFaults, graphFaults, graphJson, psFaults, scripted } from "../helpers/faults";
import { loadDemoData, DEMO_SITE_URLS } from "../../src/server/demo/load";
import {
  acknowledgeScopeHold,
  approvePreview,
  createPreview,
  requestHoldReconcile,
} from "../../src/server/operations/previews";
import { retentionGate } from "../../src/server/operations/retention-gate";
import { capabilityMatrix, capabilityState } from "../../src/server/microsoft/capabilities";
import { listInventory } from "../../src/server/inventory/store";
import { runJobsInline } from "../../src/server/jobs/inline";
import { claimSpecificJob } from "../../src/server/jobs/queue";
import { executeJob } from "../../src/server/jobs/framework";
import { db, schema } from "../../src/server/db/client";
import { setClientDecoratorsForTests } from "../../src/server/microsoft/clients";
import { DomainError } from "../../src/server/errors";

const IT = DEMO_SITE_URLS.find((u) => u.endsWith("/sites/IT"))!;
const FINANCE = DEMO_SITE_URLS.find((u) => u.endsWith("/sites/Finance"))!;

async function jobOf(id: string) {
  const [j] = await db().select().from(schema.jobs).where(eq(schema.jobs.id, id));
  return j!;
}
async function records(jobId: string) {
  return db().select().from(schema.mutationRecords).where(eq(schema.mutationRecords.jobId, jobId));
}
async function reservations(jobId: string) {
  return db().select().from(schema.scopeReservations).where(eq(schema.scopeReservations.jobId, jobId));
}
async function expectCode(p: Promise<unknown>, reason: string) {
  await expect(p).rejects.toSatisfy(
    (e: unknown) =>
      e instanceof DomainError && (e.details?.reason === reason || e.message === reason || e.code === reason),
  );
}

afterEach(() => clearFaults());

async function demo() {
  const w = await makeWorkspace("demo");
  const admin = await makeUser({ role: "admin" });
  await loadDemoData(w.ws.id, { inline: true });
  const users = await listInventory(admin.actor, w.ws.id, "m365.users", { pageSize: 200 });
  const priv = new Set(
    (await listInventory(admin.actor, w.ws.id, "entra.privileged_roles", { pageSize: 500 })).items.map((r) =>
      String(r.data.principalId),
    ),
  );
  const members = users.items
    .filter(
      (u) =>
        u.data.userType === "Member" &&
        u.data.accountEnabled === true &&
        !u.data.onPremisesSyncEnabled &&
        !priv.has(u.externalId),
    )
    .map((u) => u.externalId);
  const breakGlass = users.items.find((u) => String(u.data.displayName) === "Break Glass 01")!;
  await db().insert(schema.protectedTargets).values({
    workspaceId: w.ws.id,
    connectionId: w.conn.id,
    targetType: "user",
    externalId: breakGlass.externalId,
    label: "Break Glass 01",
    reason: "emergency access",
    createdBy: admin.user.id,
  });
  return { ws: w.ws.id, cid: w.conn.id, admin, members };
}

describe("per-resource conflict protection", () => {
  let t: Awaited<ReturnType<typeof demo>>;
  beforeAll(async () => {
    t = await demo();
  });

  const block = async (userIds: string[]) => {
    const { preview, jobId } = await createPreview(t.admin.actor, t.ws, { kind: "identity.block", userIds });
    return { preview, jobId, approve: () => approvePreview(t.admin.actor, t.ws, preview.id, preview.hash) };
  };

  it("intersecting target sets conflict at approval; disjoint sets and other operation families do not", async () => {
    const [a, b, c, d] = t.members;
    const ab = await block([a!, b!]);
    await ab.approve();
    const bc = await block([b!, c!]);
    await expectCode(bc.approve(), "scope_busy");
    const cd = await block([c!, d!]);
    await cd.approve();
    // License changes on the same user are a different family and do not conflict with identity actions.
    expect((await reservations(ab.jobId)).map((r) => r.resourceKey).sort()).toEqual(
      [`identity:${t.cid}:${a}`, `identity:${t.cid}:${b}`].sort(),
    );
    await runJobsInline([ab.jobId, cd.jobId]);
    expect((await reservations(ab.jobId)).every((r) => r.releasedAt)).toBe(true);
    // Once released, the previously conflicting preview can be approved.
    await bc.approve().catch((e) => {
      // b is now blocked already: the preview may have no eligible candidate change, but not a conflict.
      expect((e as DomainError).details?.reason).not.toBe("scope_busy");
    });
  });

  it("concurrent intersecting approvals: exactly one wins", async () => {
    const [, , , , e, f, g] = t.members;
    const p1 = await block([e!, f!]);
    const p2 = await block([f!, g!]);
    const results = await Promise.allSettled([p1.approve(), p2.approve()]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect((rejected.reason as DomainError).details?.reason).toBe("scope_busy");
    const open = await db()
      .select()
      .from(schema.scopeReservations)
      .where(
        and(
          eq(schema.scopeReservations.resourceKey, `identity:${t.cid}:${f}`),
          isNull(schema.scopeReservations.releasedAt),
        ),
      );
    expect(open).toHaveLength(1);
  });

  it("partial success with an uncertain item keeps that item's resource held, releases the rest", async () => {
    const ws2 = await demo();
    const [ok, bad, other] = ws2.members;
    graphFaults((req, path, counts) =>
      req.method === "GET" && path === `/users/${bad}` && counts[`PATCH /users/${bad}`]
        ? graphJson(500, { error: { code: "InternalServerError", message: "synthetic" } })
        : null,
    );
    const { preview, jobId } = await createPreview(ws2.admin.actor, ws2.ws, {
      kind: "identity.block",
      userIds: [ok!, bad!],
    });
    await approvePreview(ws2.admin.actor, ws2.ws, preview.id, preview.hash);
    await runJobsInline([jobId], { maxRounds: 8 });
    const j = await jobOf(jobId);
    expect(j.state).toBe("partially_succeeded");
    expect(j.scopeHold).toBe(true);
    const res = await reservations(jobId);
    expect(res.find((r) => r.resourceKey.endsWith(bad!))).toMatchObject({ state: "held", releasedAt: null });
    expect(res.find((r) => r.resourceKey.endsWith(ok!))!.releasedAt).not.toBeNull();
    // A new preview touching the uncertain user is refused; one touching only resolved users is not.
    await expectCode(
      createPreview(ws2.admin.actor, ws2.ws, { kind: "identity.block", userIds: [bad!, other!] }),
      "scope_unresolved",
    );
    const fine = await createPreview(ws2.admin.actor, ws2.ws, { kind: "identity.block", userIds: [other!] });
    expect(fine.preview.id).toBeTruthy();
    // Acknowledgement records only.
    await acknowledgeScopeHold(ws2.admin.actor, ws2.ws, jobId);
    await expectCode(
      createPreview(ws2.admin.actor, ws2.ws, { kind: "identity.block", userIds: [bad!] }),
      "scope_unresolved",
    );
  });

  it("a crash after the write intent never replays the write; lagging reads end confirmed by reconciliation only", async () => {
    const ws3 = await demo();
    const target = ws3.members[0]!;
    let lagReads = 0;
    let jobId = "";
    const g = graphFaults(async (req, path, counts) => {
      if (req.method === "PATCH" && path === `/users/${target}` && counts[key()] === 1) {
        // The worker loses its lease while the request is in flight; the request still lands.
        await db()
          .update(schema.jobs)
          .set({ leaseOwner: "other", leaseExpiresAt: new Date(Date.now() - 1000) })
          .where(eq(schema.jobs.id, jobId));
        lagReads = 3;
      }
      if (req.method === "GET" && path === `/users/${target}` && lagReads > 0) {
        // Directory read lag: the accepted change is not visible yet.
        lagReads--;
        return graphJson(200, { id: target, accountEnabled: true, onPremisesSyncEnabled: null });
      }
      return null;
    });
    const key = () => `PATCH /users/${target}`;
    const p = await createPreview(ws3.admin.actor, ws3.ws, { kind: "identity.block", userIds: [target] });
    jobId = p.jobId;
    await approvePreview(ws3.admin.actor, ws3.ws, p.preview.id, p.preview.hash);
    const job = (await claimSpecificJob(jobId, "dying", 60))!;
    await executeJob(job, "dying", 60);
    expect((await records(jobId))[0]!.state).toBe("attempted");
    await runJobsInline([jobId], { maxRounds: 8 });
    expect(g.count("PATCH", `/users/${target}`)).toBe(1);
    const j = await jobOf(jobId);
    expect(j.state).toBe("succeeded");
    expect((await records(jobId))[0]!.detail).toMatchObject({ priorState: "attempted" });
  });
});

describe("privilege sources re-checked before each change", () => {
  let t: Awaited<ReturnType<typeof demo>>;
  beforeAll(async () => {
    t = await demo();
  });

  async function approved(userId: string) {
    const { preview, jobId } = await createPreview(t.admin.actor, t.ws, {
      kind: "identity.block",
      userIds: [userId],
    });
    await approvePreview(t.admin.actor, t.ws, preview.id, preview.hash);
    return jobId;
  }

  it("blocks PIM-eligible, role-group-derived and unreadable privilege, with zero writes", async () => {
    const [eligible, viaGroup, partialGroup, unreadable] = t.members;
    const cases: Array<[string, string, Parameters<typeof graphFaults>[0]]> = [
      [
        eligible!,
        "privileged_role_holder",
        (_r, path) =>
          path === "/roleManagement/directory/roleEligibilityScheduleInstances" && _r.url.includes(eligible!)
            ? graphJson(200, {
                value: [
                  {
                    id: "e1",
                    principalId: eligible,
                    roleDefinitionId: "62e90394-69f5-4237-9190-012177145e10",
                  },
                ],
              })
            : null,
      ],
      [
        viaGroup!,
        "privileged_role_holder",
        (_r, path) =>
          path === `/users/${viaGroup}/transitiveMemberOf`
            ? graphJson(200, {
                value: [
                  {
                    "@odata.type": "#microsoft.graph.group",
                    id: "aaaaaaaa-1111-4111-8111-000000000001",
                    isAssignableToRole: true,
                  },
                ],
              })
            : null,
      ],
      [
        partialGroup!,
        "privilege_unassessable",
        (_r, path) =>
          path === `/users/${partialGroup}/transitiveMemberOf`
            ? // Limited information for an inaccessible object: isAssignableToRole is missing.
              graphJson(200, {
                value: [
                  { "@odata.type": "#microsoft.graph.group", id: "aaaaaaaa-1111-4111-8111-000000000002" },
                ],
              })
            : null,
      ],
      [
        unreadable!,
        "privilege_unassessable",
        (_r, path) =>
          path === "/roleManagement/directory/roleEligibilityScheduleInstances"
            ? graphJson(403, { error: { code: "Authorization_RequestDenied", message: "synthetic" } })
            : null,
      ],
    ];
    for (const [user, reason, intercept] of cases) {
      const jobId = await approved(user);
      const g = graphFaults(intercept);
      await runJobsInline([jobId]);
      expect(g.count("PATCH", `/users/${user}`)).toBe(0);
      expect((await records(jobId))[0]!.detail).toMatchObject({ reason, changed: false });
      expect((await jobOf(jobId)).state).toBe("failed");
      clearFaults();
    }
  });
});

describe("live availability is unavailable without proof", () => {
  it("purge, trim, identity and group actions are unsupported in live workspaces at every boundary", async () => {
    const w = await makeWorkspace("live");
    const admin = await makeUser({ role: "admin" });
    for (const k of [
      "write:sharepoint.recycle_purge",
      "write:sharepoint.version_trim",
      "write:identity.block",
      "write:group.member_add",
    ])
      expect(await capabilityState(w.conn.id, k)).toBe("unsupported");
    expect(await capabilityState(w.conn.id, "write:license.change")).not.toBe("unsupported");
    const matrix = await capabilityMatrix(admin.actor, w.ws.id);
    // The view names the gate as product support; the enforcement above stays "unsupported".
    const purge = matrix.find((c) => c.capability === "write:sharepoint.recycle_purge")!;
    expect(purge).toMatchObject({ support: "gated", gate: "retention_coverage_unverified" });
    expect(purge.effective).not.toBe("available");
    await db()
      .update(schema.tenantConnections)
      .set({ writesEnabled: true })
      .where(eq(schema.tenantConnections.id, w.conn.id));
    await expectCode(
      createPreview(admin.actor, w.ws.id, {
        kind: "sp.version_trim",
        siteUrl: "https://contoso.sharepoint.com/sites/IT",
        policy: { mode: "automatic" },
      }),
      "retention_coverage_unverified",
    );
    await expectCode(
      createPreview(admin.actor, w.ws.id, {
        kind: "identity.block",
        userIds: ["11111111-1111-4111-8111-111111111111"],
      }),
      "privilege_coverage_unverified",
    );
  });

  it("the retention gate never accepts synthetic or unverified coverage for a live workspace", async () => {
    const w = await makeWorkspace("live");
    const url = "https://contoso.sharepoint.com/sites/Example";
    for (const coverage of [
      { complete: true, holdVisibility: "verified_synthetic", itemLabels: "verified_synthetic" },
      { complete: true, holdVisibility: "unverified", itemLabels: "verified" },
      { complete: true, holdVisibility: "verified", itemLabels: "unverified" },
    ]) {
      await db()
        .insert(schema.retentionEvidence)
        .values({
          workspaceId: w.ws.id,
          connectionId: w.conn.id,
          siteUrl: url,
          state: "none_found",
          evidence: { state: "none_found", coverage },
          collectedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: [schema.retentionEvidence.connectionId, schema.retentionEvidence.siteUrl],
          set: { evidence: { state: "none_found", coverage }, collectedAt: new Date() },
        });
      const g = await retentionGate(w.conn.id, url, { previewStaleHours: 24, mode: "live" });
      expect(g).toMatchObject({ eligible: false, reason: "retention_coverage_unverified" });
    }
  });

  it("a job approved in demo cannot run once its workspace is live; the approval is not consumed", async () => {
    const t = await demo();
    const inv = await listInventory(t.admin.actor, t.ws, "sharepoint.recycle_bin", {
      pageSize: 200,
      scopePrefix: `${IT}|`,
    });
    const ids = inv.items
      .filter((i) => i.data.stage === "second" && !i.data.fromPreservationHold)
      .slice(0, 1)
      .map((i) => String(i.data.id));
    const { preview, jobId } = await createPreview(t.admin.actor, t.ws, {
      kind: "sp.recycle_purge",
      siteUrl: IT,
      itemIds: ids,
    });
    await approvePreview(t.admin.actor, t.ws, preview.id, preview.hash);
    await db().update(schema.workspaces).set({ mode: "live" }).where(eq(schema.workspaces.id, t.ws));
    const ps = psFaults();
    await runJobsInline([jobId]);
    const j = await jobOf(jobId);
    expect(j.state).toBe("failed");
    expect(j.error).toMatchObject({ reason: "retention_coverage_unverified", changed: false });
    expect(ps.calls("sp-recycle-purge")).toBe(0);
    const [approval] = await db()
      .select()
      .from(schema.approvals)
      .where(eq(schema.approvals.previewId, preview.id));
    expect(approval!.consumedAt).toBeNull();
    expect((await reservations(jobId)).every((r) => r.releasedAt)).toBe(true);
  });

  it("demo evidence with unverified hold visibility blocks cleanup and stops execution before any deletion", async () => {
    const t = await demo();
    const inv = await listInventory(t.admin.actor, t.ws, "sharepoint.recycle_bin", {
      pageSize: 200,
      scopePrefix: `${FINANCE}|`,
    });
    const ids = inv.items
      .filter((i) => i.data.stage === "second" && !i.data.fromPreservationHold)
      .slice(0, 1)
      .map((i) => String(i.data.id));
    const { preview, jobId } = await createPreview(t.admin.actor, t.ws, {
      kind: "sp.recycle_purge",
      siteUrl: FINANCE,
      itemIds: ids,
    });
    await approvePreview(t.admin.actor, t.ws, preview.id, preview.hash);
    const [ev] = await db()
      .select()
      .from(schema.retentionEvidence)
      .where(
        and(eq(schema.retentionEvidence.connectionId, t.cid), eq(schema.retentionEvidence.siteUrl, FINANCE)),
      );
    const coverage = { ...(ev!.evidence.coverage as Record<string, unknown>), holdVisibility: "unverified" };
    await db()
      .update(schema.retentionEvidence)
      .set({ evidence: { ...ev!.evidence, coverage } })
      .where(eq(schema.retentionEvidence.id, ev!.id));
    const ps = psFaults();
    await runJobsInline([jobId]);
    expect(ps.calls("sp-recycle-purge")).toBe(0);
    expect((await jobOf(jobId)).error).toMatchObject({ changed: false });
  });
});

describe("trim correlation needs more than time proximity", () => {
  it("a Microsoft job with another policy in the window is never adopted; the site stays held", async () => {
    const t = await demo();
    const { preview, jobId } = await createPreview(t.admin.actor, t.ws, {
      kind: "sp.version_trim",
      siteUrl: IT,
      policy: { mode: "delete_before_days", days: 365 },
    });
    await approvePreview(t.admin.actor, t.ws, preview.id, preview.hash);
    let submits = 0;
    setClientDecoratorsForTests({
      runner: (base) => ({
        kind: base.kind,
        async run(script, input, opts) {
          if (script === "sp-version-trim-submit") {
            submits++;
            // Someone else's job with a different policy lands in the window; ours is lost.
            await base.run(script, { ...input, policy: { mode: "automatic" } }, opts);
            return scripted("timeout");
          }
          return base.run(script, input, opts);
        },
      }),
    });
    await runJobsInline([jobId], { maxRounds: 12 });
    const j = await jobOf(jobId);
    expect(submits).toBe(1);
    expect(j.state).toBe("unknown_external_outcome");
    expect((await reservations(jobId))[0]).toMatchObject({ state: "held", releasedAt: null });
    const { reconcileJobId } = await requestHoldReconcile(t.admin.actor, t.ws, jobId);
    await runJobsInline([reconcileJobId]);
    expect((await jobOf(jobId)).scopeHoldResolvedAt).toBeNull();
  });
});
