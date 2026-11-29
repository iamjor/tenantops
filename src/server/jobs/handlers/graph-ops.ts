import { and, eq, inArray } from "drizzle-orm";
import { registerHandler, type JobContext, type JobOutcome } from "../framework";
import { tenantClients } from "../../microsoft/clients";
import { GraphError, GraphUncertainError, type GraphClient } from "../../microsoft/graph";
import { db, schema } from "../../db/client";
import { audit } from "../../audit/audit";
import { authorityLost, mutationGuard } from "./mutation-guard";
import { assessPrivilege } from "../../operations/privilege";

type Target = Record<string, unknown>;
/**
 * confirmed: change observed. skipped: already in target state, nothing sent.
 * blocked: eligibility could not be confirmed immediately before the change, nothing sent.
 * failed: Microsoft definitively rejected the change, or a pre-change read failed (nothing sent).
 * uncertain: the change may have been applied (lost response, 5xx, or accepted but not verified).
 */
type Outcome = "confirmed" | "failed" | "uncertain" | "skipped" | "blocked";

const GRAPH = "https://graph.microsoft.com/v1.0";
/** Read-only verification rounds for changes that were accepted but could not be verified. */
const MAX_VERIFY_ROUNDS = 3;

// Mutation record states: "attempted" (intent persisted before the request), "accepted" (Microsoft
// returned 2xx, not yet verified), then confirmed | skipped | blocked | failed | uncertain.

async function record(ctx: JobContext, key: string, state: string, detail: Record<string, unknown> = {}) {
  await ctx.fenced(async (tx) => {
    await tx
      .insert(schema.mutationRecords)
      .values({
        jobId: ctx.job.id,
        itemKey: key,
        state,
        attemptedAt: state === "attempted" ? new Date() : null,
        resolvedAt: ["attempted", "accepted", "pending"].includes(state) ? null : new Date(),
        detail,
      })
      .onConflictDoUpdate({
        target: [schema.mutationRecords.jobId, schema.mutationRecords.itemKey],
        set: {
          state,
          detail,
          resolvedAt: ["attempted", "accepted", "pending"].includes(state) ? null : new Date(),
        },
      });
  });
}

async function priorStates(
  jobId: string,
): Promise<Map<string, { state: string; detail: Record<string, unknown> }>> {
  const rows = await db()
    .select()
    .from(schema.mutationRecords)
    .where(eq(schema.mutationRecords.jobId, jobId));
  return new Map(rows.map((r) => [r.itemKey, { state: r.state, detail: r.detail }]));
}

type UserState = {
  accountEnabled?: boolean;
  onPremisesSyncEnabled?: boolean | null;
  assignedLicenses?: Array<{ skuId: string }>;
  licenseAssignmentStates?: Array<{ skuId: string; assignedByGroup: string | null }>;
  signInSessionsValidFromDateTime?: string;
};

async function readUser(g: GraphClient, id: string): Promise<UserState> {
  return g.get<UserState>(
    `/users/${encodeURIComponent(id)}?$select=id,accountEnabled,onPremisesSyncEnabled,assignedLicenses,licenseAssignmentStates,signInSessionsValidFromDateTime`,
  );
}

async function memberIds(g: GraphClient, groupId: string, rel: "members" | "owners"): Promise<Set<string>> {
  const ids = new Set<string>();
  for await (const p of g.pages<{ id: string }>(
    `/groups/${encodeURIComponent(groupId)}/${rel}?$select=id&$top=999`,
    { maxPages: 50 },
  ))
    for (const x of p.items) ids.add(x.id);
  return ids;
}

/**
 * Eligibility immediately before an identity or group change, from authoritative current sources:
 * the protected-target list in TenantOps and live Microsoft Graph reads (active directory role
 * assignments, group type and source). Any read failure blocks the change (unknown is not safe).
 */
async function eligibilityBlock(
  ctx: JobContext,
  kind: string,
  t: Target,
  read: GraphClient,
  policy: Record<string, unknown>,
): Promise<string | null> {
  if (!kind.startsWith("identity.") && !kind.startsWith("group.")) return null;
  const uid = String(t.userId ?? "");
  const connectionId = ctx.connection!.id;
  const protectedRows = await db()
    .select({ type: schema.protectedTargets.targetType, id: schema.protectedTargets.externalId })
    .from(schema.protectedTargets)
    .where(eq(schema.protectedTargets.connectionId, connectionId));
  const prot = new Set(protectedRows.map((r) => `${r.type}:${r.id}`));
  if (kind.startsWith("identity.") && prot.size === 0) return "protected_targets_required";
  if (prot.has(`user:${uid}`)) return "protected_target";
  if (ctx.workspace.mode === "live") return "privilege_coverage_unverified";
  const priv = await assessPrivilege(read, uid);
  if (priv.privileged) return "privileged_role_holder";
  if (priv.unknown) return "privilege_unassessable";
  if (kind.startsWith("group.")) {
    const groupId = String(policy.groupId ?? "");
    if (prot.has(`group:${groupId}`)) return "protected_group";
    try {
      const g = await read.get<{
        onPremisesSyncEnabled?: boolean | null;
        isAssignableToRole?: boolean | null;
        groupTypes?: string[];
      }>(
        `/groups/${encodeURIComponent(groupId)}?$select=id,onPremisesSyncEnabled,isAssignableToRole,groupTypes`,
      );
      if (g.onPremisesSyncEnabled) return "synced_group";
      if (g.isAssignableToRole) return "role_assignable_group";
      if ((g.groupTypes ?? []).includes("DynamicMembership")) return "dynamic_membership";
    } catch {
      return "group_unassessable";
    }
  }
  return null;
}

/**
 * Per-target execution: re-check eligibility, re-read current state, persist intent, mutate with
 * the write credential, persist acceptance, then confirm by reading. A failed verification read
 * after an accepted change is "uncertain" (kept for read-only reconciliation), never "failed".
 */
async function runTarget(
  ctx: JobContext,
  key: string,
  kind: string,
  t: Target,
  read: GraphClient,
  write: GraphClient,
  startedAt: Date,
  policy: Record<string, unknown>,
): Promise<{ outcome: Outcome; detail: Record<string, unknown> }> {
  const uid = String(t.userId ?? "");
  const blocked = await eligibilityBlock(ctx, kind, t, read, policy);
  if (blocked) return { outcome: "blocked", detail: { reason: blocked, changed: false } };
  let request: { method: "POST" | "PATCH" | "DELETE"; path: string; body?: unknown };
  let verify: () => Promise<{ ok: boolean; detail: Record<string, unknown> }>;
  try {
    switch (kind) {
      case "license.change": {
        const cur = await readUser(read, uid);
        const direct = new Set(
          (cur.licenseAssignmentStates ?? []).filter((l) => !l.assignedByGroup).map((l) => l.skuId),
        );
        const assigned = new Set((cur.assignedLicenses ?? []).map((l) => l.skuId));
        const remove = (t.removeSkuIds as string[]).filter((s) => direct.has(s));
        const add = (t.addSkuIds as string[]).filter((s) => !assigned.has(s));
        if (!remove.length && !add.length)
          return { outcome: "skipped", detail: { reason: "already_in_target_state" } };
        request = {
          method: "POST",
          path: `/users/${encodeURIComponent(uid)}/assignLicense`,
          body: { addLicenses: add.map((skuId) => ({ skuId, disabledPlans: [] })), removeLicenses: remove },
        };
        verify = async () => {
          const after = await readUser(read, uid);
          const afterDirect = new Set(
            (after.licenseAssignmentStates ?? []).filter((l) => !l.assignedByGroup).map((l) => l.skuId),
          );
          const ok =
            remove.every((s) => !afterDirect.has(s)) &&
            add.every((s) => (after.assignedLicenses ?? []).some((l) => l.skuId === s));
          return { ok, detail: { removed: remove, added: add, verified: ok } };
        };
        break;
      }
      case "identity.block":
      case "identity.unblock": {
        const want = kind === "identity.unblock";
        const cur = await readUser(read, uid);
        if (cur.onPremisesSyncEnabled)
          return { outcome: "blocked", detail: { reason: "synced_from_on_premises", changed: false } };
        if (cur.accountEnabled === want)
          return { outcome: "skipped", detail: { reason: "already_in_target_state" } };
        request = {
          method: "PATCH",
          path: `/users/${encodeURIComponent(uid)}`,
          body: { accountEnabled: want },
        };
        verify = async () => {
          const after = await readUser(read, uid);
          return { ok: after.accountEnabled === want, detail: { accountEnabled: after.accountEnabled } };
        };
        break;
      }
      case "identity.revoke_sessions": {
        request = { method: "POST", path: `/users/${encodeURIComponent(uid)}/revokeSignInSessions` };
        verify = async () => {
          const after = await readUser(read, uid);
          const ts = after.signInSessionsValidFromDateTime
            ? Date.parse(after.signInSessionsValidFromDateTime)
            : NaN;
          // Revocation propagates within minutes; existing access tokens stay valid until they expire.
          return {
            ok: true,
            detail: {
              signInSessionsValidFrom: after.signInSessionsValidFromDateTime ?? null,
              observed: Number.isFinite(ts) ? ts >= startedAt.getTime() - 60_000 : null,
              propagation: "minutes",
            },
          };
        };
        break;
      }
      case "group.member_add":
      case "group.member_remove":
      case "group.owner_add":
      case "group.owner_remove": {
        const groupId = String(policy.groupId);
        const rel = kind.startsWith("group.member") ? "members" : "owners";
        const adding = kind.endsWith("_add");
        const before = await memberIds(read, groupId, rel);
        if (adding === before.has(uid))
          return { outcome: "skipped", detail: { reason: "already_in_target_state" } };
        if (!adding && rel === "owners" && before.size <= 1)
          return { outcome: "blocked", detail: { reason: "final_owner", changed: false } };
        request = adding
          ? {
              method: "POST",
              path: `/groups/${encodeURIComponent(groupId)}/${rel}/$ref`,
              body: { "@odata.id": `${GRAPH}/directoryObjects/${uid}` },
            }
          : {
              method: "DELETE",
              path: `/groups/${encodeURIComponent(groupId)}/${rel}/${encodeURIComponent(uid)}/$ref`,
            };
        verify = async () => {
          const after = await memberIds(read, groupId, rel);
          return {
            ok: after.has(uid) === adding,
            detail: { relation: rel, verified: after.has(uid) === adding },
          };
        };
        break;
      }
      case "intune.sync": {
        const id = String(t.deviceId);
        request = {
          method: "POST",
          path: `/deviceManagement/managedDevices/${encodeURIComponent(id)}/syncDevice`,
        };
        verify = async () => ({
          ok: true,
          detail: { requested: true, note: "sync_requested_not_remediation" },
        });
        break;
      }
      default:
        return { outcome: "failed", detail: { reason: "unsupported_kind", changed: false } };
    }
  } catch (e) {
    // Pre-change reads failed: nothing was sent to Microsoft.
    if (e instanceof GraphError)
      return {
        outcome: "failed",
        detail: { phase: "pre_change_read", httpStatus: e.status, code: e.code, changed: false },
      };
    throw e;
  }
  await record(ctx, key, "attempted");
  try {
    await write.mutate(request.method, request.path, request.body);
  } catch (e) {
    if (e instanceof GraphUncertainError)
      return { outcome: "uncertain", detail: { phase: "mutation", reason: "outcome_unknown" } };
    if (e instanceof GraphError)
      return {
        outcome: "failed",
        detail: { phase: "mutation", httpStatus: e.status, code: e.code, changed: false },
      };
    throw e;
  }
  await record(ctx, key, "accepted", { phase: "accepted" });
  try {
    const v = await verify();
    return v.ok
      ? { outcome: "confirmed", detail: v.detail }
      : { outcome: "uncertain", detail: { ...v.detail, phase: "verification", mutationAccepted: true } };
  } catch (e) {
    if (e instanceof GraphError || e instanceof GraphUncertainError)
      return {
        outcome: "uncertain",
        detail: { phase: "verification", mutationAccepted: true, reason: "verification_read_failed" },
      };
    throw e;
  }
}

/** Read-only reconciliation of a target whose previous attempt has an unknown outcome. */
export async function reconcile(
  kind: string,
  t: Target,
  read: GraphClient,
  policy: Record<string, unknown>,
): Promise<Outcome | null> {
  const uid = String(t.userId ?? "");
  try {
    if (kind === "identity.block" || kind === "identity.unblock") {
      const cur = await readUser(read, uid);
      return cur.accountEnabled === (kind === "identity.unblock") ? "confirmed" : null;
    }
    if (kind === "license.change") {
      const cur = await readUser(read, uid);
      const direct = new Set(
        (cur.licenseAssignmentStates ?? []).filter((l) => !l.assignedByGroup).map((l) => l.skuId),
      );
      const done =
        (t.removeSkuIds as string[]).every((s) => !direct.has(s)) &&
        (t.addSkuIds as string[]).every((s) => (cur.assignedLicenses ?? []).some((l) => l.skuId === s));
      return done ? "confirmed" : null;
    }
    if (kind.startsWith("group.")) {
      const rel = kind.startsWith("group.member") ? "members" : "owners";
      const ids = await memberIds(read, String(policy.groupId), rel);
      return ids.has(uid) === kind.endsWith("_add") ? "confirmed" : null;
    }
  } catch {
    return null;
  }
  return null;
}

function finalState(counts: Record<Outcome, number>): JobOutcome["state"] {
  const bad = counts.failed + counts.uncertain + counts.blocked;
  if (bad === 0) return "succeeded";
  if (counts.confirmed + counts.skipped > 0) return "partially_succeeded";
  if (counts.uncertain > 0) return "unknown_external_outcome";
  return "failed";
}

const UNRESOLVED = new Set(["attempted", "accepted", "uncertain"]);

registerHandler({
  type: "graph.action",
  capability: "previews.create",
  mutating: true,
  async run(ctx: JobContext) {
    const g = await mutationGuard(ctx);
    if (g.mode === "fail") return g.outcome;
    const preview = g.preview;
    if (!ctx.connection || !preview)
      return {
        state: "unknown_external_outcome",
        error: { reason: g.mode === "halt" ? g.reason : "connection_missing" },
      };
    const read = await tenantClients(ctx.connection, ctx.workspace.mode, "read", {
      signal: ctx.signal,
      correlationId: ctx.job.correlationId,
    });
    const kind = preview.kind;
    const policy = { ...preview.policy, ...preview.scope };
    const key = (t: Target) => String(t.userId ?? t.deviceId);
    const prior = await priorStates(ctx.job.id);
    const counts: Record<Outcome, number> = { confirmed: 0, failed: 0, uncertain: 0, skipped: 0, blocked: 0 };

    // Read-only path: authority was lost after changes may have started, or verification rounds
    // for accepted-but-unverified changes. Never sends a mutation.
    const readOnly = g.mode === "halt" || ctx.checkpoint.phase === "reconcile";
    if (readOnly) {
      if (!read.graph)
        return { state: "unknown_external_outcome", error: { reason: "read_client_unavailable" } };
      let seq = 0;
      for (const t of preview.candidates) {
        seq++;
        const k = key(t);
        const p = prior.get(k);
        if (!p || p.state === "pending") {
          if (g.mode === "halt") counts.skipped++;
          continue;
        }
        if (UNRESOLVED.has(p.state)) {
          const r = await reconcile(kind, t, read.graph, policy);
          const outcome: Outcome = r ?? "uncertain";
          await record(ctx, k, outcome, { ...p.detail, reconciled: r !== null, readOnly: true });
          await ctx.step(seq, k, String(t.label ?? k), {
            state: outcome === "confirmed" ? "succeeded" : "unknown_external_outcome",
            detail: { reconciled: r !== null },
          });
          counts[outcome]++;
        } else counts[p.state as Outcome] = (counts[p.state as Outcome] ?? 0) + 1;
      }
      const rounds = Number(ctx.checkpoint.verifyRounds ?? 0) + 1;
      if (g.mode !== "halt" && counts.uncertain > 0 && rounds < MAX_VERIFY_ROUNDS) {
        await ctx.saveCheckpoint({ ...ctx.checkpoint, phase: "reconcile", verifyRounds: rounds });
        return {
          state: "verifying",
          runAfterMs: ctx.workspace.mode === "demo" ? 1_000 : 120_000,
          result: counts,
        };
      }
      if (g.mode === "halt")
        await ctx.event(
          "warn",
          "Authority is no longer valid; no further changes were made. Changes already made in Microsoft 365 remain.",
          { reason: g.reason },
        );
      return {
        state: g.mode === "halt" && counts.confirmed + counts.uncertain === 0 ? "failed" : finalState(counts),
        result: { ...counts, ...(g.mode === "halt" ? { haltedReason: g.reason } : {}) },
        error: g.mode === "halt" ? { reason: g.reason } : undefined,
      };
    }

    const write = await tenantClients(ctx.connection, ctx.workspace.mode, "write", {
      signal: ctx.signal,
      correlationId: ctx.job.correlationId,
    });
    if (!read.graph || !write.graph)
      return {
        state: "failed",
        error: {
          reason: "connection_not_configured",
          missing: [...read.missing, ...write.missing],
          changed: false,
        },
      };

    if (kind === "intune.sync" && ctx.checkpoint.phase === "verify") {
      // Eventual verification: a newer lastSyncDateTime shows the device checked in.
      const requestedAt = Date.parse(String(ctx.checkpoint.requestedAt));
      const polls = Number(ctx.checkpoint.polls ?? 0) + 1;
      const results: Record<string, unknown>[] = [];
      for (const t of preview.candidates) {
        try {
          const d = await read.graph.get<{ lastSyncDateTime?: string }>(
            `/deviceManagement/managedDevices/${encodeURIComponent(String(t.deviceId))}?$select=id,lastSyncDateTime`,
          );
          results.push({
            deviceId: t.deviceId,
            synced: d.lastSyncDateTime ? Date.parse(d.lastSyncDateTime) >= requestedAt - 60_000 : false,
            lastSyncDateTime: d.lastSyncDateTime ?? null,
          });
        } catch {
          results.push({ deviceId: t.deviceId, synced: null });
        }
      }
      const all = results.every((r) => r.synced === true);
      await ctx.step(9999, "verify", "Observe device check-in", {
        state: all ? "succeeded" : "submitted_external",
        detail: { results, polls },
      });
      if (all)
        return {
          state: "succeeded",
          result: { devices: results, note: "Device checked in. Compliance re-evaluation is separate." },
        };
      if (polls >= 6)
        return {
          state: "partially_succeeded",
          result: {
            devices: results,
            note: "Sync requested; check-in not observed in the verification window.",
          },
        };
      await ctx.saveCheckpoint({ ...ctx.checkpoint, polls });
      return { state: "verifying", runAfterMs: ctx.workspace.mode === "demo" ? 1_000 : 10 * 60_000 };
    }

    const startedAt = new Date();
    if (ctx.checkpoint.mutationStarted !== true)
      await ctx.saveCheckpoint({ ...ctx.checkpoint, mutationStarted: true });
    let seq = 0;
    for (const t of preview.candidates) {
      seq++;
      const k = key(t);
      const p = prior.get(k);
      if (p && ["confirmed", "failed", "skipped", "blocked"].includes(p.state)) {
        counts[p.state as Outcome]++;
        continue;
      }
      if (await ctx.cancelRequested()) {
        await ctx.event("warn", "Cancelled; remaining targets were not changed.");
        return { state: "cancelled", result: counts, scopeHold: counts.uncertain > 0 };
      }
      const lost = await authorityLost(ctx, g.approverId, preview);
      if (lost) {
        await ctx.event(
          "warn",
          "Authority is no longer valid; remaining targets were not changed. Changes already made in Microsoft 365 remain.",
          { reason: lost },
        );
        const changed = counts.confirmed + counts.uncertain > 0;
        return {
          state:
            counts.confirmed > 0
              ? "partially_succeeded"
              : counts.uncertain > 0
                ? "unknown_external_outcome"
                : "failed",
          result: { ...counts, haltedReason: lost },
          error: { reason: lost, changed: changed ? "partial_or_unknown" : false },
        };
      }
      await ctx.step(seq, k, String(t.label ?? k), { state: "running", incrementAttempt: true });
      let outcome: Outcome;
      let detail: Record<string, unknown>;
      if (p && (p.state === "accepted" || p.state === "uncertain" || p.state === "attempted")) {
        // The request may already have reached Microsoft (intent was persisted before it was sent).
        // Directory reads are eventually consistent, so an old value does not prove the request was
        // not applied. Reconcile read-only and never send the change again; an unconfirmed target
        // stays uncertain and keeps its resource held.
        const r = await reconcile(kind, t, read.graph, policy);
        outcome = r ?? "uncertain";
        detail = {
          ...p.detail,
          reconciled: r !== null,
          note: r ? "reconciled" : "not_replayed",
          priorState: p.state,
        };
      } else
        ({ outcome, detail } = await runTarget(ctx, k, kind, t, read.graph, write.graph, startedAt, policy));
      await record(ctx, k, outcome, detail);
      counts[outcome]++;
      await ctx.step(seq, k, String(t.label ?? k), {
        state:
          outcome === "confirmed"
            ? "succeeded"
            : outcome === "skipped"
              ? "skipped"
              : outcome === "blocked"
                ? "blocked"
                : outcome === "uncertain"
                  ? "unknown_external_outcome"
                  : "failed",
        detail,
      });
    }
    await audit({
      actorType: "system",
      actorUserId: g.approverId,
      workspaceId: ctx.workspace.id,
      action: `${kind}.executed`,
      targetType: "job",
      targetId: ctx.job.id,
      result: counts.failed || counts.uncertain || counts.blocked ? "failure" : "success",
      detail: counts,
    });
    if (counts.uncertain > 0) {
      // Accepted or possibly-applied changes get bounded read-only verification rounds.
      await ctx.saveCheckpoint({ ...ctx.checkpoint, phase: "reconcile", verifyRounds: 0 });
      return {
        state: "verifying",
        runAfterMs: ctx.workspace.mode === "demo" ? 1_000 : 120_000,
        result: counts,
      };
    }
    if (kind === "intune.sync" && counts.confirmed) {
      await ctx.saveCheckpoint({
        ...ctx.checkpoint,
        phase: "verify",
        requestedAt: startedAt.toISOString(),
        polls: 0,
      });
      return {
        state: "verifying",
        runAfterMs: ctx.workspace.mode === "demo" ? 1_000 : 10 * 60_000,
        result: counts,
      };
    }
    return { state: finalState(counts), result: counts };
  },
});

/** Exported for tests: mutation record states of a job. */
export async function mutationStates(jobId: string, keys?: string[]) {
  const rows = await db()
    .select()
    .from(schema.mutationRecords)
    .where(
      keys
        ? and(eq(schema.mutationRecords.jobId, jobId), inArray(schema.mutationRecords.itemKey, keys))
        : eq(schema.mutationRecords.jobId, jobId),
    );
  return rows;
}
