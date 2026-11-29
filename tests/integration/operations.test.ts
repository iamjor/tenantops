import { beforeAll, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import { addMember, makeUser, makeWorkspace } from "../helpers/fixtures";
import { loadDemoData, DEMO_SITE_URLS } from "../../src/server/demo/load";
import { approvePreview, createPreview, previewHash } from "../../src/server/operations/previews";
import { listInventory } from "../../src/server/inventory/store";
import { runJobsInline } from "../../src/server/jobs/inline";
import { claimSpecificJob, enqueueJob } from "../../src/server/jobs/queue";
import { executeJob } from "../../src/server/jobs/framework";
import { db, schema } from "../../src/server/db/client";
import { setAccountStatus } from "../../src/server/auth/service";
import { upsertMembership } from "../../src/server/workspace/service";
import { DomainError } from "../../src/server/errors";

const FINANCE = DEMO_SITE_URLS.find((u) => u.endsWith("/sites/Finance"))!;
const LEGAL = DEMO_SITE_URLS.find((u) => u.endsWith("/sites/Legal"))!;

async function jobOf(id: string) {
  const [j] = await db().select().from(schema.jobs).where(eq(schema.jobs.id, id));
  return j!;
}

async function recycleIds(
  actor: Parameters<typeof listInventory>[0],
  ws: string,
  site: string,
  stage: "first" | "second",
  n = 3,
) {
  const r = await listInventory(actor, ws, "sharepoint.recycle_bin", {
    pageSize: 200,
    scopePrefix: `${site}|`,
  });
  return r.items
    .filter((i) => i.data.stage === stage && !i.data.fromPreservationHold)
    .slice(0, n)
    .map((i) => String(i.data.id));
}

async function expectCode(p: Promise<unknown>, reason: string) {
  await expect(p).rejects.toSatisfy(
    (e: unknown) =>
      e instanceof DomainError && (e.details?.reason === reason || e.message === reason || e.code === reason),
  );
}

describe("controlled operations", () => {
  let ws: string;
  let admin: Awaited<ReturnType<typeof makeUser>>;

  beforeAll(async () => {
    const w = await makeWorkspace("demo");
    ws = w.ws.id;
    admin = await makeUser({ role: "admin" });
    await loadDemoData(ws, { inline: true });
  });

  it("scans, previews selected items, approves after reauthentication, executes only that scope and verifies", async () => {
    const ids = await recycleIds(admin.actor, ws, FINANCE, "second", 3);
    const { preview, jobId } = await createPreview(admin.actor, ws, {
      kind: "sp.recycle_purge",
      siteUrl: FINANCE,
      itemIds: ids,
    });
    expect(preview.permanent).toBe(true);
    expect(preview.exactManifest).toBe(true);
    expect((await jobOf(jobId)).state).toBe("awaiting_approval");
    await approvePreview(admin.actor, ws, preview.id, preview.hash);
    await runJobsInline([jobId]);
    const job = await jobOf(jobId);
    expect(job.state).toBe("succeeded");
    expect((job.result as { confirmed: number }).confirmed).toBe(3);
    // Only the approved items left the recycle bin.
    const after = await listInventory(admin.actor, ws, "sharepoint.recycle_bin", {
      pageSize: 200,
      scopePrefix: `${FINANCE}|`,
    });
    const present = new Set(after.items.map((i) => String(i.data.id)));
    for (const id of ids) expect(present.has(id)).toBe(false);
    expect(after.items.filter((i) => i.data.stage === "second").length).toBeGreaterThan(0);
    // Preview creation and approval are audited with the human actor.
    const events = await db()
      .select()
      .from(schema.auditEvents)
      .where(and(eq(schema.auditEvents.workspaceId, ws), eq(schema.auditEvents.targetId, preview.id)));
    expect(events.map((e) => e.action)).toEqual(
      expect.arrayContaining(["preview.create", "preview.approve"]),
    );
    expect(events.every((e) => e.actorUserId === admin.user.id)).toBe(true);
  });

  it("blocks purge where retention or hold evidence is present or eligibility is unknown", async () => {
    const legal = await recycleIds(admin.actor, ws, LEGAL, "second", 2);
    await expectCode(
      createPreview(admin.actor, ws, { kind: "sp.recycle_purge", siteUrl: LEGAL, itemIds: legal }),
      "no_eligible_candidates",
    );
  });

  it("rejects a changed hash, a replayed approval and a duplicate submission", async () => {
    const ids = await recycleIds(admin.actor, ws, FINANCE, "second", 1);
    const { preview, jobId } = await createPreview(admin.actor, ws, {
      kind: "sp.recycle_purge",
      siteUrl: FINANCE,
      itemIds: ids,
    });
    await expectCode(approvePreview(admin.actor, ws, preview.id, "0".repeat(64)), "preview_hash_mismatch");
    await approvePreview(admin.actor, ws, preview.id, preview.hash);
    await expectCode(approvePreview(admin.actor, ws, preview.id, preview.hash), "preview_not_ready");
    await runJobsInline([jobId]);
    expect((await jobOf(jobId)).state).toBe("succeeded");
    // Replaying the consumed approval on a new job cannot execute anything.
    const [approval] = await db()
      .select()
      .from(schema.approvals)
      .where(eq(schema.approvals.previewId, preview.id));
    const replay = await enqueueJob({
      workspaceId: ws,
      connectionId: preview.connectionId,
      type: "sp.recycle_purge",
      requestedBy: admin.user.id,
      input: {},
      previewId: preview.id,
    });
    await db().update(schema.jobs).set({ approvalId: approval!.id }).where(eq(schema.jobs.id, replay.id));
    await runJobsInline([replay.id]);
    const r = await jobOf(replay.id);
    expect(r.state).toBe("failed");
    expect((r.error as { reason: string }).reason).toBe("approval_already_used");
  });

  it("rejects tampered preview content at execution", async () => {
    const ids = await recycleIds(admin.actor, ws, FINANCE, "second", 1);
    const { preview, jobId } = await createPreview(admin.actor, ws, {
      kind: "sp.recycle_purge",
      siteUrl: FINANCE,
      itemIds: ids,
    });
    await approvePreview(admin.actor, ws, preview.id, preview.hash);
    // Simulate a scope change after approval (e.g. direct database tampering).
    await db()
      .update(schema.previews)
      .set({
        candidates: [...preview.candidates, { id: "ffffffff-0000-4000-8000-000000000999", stage: "second" }],
      })
      .where(eq(schema.previews.id, preview.id));
    await runJobsInline([jobId]);
    const j = await jobOf(jobId);
    expect(j.state).toBe("failed");
    expect((j.error as { reason: string }).reason).toBe("preview_hash_mismatch");
    const recs = await db()
      .select()
      .from(schema.mutationRecords)
      .where(eq(schema.mutationRecords.jobId, jobId));
    expect(recs).toHaveLength(0);
  });

  it("rejects expired approvals and requires recent strong reauthentication", async () => {
    const ids = await recycleIds(admin.actor, ws, FINANCE, "second", 1);
    const { preview, jobId } = await createPreview(admin.actor, ws, {
      kind: "sp.recycle_purge",
      siteUrl: FINANCE,
      itemIds: ids,
    });
    const stale = {
      ...admin.actor,
      session: { ...admin.actor.session, strongReauthAt: new Date(Date.now() - 3_600_000) },
    };
    await expectCode(approvePreview(stale, ws, preview.id, preview.hash), "reauth_required");
    await approvePreview(admin.actor, ws, preview.id, preview.hash);
    await db()
      .update(schema.approvals)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.approvals.previewId, preview.id));
    await runJobsInline([jobId]);
    expect(((await jobOf(jobId)).error as { reason: string }).reason).toBe("approval_expired");
  });

  it("a removed approval capability or disabled approver stops an already queued job", async () => {
    const operator = await makeUser({ role: "standard" });
    await addMember(ws, operator.user.id, ["tenant.read", "previews.create", "cleanup.approve", "scans.run"]);
    const ids = await recycleIds(admin.actor, ws, FINANCE, "second", 1);
    const { preview, jobId } = await createPreview(operator.actor, ws, {
      kind: "sp.recycle_purge",
      siteUrl: FINANCE,
      itemIds: ids,
    });
    await approvePreview(operator.actor, ws, preview.id, preview.hash);
    await upsertMembership(admin.actor, ws, operator.user.id, ["tenant.read", "previews.create"]);
    await runJobsInline([jobId]);
    const j = await jobOf(jobId);
    expect(j.state).toBe("failed");
    expect(String((j.error as { reason: string }).reason)).toMatch(/approval_revoked|capability_removed/);

    const op2 = await makeUser({ role: "standard" });
    await addMember(ws, op2.user.id, ["tenant.read", "previews.create", "cleanup.approve"]);
    const ids2 = await recycleIds(admin.actor, ws, FINANCE, "second", 1);
    const p2 = await createPreview(op2.actor, ws, {
      kind: "sp.recycle_purge",
      siteUrl: FINANCE,
      itemIds: ids2,
    });
    await approvePreview(op2.actor, ws, p2.preview.id, p2.preview.hash);
    await setAccountStatus(admin.user, op2.user.id, "disabled");
    await runJobsInline([p2.jobId]);
    expect((await jobOf(p2.jobId)).state).toBe("failed");
  });

  it("prevents overlapping cleanup on the same site", async () => {
    const ids = await recycleIds(admin.actor, ws, FINANCE, "second", 2);
    const a = await createPreview(admin.actor, ws, {
      kind: "sp.recycle_purge",
      siteUrl: FINANCE,
      itemIds: [ids[0]!],
    });
    const b = await createPreview(admin.actor, ws, {
      kind: "sp.recycle_purge",
      siteUrl: FINANCE,
      itemIds: [ids[1]!],
    });
    await approvePreview(admin.actor, ws, a.preview.id, a.preview.hash);
    await expectCode(approvePreview(admin.actor, ws, b.preview.id, b.preview.hash), "scope_busy");
    await runJobsInline([a.jobId]);
  });

  it("version trim: a worker crash after submission does not submit a second job; completion is verified", async () => {
    const site = DEMO_SITE_URLS.find((u) => u.endsWith("/sites/IT"))!;
    const { preview, jobId } = await createPreview(admin.actor, ws, {
      kind: "sp.version_trim",
      siteUrl: site,
      policy: { mode: "delete_before_days", days: 365 },
    });
    expect(preview.exactManifest).toBe(false);
    expect(preview.permanent).toBe(true);
    await approvePreview(admin.actor, ws, preview.id, preview.hash);
    // First run submits. Simulate a crash before the result was recorded by rewinding the checkpoint.
    const owner = "crash-test";
    let job = (await claimSpecificJob(jobId, owner, 60))!;
    await executeJob(job, owner, 60);
    expect((await jobOf(jobId)).state).toBe("submitted_external");
    const cp = (await jobOf(jobId)).checkpoint as Record<string, unknown>;
    await db()
      .update(schema.jobs)
      .set({
        checkpoint: { phase: "reconcile", submittedAfter: cp.submittedAfter },
        state: "running",
        leaseOwner: "dead",
        leaseExpiresAt: new Date(Date.now() - 1000),
      })
      .where(eq(schema.jobs.id, jobId));
    job = (await claimSpecificJob(jobId, owner, 60))!;
    await executeJob(job, owner, 60);
    const events = await db().select().from(schema.jobEvents).where(eq(schema.jobEvents.jobId, jobId));
    expect(events.some((e) => e.message.includes("no duplicate was submitted"))).toBe(true);
    expect(events.some((e) => e.message.includes("submitted by this execution"))).toBe(true);
    await runJobsInline([jobId], { maxRounds: 10 });
    const done = await jobOf(jobId);
    expect(done.state).toBe("succeeded");
    const result = done.result as { reportedByMicrosoft: { versionsDeleted: number }; note: string };
    expect(result.reportedByMicrosoft.versionsDeleted).toBeGreaterThan(0);
    expect(result.note).toMatch(/storage metrics/i);
  });

  it("version trim is blocked where retention eligibility is unknown or a policy applies", async () => {
    const archive = DEMO_SITE_URLS.find((u) => u.endsWith("/sites/Archive2019"))!;
    await expectCode(
      createPreview(admin.actor, ws, {
        kind: "sp.version_trim",
        siteUrl: archive,
        policy: { mode: "delete_before_days", days: 365 },
      }),
      "retention_eligibility_unknown",
    );
    await expectCode(
      createPreview(admin.actor, ws, {
        kind: "sp.version_trim",
        siteUrl: LEGAL,
        policy: { mode: "automatic" },
      }),
      "retention_or_hold_present",
    );
  });

  it("version trim cancellation stops further processing without claiming restoration", async () => {
    const site = DEMO_SITE_URLS.find((u) => /\.sharepoint\.com$/.test(u))!;
    const { preview, jobId } = await createPreview(admin.actor, ws, {
      kind: "sp.version_trim",
      siteUrl: site,
      policy: { mode: "automatic" },
    });
    await approvePreview(admin.actor, ws, preview.id, preview.hash);
    const job = (await claimSpecificJob(jobId, "o", 60))!;
    await executeJob(job, "o", 60);
    await db()
      .update(schema.jobs)
      .set({ cancelRequestedAt: new Date(), state: "cancel_requested" })
      .where(eq(schema.jobs.id, jobId));
    await runJobsInline([jobId]);
    const j = await jobOf(jobId);
    expect(j.state).toBe("cancelled");
    expect((j.result as { restoration: string }).restoration).toBe("not_possible");
  });

  it("license removal shows group-inherited sources and never removes them directly", async () => {
    const users = await listInventory(admin.actor, ws, "m365.users", { pageSize: 200 });
    const inherited = users.items.find((u) =>
      ((u.data.licenses as Array<{ source: string }>) ?? []).some((l) => l.source === "group"),
    )!;
    const sku = (inherited.data.licenses as Array<{ skuId: string }>)[0]!.skuId;
    await expectCode(
      createPreview(admin.actor, ws, {
        kind: "license.change",
        changes: [{ userId: inherited.externalId, removeSkuIds: [sku], addSkuIds: [] }],
      }),
      "no_eligible_candidates",
    );
    const direct = users.items.find(
      (u) =>
        u.data.userType === "Member" &&
        ((u.data.licenses as Array<{ source: string }>) ?? []).some((l) => l.source === "direct") &&
        u.data.inactivityState === "inactive",
    )!;
    const dsku = (direct.data.licenses as Array<{ skuId: string }>)[0]!.skuId;
    const { preview, jobId } = await createPreview(admin.actor, ws, {
      kind: "license.change",
      changes: [{ userId: direct.externalId, removeSkuIds: [dsku], addSkuIds: [] }],
    });
    await approvePreview(admin.actor, ws, preview.id, preview.hash);
    await runJobsInline([jobId]);
    expect((await jobOf(jobId)).state).toBe("succeeded");
  });

  it("identity writes require a protected-target list and skip privileged accounts", async () => {
    const users = await listInventory(admin.actor, ws, "m365.users", { pageSize: 200 });
    const member = users.items.find(
      (u) =>
        u.data.userType === "Member" &&
        u.data.accountEnabled === true &&
        !u.data.onPremisesSyncEnabled &&
        String(u.data.displayName).startsWith("Gabe"),
    )!;
    await expectCode(
      createPreview(admin.actor, ws, { kind: "identity.block", userIds: [member.externalId] }),
      "protected_targets_required",
    );
    const breakGlass = users.items.find((u) => String(u.data.displayName) === "Break Glass 01")!;
    const [conn] = await db()
      .select()
      .from(schema.tenantConnections)
      .where(eq(schema.tenantConnections.workspaceId, ws));
    await db().insert(schema.protectedTargets).values({
      workspaceId: ws,
      connectionId: conn!.id,
      targetType: "user",
      externalId: breakGlass.externalId,
      label: "Break Glass 01",
      reason: "emergency access",
      createdBy: admin.user.id,
    });
    const globalAdmin = users.items.find((u) => String(u.data.displayName).startsWith("Alex"))!;
    const { preview, jobId } = await createPreview(admin.actor, ws, {
      kind: "identity.block",
      userIds: [member.externalId, breakGlass.externalId, globalAdmin.externalId],
    });
    expect(preview.candidates.map((c) => c.userId)).toEqual([member.externalId]);
    expect(preview.exclusions.map((e) => e.reason).sort()).toEqual([
      "privileged_role_holder",
      "protected_target",
    ]);
    await approvePreview(admin.actor, ws, preview.id, preview.hash);
    await runJobsInline([jobId]);
    expect((await jobOf(jobId)).state).toBe("succeeded");
  });

  it("blocks group changes on dynamic, synced and role-assignable groups and protects the final owner", async () => {
    const groups = await listInventory(admin.actor, ws, "groups.groups", { pageSize: 200 });
    const byName = (n: string) => groups.items.find((g) => g.data.displayName === n)!.externalId;
    const users = await listInventory(admin.actor, ws, "m365.users", { pageSize: 200 });
    const someone = users.items.find((u) => String(u.data.displayName).startsWith("Milo"))!.externalId;
    await expectCode(
      createPreview(admin.actor, ws, {
        kind: "group.member_add",
        groupId: byName("Intune - Windows Devices"),
        userIds: [someone],
      }),
      "dynamic_membership",
    );
    await expectCode(
      createPreview(admin.actor, ws, {
        kind: "group.member_add",
        groupId: byName("Legacy File Share Users"),
        userIds: [someone],
      }),
      "synced_group",
    );
    await expectCode(
      createPreview(admin.actor, ws, {
        kind: "group.member_add",
        groupId: byName("Helpdesk Operators"),
        userIds: [someone],
      }),
      "role_assignable_group",
    );
    const atlas = byName("Project Atlas");
    const owners = (
      groups.items.find((g) => g.externalId === atlas)!.data.owners as Array<{ id: string }>
    ).map((o) => o.id);
    expect(owners).toHaveLength(2);
    await expectCode(
      createPreview(admin.actor, ws, { kind: "group.owner_remove", groupId: atlas, userIds: owners }),
      "final_owner",
    );
    const { preview, jobId } = await createPreview(admin.actor, ws, {
      kind: "group.member_add",
      groupId: byName("VPN Users"),
      userIds: [someone],
    });
    await approvePreview(admin.actor, ws, preview.id, preview.hash);
    await runJobsInline([jobId]);
    expect((await jobOf(jobId)).state).toBe("succeeded");
  });

  it("intune sync is verified by a later check-in, not by the request", async () => {
    const devices = await listInventory(admin.actor, ws, "intune.managed_devices", { pageSize: 50 });
    const { preview, jobId } = await createPreview(admin.actor, ws, {
      kind: "intune.sync",
      deviceIds: [devices.items[1]!.externalId],
    });
    await approvePreview(admin.actor, ws, preview.id, preview.hash);
    await runJobsInline([jobId], { maxRounds: 5 });
    const j = await jobOf(jobId);
    expect(j.state).toBe("succeeded");
    expect(String((j.result as { note: string }).note)).toMatch(/Compliance re-evaluation is separate/);
  });

  it("assistant and MCP principals cannot approve", async () => {
    const ids = await recycleIds(admin.actor, ws, FINANCE, "second", 1);
    const { preview } = await createPreview(admin.actor, ws, {
      kind: "sp.recycle_purge",
      siteUrl: FINANCE,
      itemIds: ids,
    });
    await expectCode(
      approvePreview(
        { kind: "assistant", user: admin.user, session: admin.session, chatId: "x" },
        ws,
        preview.id,
        preview.hash,
      ),
      "human_session_required",
    );
    await expectCode(
      approvePreview(
        { kind: "mcp", user: admin.user, clientId: "c", tools: ["prepare_cleanup_preview"] },
        ws,
        preview.id,
        preview.hash,
      ),
      "human_session_required",
    );
    expect(previewHash(preview)).toBe(preview.hash);
    const [row] = await db()
      .select()
      .from(schema.approvals)
      .where(and(eq(schema.approvals.previewId, preview.id)));
    expect(row).toBeUndefined();
  });
});
