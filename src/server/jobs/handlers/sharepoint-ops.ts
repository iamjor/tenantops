import { and, eq, inArray } from "drizzle-orm";
import { registerHandler, type JobContext, type JobOutcome } from "../framework";
import { type PreviewRow } from "../../operations/previews";
import { recheckRetention } from "../../operations/retention-gate";
import { canonical } from "../../operations/canonical";
import { tenantClients, type TenantClients } from "../../microsoft/clients";
import { db, schema } from "../../db/client";
import { audit } from "../../audit/audit";
import { COLLECTORS } from "../../microsoft/collectors/registry";
import { beginSnapshot, finishSnapshot, upsertItems, itemsByIds } from "../../inventory/store";
import { effectiveSettings } from "../../workspace/service";
import { authorityLost, mutationGuard } from "./mutation-guard";
import type { ScriptOutcome } from "../../powershell/runner";

let BATCH = 100;

/** Test-only: smaller purge batches so multi-batch resume paths can be exercised. */
export function setPurgeBatchSizeForTests(n: number | null) {
  if (process.env.NODE_ENV !== "test") throw new Error("test hook outside tests");
  BATCH = n ?? 100;
}

async function writeClients(ctx: JobContext): Promise<TenantClients | null> {
  if (!ctx.connection) return null;
  if (ctx.workspace.mode === "live" && !ctx.connection.writesEnabled) return null;
  const c = await tenantClients(ctx.connection, ctx.workspace.mode, "write", {
    signal: ctx.signal,
    correlationId: ctx.job.correlationId,
  });
  return c.ps ? c : null;
}

/**
 * Client for read-only status scripts. Uses the write app (it owns the site grant the status
 * cmdlets need) and falls back to the read app. Only status scripts are run through it.
 */
export async function statusClients(ctx: JobContext): Promise<TenantClients | null> {
  if (!ctx.connection) return null;
  for (const purpose of ["write", "read"] as const) {
    const c = await tenantClients(ctx.connection, ctx.workspace.mode, purpose, {
      signal: ctx.signal,
      correlationId: ctx.job.correlationId,
    });
    if (c.ps) return c;
  }
  return null;
}

export async function refreshScoped(ctx: JobContext, source: string, siteUrls: string[]) {
  const collector = COLLECTORS[source];
  if (!collector || !ctx.connection) return null;
  const read = await tenantClients(ctx.connection, ctx.workspace.mode, "read", { signal: ctx.signal });
  const snapshotId = await beginSnapshot(ctx.workspace.id, ctx.connection.id, source, ctx.job.id);
  let count = 0;
  const coverage: Record<string, unknown> = {};
  try {
    const r = await collector({
      source,
      connection: ctx.connection,
      settings: effectiveSettings(ctx.workspace.settings),
      graph: read.graph,
      ps: read.ps,
      psConnection: read.psConnection,
      psAdminStorage: read.psAdminStorageConnection ?? null,
      signal: ctx.signal,
      correlationId: ctx.job.correlationId,
      siteUrls,
      checkpoint: undefined,
      saveCheckpoint: async () => {},
      emit: async (items) => {
        count += items.length;
        await upsertItems(snapshotId, ctx.workspace.id, ctx.connection!.id, source, items);
      },
      coverage,
      log: (level, message) => ctx.event(level, message),
      now: new Date(),
    });
    await finishSnapshot(snapshotId, {
      status: r.status,
      itemCount: count,
      coverage,
      scopePrefixes: r.scopePrefixes,
    });
    return r.status;
  } catch (e) {
    await finishSnapshot(snapshotId, {
      status: "failed",
      itemCount: count,
      error: { errorType: e instanceof Error ? e.name : "unknown" },
    });
    return "failed";
  }
}

async function retentionBlock(ctx: JobContext, preview: PreviewRow) {
  return recheckRetention(
    preview.connectionId,
    String(preview.scope.siteUrl),
    preview.scope.retentionEvidence,
    { ...effectiveSettings(ctx.workspace.settings), mode: ctx.workspace.mode },
  );
}

// ------------------------------------------------------------------------------------------
// Recycle bin purge
// ------------------------------------------------------------------------------------------

async function purgeSummary(jobId: string, only?: string[]) {
  const rows = await db()
    .select()
    .from(schema.mutationRecords)
    .where(
      only
        ? and(eq(schema.mutationRecords.jobId, jobId), inArray(schema.mutationRecords.itemKey, only))
        : eq(schema.mutationRecords.jobId, jobId),
    );
  const c = (s: string) => rows.filter((r) => r.state === s).length;
  return {
    total: rows.length,
    confirmed: c("confirmed"),
    notFound: c("not_found"),
    skipped: c("skipped"),
    failed: c("failed"),
    uncertain: c("uncertain") + c("attempted"),
    pending: c("pending"),
  };
}

/** Stops a purge without further deletions and reports exactly what is known. */
async function stopPurge(ctx: JobContext, reason: string, message: string): Promise<JobOutcome> {
  const s = await purgeSummary(ctx.job.id);
  await ctx.event("warn", message, { reason });
  const changedOrUnknown = s.confirmed + s.uncertain;
  return {
    state: s.confirmed > 0 ? "partially_succeeded" : s.uncertain > 0 ? "unknown_external_outcome" : "failed",
    result: {
      ...s,
      stoppedReason: reason,
      note:
        changedOrUnknown > 0
          ? "Items already purged are permanently deleted. No further items were processed."
          : "No item was changed.",
    },
    error: { reason, changed: changedOrUnknown > 0 ? "partial_or_unknown" : false },
    scopeHold: s.uncertain > 0,
  };
}

/**
 * Recycle bin purge of explicit approved item identities, in bounded batches with per-item
 * mutation records. Purge is permanent from either stage. Before every batch the approval,
 * authority and retention evidence are re-checked; a failing check stops further deletions while
 * preserving the record of what already happened. Resuming re-reads each attempted item.
 */
registerHandler({
  type: "sp.recycle_purge",
  capability: "previews.create",
  mutating: true,
  async run(ctx) {
    const phase = (ctx.checkpoint.phase as string) ?? "execute";
    const g = await mutationGuard(ctx);
    if (g.mode === "fail") return g.outcome;
    if (g.mode === "halt" && phase !== "verify")
      return stopPurge(ctx, g.reason, "Purge stopped: authority or approval is no longer valid.");
    if (!g.preview)
      return stopPurge(ctx, "preview_missing", "Purge stopped: the approved preview is missing.");
    const preview = g.preview;
    const siteUrl = String(preview.scope.siteUrl);
    const items = preview.candidates as Array<{ id: string; stage: string; size: number }>;

    if (phase === "execute") {
      const clients = await writeClients(ctx);
      if (!clients) {
        const started = ctx.checkpoint.mutationStarted === true;
        if (started)
          return stopPurge(ctx, "connection_not_configured", "Purge stopped: write connection unavailable.");
        return { state: "failed", error: { reason: "connection_not_configured", changed: false } };
      }
      // Ensure every candidate has a mutation record (idempotent on resume).
      await ctx.fenced(async (tx) => {
        await tx
          .insert(schema.mutationRecords)
          .values(
            items.map((it) => ({
              jobId: ctx.job.id,
              itemKey: it.id,
              state: "pending",
              detail: { stage: it.stage },
            })),
          )
          .onConflictDoNothing();
      });
      for (let b = 0; b * BATCH < items.length; b++) {
        if (await ctx.cancelRequested()) {
          await ctx.event("warn", "Cancelled between batches. Items already purged are permanently deleted.");
          const s = await purgeSummary(ctx.job.id);
          return { state: "cancelled", result: s, scopeHold: s.uncertain > 0 };
        }
        const batch = items.slice(b * BATCH, (b + 1) * BATCH);
        const records = await db()
          .select()
          .from(schema.mutationRecords)
          .where(
            and(
              eq(schema.mutationRecords.jobId, ctx.job.id),
              inArray(
                schema.mutationRecords.itemKey,
                batch.map((x) => x.id),
              ),
            ),
          );
        const todo = batch.filter((it) => {
          const r = records.find((x) => x.itemKey === it.id);
          return r && (r.state === "pending" || r.state === "attempted" || r.state === "uncertain");
        });
        if (!todo.length) continue;
        if (g.mode === "execute") {
          const lost = await authorityLost(ctx, g.approverId, preview);
          if (lost)
            return stopPurge(ctx, lost, "Purge stopped before this batch: authority is no longer valid.");
        }
        // Retention evidence must still be fresh, complete and unchanged before every batch.
        const blocked = await retentionBlock(ctx, preview);
        if (blocked)
          return stopPurge(
            ctx,
            blocked.reason,
            "Purge stopped before this batch: retention eligibility is no longer confirmed.",
          );
        const key = `batch-${b + 1}`;
        await ctx.step(b + 1, key, `${siteUrl} batch ${b + 1}`, { state: "running", incrementAttempt: true });
        const attemptedBefore = new Set(records.filter((r) => r.state !== "pending").map((r) => r.itemKey));
        // Persist intent before the remote call, fenced on the lease.
        if (ctx.checkpoint.mutationStarted !== true)
          await ctx.saveCheckpoint({ ...ctx.checkpoint, phase: "execute", mutationStarted: true });
        await ctx.fenced(async (tx) => {
          await tx
            .update(schema.mutationRecords)
            .set({ state: "attempted", attemptedAt: new Date() })
            .where(
              and(
                eq(schema.mutationRecords.jobId, ctx.job.id),
                inArray(
                  schema.mutationRecords.itemKey,
                  todo.map((x) => x.id),
                ),
              ),
            );
        });
        const out = await clients.ps!.run(
          "sp-recycle-purge",
          {
            connection: clients.psConnection,
            siteUrl,
            items: todo.map((x) => ({ id: x.id, stage: x.stage })),
            execute: true,
            approvalId: ctx.job.approvalId,
            previewHash: preview.hash,
          },
          { signal: ctx.signal, correlationId: ctx.job.correlationId },
        );
        const results = ((out.result?.data as { items?: Array<{ id: string; state: string }> })?.items ??
          []) as Array<{ id: string; state: string }>;
        if (!results.length) {
          // Validation and connection failures happen before any item is touched in the script:
          // nothing in this batch changed. Anything else leaves the batch unknown.
          const definite = out.outcome === "validation" || out.outcome === "auth";
          if (definite)
            await ctx.fenced(async (tx) => {
              await tx
                .update(schema.mutationRecords)
                .set({ state: "pending" })
                .where(
                  and(
                    eq(schema.mutationRecords.jobId, ctx.job.id),
                    eq(schema.mutationRecords.state, "attempted"),
                    inArray(
                      schema.mutationRecords.itemKey,
                      todo.filter((x) => !attemptedBefore.has(x.id)).map((x) => x.id),
                    ),
                  ),
                );
            });
          await ctx.step(b + 1, key, `${siteUrl} batch ${b + 1}`, {
            state: definite ? "failed" : "unknown_external_outcome",
            detail: { outcome: out.outcome },
          });
          await ctx.saveCheckpoint({ ...ctx.checkpoint, phase: "execute", lastBatch: b });
          if (definite)
            return stopPurge(
              ctx,
              `script_${out.outcome}`,
              "Purge stopped: the batch was rejected before any item was processed.",
            );
          return stopPurge(
            ctx,
            `script_${out.outcome}`,
            "Purge stopped: the outcome of the last batch is unknown.",
          );
        }
        await ctx.fenced(async (tx) => {
          for (const r of results) {
            const state =
              r.state === "deleted" || r.state === "moved_to_second_stage"
                ? "confirmed"
                : r.state === "not_found"
                  ? attemptedBefore.has(r.id)
                    ? "confirmed" // gone after an earlier attempt: reconciled as purged
                    : "not_found"
                  : r.state.startsWith("skipped")
                    ? "skipped"
                    : r.state === "uncertain" || r.state === "unverified"
                      ? "uncertain"
                      : "failed";
            await tx
              .update(schema.mutationRecords)
              .set({ state, resolvedAt: new Date(), detail: { result: r.state } })
              .where(
                and(eq(schema.mutationRecords.jobId, ctx.job.id), eq(schema.mutationRecords.itemKey, r.id)),
              );
          }
        });
        const s = await purgeSummary(
          ctx.job.id,
          todo.map((t) => t.id),
        );
        await ctx.step(b + 1, key, `${siteUrl} batch ${b + 1}`, {
          state:
            s.failed || s.uncertain ? (s.confirmed ? "failed" : "unknown_external_outcome") : "succeeded",
          detail: s,
        });
        await ctx.saveCheckpoint({
          ...ctx.checkpoint,
          phase: "execute",
          lastBatch: b,
          mutationStarted: true,
        });
      }
      await ctx.saveCheckpoint({ ...ctx.checkpoint, phase: "verify", mutationStarted: true });
      await audit({
        actorType: "system",
        actorUserId: g.mode === "execute" ? g.approverId : null,
        workspaceId: ctx.workspace.id,
        action: "sharepoint.recycle_purge.executed",
        targetType: "job",
        targetId: ctx.job.id,
        result: "success",
        detail: { siteUrl, items: items.length },
      });
      return { state: "verifying", runAfterMs: 1_000 };
    }
    // Verify with a fresh read of the recycle bin for this site (read-only).
    await ctx.step(9999, "verify", "Verify by re-reading the recycle bin", { state: "running" });
    const status = await refreshScoped(ctx, "sharepoint.recycle_bin", [siteUrl]);
    const still = (
      await itemsByIds(
        ctx.connection!.id,
        "sharepoint.recycle_bin",
        items.map((i) => `${siteUrl}|${i.id}`),
      )
    ).filter((r) => !r.missingSince);
    const summary = await purgeSummary(ctx.job.id);
    const confirmedBytes = items
      .filter((i) => !still.some((s) => s.data.id === i.id))
      .reduce((a, i) => a + Number(i.size ?? 0), 0);
    await ctx.step(9999, "verify", "Verify by re-reading the recycle bin", {
      state: status === "complete" ? "succeeded" : "failed",
      detail: { readStatus: status, stillPresent: still.length },
    });
    const result = {
      ...summary,
      verification: status,
      stillPresent: still.length,
      removedBytesFromRecycleBin: confirmedBytes,
      permanent: true,
      storageNote: "SharePoint storage metrics can take time to reflect removed items.",
    };
    if (status !== "complete")
      return { state: "partially_succeeded", result: { ...result, note: "verification_read_failed" } };
    if (summary.failed || summary.uncertain)
      return { state: summary.confirmed ? "partially_succeeded" : "unknown_external_outcome", result };
    return { state: "succeeded", result };
  },
});

// ------------------------------------------------------------------------------------------
// Native version trim
// ------------------------------------------------------------------------------------------

export type TrimStatus = Record<string, unknown> & { status?: string; requestTimeUtc?: string | null };

export function trimStatusOf(out: ScriptOutcome): TrimStatus | null {
  if (out.outcome !== "ok") return null;
  const st = (out.result?.data as { status?: TrimStatus } | undefined)?.status;
  return st && typeof st.status === "string" ? st : null;
}

/** Persisted submission intent: what this job asked for and what it already knows to exclude. */
type TrimIntent = {
  submittedAfter: string;
  policy: Record<string, unknown>;
  excludedRequestTimes: string[];
  excludedWorkItemIds: string[];
  acceptedWorkItemId?: string | null;
  acceptedRequestTime?: string | null;
};

/**
 * Correlates a status read with this job's intent. Time proximity alone never matches:
 * - with acceptance evidence, the job id (or the exact accepted request time) must be equal;
 * - after a lost response, the request time must be after the boundary, not belong to a job an
 *   earlier TenantOps job observed, and the reported policy must equal the approved policy.
 * PnP does not document the status properties, so live statuses carry no policy evidence and a
 * lost response cannot be matched: the result is "insufficient" and the job ends unknown.
 */
export function correlateTrim(
  st: TrimStatus | null,
  intent: TrimIntent,
): "match" | "mismatch" | "insufficient" | "absent" {
  if (!st) return "insufficient";
  if (st.status === "none") return "absent";
  const wid = typeof st.workItemId === "string" ? st.workItemId : "";
  const rt = typeof st.requestTimeUtc === "string" ? st.requestTimeUtc : "";
  if (wid && intent.excludedWorkItemIds.includes(wid)) return "mismatch";
  if (rt && intent.excludedRequestTimes.includes(rt)) return "mismatch";
  if (intent.acceptedWorkItemId)
    return wid ? (wid === intent.acceptedWorkItemId ? "match" : "mismatch") : "insufficient";
  if (intent.acceptedRequestTime)
    return rt ? (rt === intent.acceptedRequestTime ? "match" : "mismatch") : "insufficient";
  if (!rt || !Number.isFinite(Date.parse(rt))) return "insufficient";
  if (Date.parse(rt) < Date.parse(intent.submittedAfter)) return "mismatch";
  const ev = st.policyEvidence;
  if (!ev || typeof ev !== "object") return "insufficient";
  return canonical(ev) === canonical(intent.policy) ? "match" : "mismatch";
}

export function intentOf(cp: Record<string, unknown>, policy: Record<string, unknown>): TrimIntent {
  const i = (cp.intent ?? {}) as Partial<TrimIntent>;
  return {
    submittedAfter: String(i.submittedAfter ?? cp.submittedAfter ?? ""),
    policy: (i.policy as Record<string, unknown>) ?? policy,
    excludedRequestTimes: Array.isArray(i.excludedRequestTimes) ? i.excludedRequestTimes : [],
    excludedWorkItemIds: Array.isArray(i.excludedWorkItemIds) ? i.excludedWorkItemIds : [],
    acceptedWorkItemId: (cp.acceptedWorkItemId as string | null | undefined) ?? null,
    acceptedRequestTime: (cp.acceptedRequestTime as string | null | undefined) ?? null,
  };
}

/**
 * Result of a stop request. A stop that Microsoft accepted is not proof that processing ended:
 * the site stays held unless a correlated status read reports a recognized terminal state.
 */
function stopOutcome(stop: ScriptOutcome | null, after: TrimStatus | null, intent: TrimIntent): JobOutcome {
  const confirmed =
    stop?.outcome === "ok" &&
    correlateTrim(after, intent) === "match" &&
    (after?.status === "completed" || after?.status === "failed");
  return {
    state: stop?.outcome === "ok" ? "cancelled" : "unknown_external_outcome",
    result: {
      stopOutcome: stop?.outcome ?? null,
      lastStatus: after,
      restoration: "not_possible",
      remoteStopped: confirmed ? "confirmed" : "unconfirmed",
    },
    scopeHold: !confirmed,
  };
}

const RECONCILE_LIMIT = { demo: 3, live: 6 };
const RECONCILE_DELAY_MS = { demo: 1_000, live: 5 * 60_000 };
/** Consecutive unrecognized statuses before the job stops polling and reports an unknown outcome. */
const UNKNOWN_STATUS_LIMIT = 6;

/**
 * Submit boundary for reconciliation. Five seconds before now tolerates clock skew between this
 * host and Microsoft, but never earlier than (or equal to) a Microsoft job that a previous TenantOps
 * job on the same scope already observed, so reconciliation cannot adopt that earlier job.
 */
async function submitBoundary(
  ctx: JobContext,
): Promise<{ submittedAfter: string; excludedRequestTimes: string[]; excludedWorkItemIds: string[] }> {
  let after = Date.now() - 5_000;
  const times = new Set<string>();
  const ids = new Set<string>();
  if (ctx.job.scopeKey) {
    const prev = await db()
      .select({ id: schema.jobs.id, checkpoint: schema.jobs.checkpoint, result: schema.jobs.result })
      .from(schema.jobs)
      .where(and(eq(schema.jobs.scopeKey, ctx.job.scopeKey), eq(schema.jobs.type, "sp.version_trim")));
    for (const p of prev) {
      if (p.id === ctx.job.id) continue;
      for (const st of [p.checkpoint?.lastStatus, p.result?.lastStatus] as Array<TrimStatus | undefined>) {
        const rt = typeof st?.requestTimeUtc === "string" ? st.requestTimeUtc : "";
        const t = Date.parse(rt);
        if (rt) times.add(rt);
        if (typeof st?.workItemId === "string" && st.workItemId) ids.add(st.workItemId);
        if (Number.isFinite(t) && t >= after) after = t + 1;
      }
      const acc = p.checkpoint?.acceptedWorkItemId;
      if (typeof acc === "string" && acc) ids.add(acc);
    }
  }
  return {
    submittedAfter: new Date(after).toISOString(),
    excludedRequestTimes: [...times],
    excludedWorkItemIds: [...ids],
  };
}

/**
 * Native version trim: one submission attempt per job, read-only reconciliation afterwards.
 *
 * Phases: submit -> (reconcile) -> poll -> verify.
 * - The submit boundary (phase "reconcile", submittedAfter, mutationStarted) is persisted before
 *   the submit script runs. The submit script is never called again for this job.
 * - Only a typed pre-submit failure from the script is a definite failure. Any other outcome
 *   (uncertain, timeout, killed process, output limit, lost response) moves to read-only
 *   reconciliation, which looks for a Microsoft job requested after the boundary. Not finding
 *   one does not prove non-submission: after bounded checks the job ends as
 *   unknown_external_outcome with a scope hold that a human must acknowledge.
 * - Cancellation during reconciliation only reads status; it requests a remote stop only for a
 *   confirmed matching job and only while authority is valid.
 * - If authority is lost after submission, the job observes read-only (no stop, no submit).
 * Never claims completion from a successful submit, never invents progress, never advertises
 * rollback.
 */
registerHandler({
  type: "sp.version_trim",
  capability: "previews.create",
  mutating: true,
  async run(ctx) {
    const g = await mutationGuard(ctx);
    if (g.mode === "fail") return g.outcome;
    const observe = g.mode === "halt";
    const preview = g.preview;
    const mode = ctx.workspace.mode;
    if (!preview)
      return { state: "unknown_external_outcome", error: { reason: observe ? g.reason : "preview_missing" } };
    const siteUrl = String(preview.scope.siteUrl);
    const libraryId = (preview.scope.libraryId as string | null) ?? null;
    const pollMs = mode === "demo" ? 2_000 : 10 * 60_000;
    const exec = { execute: true, approvalId: ctx.job.approvalId, previewHash: preview.hash };
    const phase = (ctx.checkpoint.phase as string) ?? "submit";
    const authorityNote = observe ? { authorityLost: g.reason, observation: "read_only" } : {};

    if (phase === "submit") {
      // Nothing has been sent to Microsoft in this phase.
      if (await ctx.cancelRequested()) return { state: "cancelled", result: { submitted: false } };
      const blocked = await retentionBlock(ctx, preview);
      if (blocked) {
        await ctx.event("error", "Not submitted: retention eligibility is no longer confirmed.", {
          reason: blocked.reason,
        });
        return { state: "failed", error: { reason: blocked.reason, changed: false } };
      }
      const clients = await writeClients(ctx);
      if (!clients)
        return { state: "failed", error: { reason: "connection_not_configured", changed: false } };
      const boundary = await submitBoundary(ctx);
      const submittedAfter = boundary.submittedAfter;
      // Intent is persisted before the remote call so a restart can correlate without resubmitting.
      await ctx.saveCheckpoint({
        phase: "reconcile",
        submittedAfter,
        intent: { ...boundary, policy: preview.policy },
        mutationStarted: true,
        reconcileChecks: 0,
        resumable: true,
      });
      await ctx.step(1, "submit", `Submit trim job for ${siteUrl}`, {
        state: "running",
        incrementAttempt: true,
      });
      const out = await clients.ps!.run(
        "sp-version-trim-submit",
        {
          connection: clients.psConnection,
          siteUrl,
          libraryId,
          ...exec,
          policy: preview.policy,
          submittedAfter,
        },
        { signal: ctx.signal, correlationId: ctx.job.correlationId },
      );
      const data = (out.result?.data ?? {}) as {
        phase?: string;
        submitted?: boolean;
        reconciled?: boolean;
        status?: TrimStatus | null;
        workItemId?: string;
        error?: Record<string, unknown>;
      };
      if (out.outcome === "ok" && data.submitted === true && data.phase === "accepted") {
        await ctx.step(1, "submit", `Submit trim job for ${siteUrl}`, {
          state: "succeeded",
          externalRef: String(data.workItemId || data.status?.workItemId || ""),
          detail: { phase: data.phase, reconciled: false },
        });
        await audit({
          actorType: "system",
          actorUserId: g.mode === "execute" ? g.approverId : null,
          workspaceId: ctx.workspace.id,
          action: "sharepoint.version_trim.submitted",
          targetType: "job",
          targetId: ctx.job.id,
          result: "success",
          detail: { siteUrl, libraryId, policy: preview.policy, phase: data.phase ?? null },
        });
        await ctx.event("info", "Trim job accepted by Microsoft 365. Acceptance is not completion.");
        // Acceptance evidence for later correlation: the returned job id, else the request time of
        // the status read right after submission (only if that status is not an excluded job).
        const st0 = data.status ?? null;
        const st0Excluded =
          (typeof st0?.requestTimeUtc === "string" &&
            boundary.excludedRequestTimes.includes(st0.requestTimeUtc)) ||
          (typeof st0?.workItemId === "string" && boundary.excludedWorkItemIds.includes(st0.workItemId));
        await ctx.saveCheckpoint({
          ...ctx.checkpoint,
          phase: "poll",
          lastStatus: st0Excluded ? null : st0,
          polls: 0,
          acceptedWorkItemId: data.workItemId || null,
          acceptedRequestTime:
            !data.workItemId && !st0Excluded && typeof st0?.requestTimeUtc === "string"
              ? st0.requestTimeUtc
              : null,
        });
        return { state: "submitted_external", runAfterMs: pollMs };
      }
      if (data.phase === "pre_submit" && out.outcome !== "ok") {
        // Typed evidence from the script: it failed before the submit call. Nothing was submitted.
        await ctx.step(1, "submit", `Submit trim job for ${siteUrl}`, {
          state: "failed",
          detail: { outcome: out.outcome, phase: "pre_submit", error: data.error ?? null },
        });
        await ctx.saveCheckpoint({ ...ctx.checkpoint, phase: "not_submitted", mutationStarted: false });
        return {
          state: "failed",
          error: { reason: `submit_${out.outcome}`, phase: "pre_submit", changed: false },
          scopeHold: false,
        };
      }
      // Anything else: the submit call may have reached Microsoft (lost response, killed process,
      // output limit, uncertain error, missing result). Reconcile read-only; never resubmit.
      await ctx.step(1, "submit", `Submit trim job for ${siteUrl}`, {
        state: "unknown_external_outcome",
        detail: { outcome: out.outcome, phase: data.phase ?? "unknown" },
      });
      await ctx.event(
        "warn",
        "Submission outcome is unknown. TenantOps reconciles with read-only status checks and will not submit again.",
        { outcome: out.outcome },
      );
      return { state: "submitted_external", runAfterMs: RECONCILE_DELAY_MS[mode] };
    }

    const status = await statusClients(ctx);
    const intent = intentOf(ctx.checkpoint, preview.policy);
    const readStatus = async () =>
      status
        ? trimStatusOf(
            await status.ps!.run(
              "sp-version-trim-status",
              { connection: status.psConnection, siteUrl, libraryId },
              { signal: ctx.signal, correlationId: ctx.job.correlationId },
            ),
          )
        : null;

    if (phase === "reconcile") {
      const st = await readStatus();
      const correlation = correlateTrim(st, intent);
      const matching = correlation === "match";
      const checks = Number(ctx.checkpoint.reconcileChecks ?? 0) + 1;
      await ctx.step(2, "reconcile", "Reconcile submission (read-only)", {
        state: matching ? "succeeded" : "submitted_external",
        detail: { checks, found: matching, correlation, status: st?.status ?? null },
      });
      // Record what was observed before any branch, so later jobs on this scope can exclude it.
      if (matching) await ctx.saveCheckpoint({ ...ctx.checkpoint, lastStatus: st, reconcileChecks: checks });
      if (await ctx.cancelRequested()) {
        if (matching && st?.status === "in_progress" && !observe) {
          const clients = await writeClients(ctx);
          const stop = clients
            ? await clients.ps!.run(
                "sp-version-trim-stop",
                { connection: clients.psConnection, siteUrl, libraryId, ...exec },
                { signal: ctx.signal },
              )
            : null;
          await ctx.event(
            "warn",
            "Stop requested for the confirmed trim job. Versions already deleted are permanently gone and are not restored.",
            { outcome: stop?.outcome ?? "no_write_client" },
          );
          return stopOutcome(stop, await readStatus(), intent);
        }
        if (!matching) {
          await ctx.event(
            "warn",
            "Cancellation requested while the submission outcome was unknown. No matching Microsoft job was confirmed and nothing was resubmitted.",
          );
          return {
            state: "unknown_external_outcome",
            result: { cancelRequested: true, lastStatus: st, submitted: "unknown", ...authorityNote },
            error: { reason: "submission_unconfirmed" },
          };
        }
        if (observe)
          await ctx.event(
            "warn",
            "Cannot request a stop: authority is no longer valid. Observing read-only.",
          );
      }
      if (matching) {
        await ctx.event(
          "info",
          "Found the trim job submitted by this execution; no duplicate was submitted.",
        );
        await ctx.saveCheckpoint({
          ...ctx.checkpoint,
          phase: "poll",
          lastStatus: st,
          polls: 0,
          reconcileChecks: checks,
          acceptedWorkItemId: typeof st?.workItemId === "string" && st.workItemId ? st.workItemId : null,
          acceptedRequestTime: typeof st?.requestTimeUtc === "string" ? st.requestTimeUtc : null,
        });
        return { state: "submitted_external", runAfterMs: mode === "demo" ? 1_000 : pollMs };
      }
      if (checks >= RECONCILE_LIMIT[mode]) {
        await ctx.event(
          "error",
          "No matching Microsoft trim job was found after read-only checks. TenantOps cannot prove whether it was submitted and did not resubmit. An administrator must check the site and acknowledge before this scope can be used again.",
          { checks },
        );
        return {
          state: "unknown_external_outcome",
          result: { submitted: "unknown", checks, lastStatus: st, ...authorityNote },
          error: { reason: "submission_unconfirmed" },
        };
      }
      await ctx.saveCheckpoint({ ...ctx.checkpoint, reconcileChecks: checks });
      return { state: "submitted_external", runAfterMs: RECONCILE_DELAY_MS[mode] };
    }

    if (phase === "poll") {
      if ((await ctx.cancelRequested()) && !ctx.checkpoint.cancelHandled) {
        if (!observe) {
          const clients = await writeClients(ctx);
          const stop = clients
            ? await clients.ps!.run(
                "sp-version-trim-stop",
                { connection: clients.psConnection, siteUrl, libraryId, ...exec },
                { signal: ctx.signal },
              )
            : null;
          await ctx.event(
            "warn",
            "Stop requested for the native trim job. Versions already deleted are permanently gone and are not restored.",
            { outcome: stop?.outcome ?? "no_write_client" },
          );
          return stopOutcome(stop, await readStatus(), intent);
        }
        await ctx.event("warn", "Cannot request a stop: authority is no longer valid. Observing read-only.");
        await ctx.saveCheckpoint({ ...ctx.checkpoint, cancelHandled: true });
      }
      const read = await readStatus();
      const correlation = correlateTrim(read, intent);
      if (correlation === "mismatch") {
        // Microsoft now reports a different job for this scope than the one this job submitted.
        await ctx.event(
          "error",
          "The trim status refers to a different job than the one this execution submitted. TenantOps stops observing and keeps the site protected.",
        );
        return {
          state: "unknown_external_outcome",
          result: {
            lastStatus: ctx.checkpoint.lastStatus ?? null,
            note: "status_refers_to_other_job",
            ...authorityNote,
          },
          error: { reason: "status_correlation_failed" },
        };
      }
      // Without correlation evidence a status is not trusted as this job's progress.
      const st: TrimStatus =
        correlation === "insufficient" ? { status: "unknown" } : (read ?? { status: "unknown" });
      const polls = Number(ctx.checkpoint.polls ?? 0) + 1;
      const unknownPolls = st.status === "unknown" ? Number(ctx.checkpoint.unknownPolls ?? 0) + 1 : 0;
      // Show actual counters when Microsoft reports them; no percentage is derived.
      await ctx.step(3, "progress", "Microsoft trim job", {
        state:
          st.status === "completed" ? "succeeded" : st.status === "failed" ? "failed" : "submitted_external",
        detail: { ...st, polls, ...authorityNote },
      });
      await ctx.saveCheckpoint({
        ...ctx.checkpoint,
        phase,
        polls,
        unknownPolls,
        // Keep the last recognized status; an unreadable poll does not erase known counters.
        lastStatus: st.status === "unknown" && ctx.checkpoint.lastStatus ? ctx.checkpoint.lastStatus : st,
      });
      if (unknownPolls >= UNKNOWN_STATUS_LIMIT)
        return {
          state: "unknown_external_outcome",
          result: {
            lastStatus: ctx.checkpoint.lastStatus ?? null,
            note: "Microsoft did not report a recognizable trim status.",
            ...authorityNote,
          },
          error: { reason: "status_unrecognized" },
        };
      if (st.status === "completed") {
        await ctx.saveCheckpoint({ ...ctx.checkpoint, phase: "verify", lastStatus: st, polls });
        return { state: "verifying", runAfterMs: mode === "demo" ? 1_000 : 30 * 60_000 };
      }
      if (st.status === "failed")
        return {
          state: Number(st.versionsDeleted ?? 0) > 0 ? "partially_succeeded" : "failed",
          result: { lastStatus: st, ...authorityNote },
        };
      if (st.status === "none" && polls > 3)
        return {
          state: "unknown_external_outcome",
          result: { lastStatus: st, note: "Microsoft reports no trim job for this scope.", ...authorityNote },
        };
      return { state: "submitted_external", runAfterMs: pollMs };
    }

    // Verify: refresh tenant storage metrics (read-only); they may lag behind the job.
    await ctx.step(4, "verify", "Observe storage after trim", { state: "running" });
    const [before] = await itemsByIds(ctx.connection!.id, "sharepoint.storage", [siteUrl]);
    const refreshed = await refreshScoped(ctx, "sharepoint.storage", [siteUrl]);
    const [after] = await itemsByIds(ctx.connection!.id, "sharepoint.storage", [siteUrl]);
    const last = (ctx.checkpoint.lastStatus ?? {}) as Record<string, unknown>;
    const observedMB =
      before && after ? Number(before.data.storageUsedMB ?? 0) - Number(after.data.storageUsedMB ?? 0) : null;
    const result = {
      reportedByMicrosoft: {
        versionsDeleted: last.versionsDeleted ?? null,
        versionsFailed: last.versionsFailed ?? null,
        storageReleasedInBytes: last.storageReleasedInBytes ?? null,
      },
      estimatedFromPreview: {
        versions: preview.summary.estimatedVersions ?? null,
        bytes: preview.summary.estimatedBytes ?? null,
      },
      observedStorageChangeMB: observedMB,
      storageReadStatus: refreshed,
      note: "Tenant storage metrics can take days to reflect trimmed versions.",
      ...authorityNote,
    };
    await ctx.step(4, "verify", "Observe storage after trim", {
      state: refreshed === "complete" ? "succeeded" : "failed",
      detail: result,
    });
    return { state: Number(last.versionsFailed ?? 0) > 0 ? "partially_succeeded" : "succeeded", result };
  },
});
