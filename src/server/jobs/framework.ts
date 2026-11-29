import { and, eq, inArray, ne } from "drizzle-orm";
import { db, schema, type Tx } from "../db/client";
import {
  addEvent,
  heartbeat,
  isCancelRequested,
  LeaseLostError,
  TERMINAL_STATES,
  leaseOf,
  saveCheckpoint,
  transitionJob,
  upsertStep,
  withLease,
  type JobRow,
  type JobState,
  type Lease,
} from "./queue";
import { revalidateUserAuthority } from "../rbac/access";
import { resourceKeyForItem, settleReservations } from "../operations/reservations";
import type { Capability } from "../rbac/capabilities";
import type { ConnectionRow } from "../workspace/service";
import type { WorkspaceRow } from "../rbac/access";
import { audit } from "../audit/audit";
import { log } from "../log";

export type Authority = { ok: true } | { ok: false; reason: string };

export type JobContext = {
  job: JobRow;
  owner: string;
  lease: Lease;
  signal: AbortSignal;
  resumed: boolean;
  workspace: WorkspaceRow;
  connection: ConnectionRow | null;
  checkpoint: Record<string, unknown>;
  /**
   * Requester authority re-validated at this execution start. Non-mutating handlers never see a
   * failed value (the framework stops them). Mutating handlers must stop further changes when it
   * is not ok, and report what may already have happened remotely.
   */
  authority: Authority;
  event(level: "info" | "warn" | "error", message: string, data?: Record<string, unknown>): Promise<void>;
  step(
    seq: number,
    key: string,
    label: string,
    patch?: Parameters<typeof upsertStep>[4],
  ): ReturnType<typeof upsertStep>;
  saveCheckpoint(cp: Record<string, unknown>): Promise<void>;
  /** Runs database writes in one transaction fenced on this job's lease. */
  fenced<T>(fn: (tx: Tx) => Promise<T>): Promise<T>;
  cancelRequested(): Promise<boolean>;
};

export type JobOutcome = {
  state: JobState;
  result?: Record<string, unknown>;
  error?: Record<string, unknown>;
  /** For submitted_external / verifying: when to poll again. */
  runAfterMs?: number;
  /**
   * Keep conflict protection for the scope after a terminal state because a remote change may
   * have been applied and was not reconciled. Defaults to true for unknown_external_outcome.
   */
  scopeHold?: boolean;
};

export type JobHandler = {
  type: string;
  /** Capability the requester must still hold when the job executes. */
  capability: Capability;
  /** Handlers that change tenant state must be approval-bound (checked by the handler). */
  mutating: boolean;
  run(ctx: JobContext): Promise<JobOutcome>;
  /** Optional: told when the framework stops the job without running it (for example revoked authority). */
  onStopped?(job: JobRow, reason: string): Promise<void>;
};

const handlers = new Map<string, JobHandler>();

export function registerHandler(h: JobHandler) {
  handlers.set(h.type, h);
}

export function registeredTypes(): string[] {
  return [...handlers.keys()];
}

/**
 * True when a mutating job may already have caused a remote change: it reached a remote state,
 * recorded the start of mutation in its checkpoint, or has mutation records beyond "pending".
 */
export async function mutationMayHaveStarted(job: JobRow): Promise<boolean> {
  if (job.state === "submitted_external" || job.state === "verifying") return true;
  if (job.checkpoint?.mutationStarted === true) return true;
  const [r] = await db()
    .select({ id: schema.mutationRecords.id })
    .from(schema.mutationRecords)
    .where(and(eq(schema.mutationRecords.jobId, job.id), ne(schema.mutationRecords.state, "pending")))
    .limit(1);
  return Boolean(r);
}

const UNRESOLVED_RECORD_STATES = ["attempted", "accepted", "uncertain"];

/**
 * Resources that must stay protected after a terminal state: every resource with an unresolved
 * mutation record (attempted, accepted, uncertain), whatever the final job state, plus all of the
 * job's resources when the handler reports the whole outcome as unknown or asks for a hold.
 */
async function heldResources(job: JobRow, out: JobOutcome): Promise<Set<string> | "all"> {
  if (out.scopeHold === false) return new Set();
  if (out.scopeHold === true || out.state === "unknown_external_outcome") return "all";
  const recs = await db()
    .select({ key: schema.mutationRecords.itemKey })
    .from(schema.mutationRecords)
    .where(
      and(
        eq(schema.mutationRecords.jobId, job.id),
        inArray(schema.mutationRecords.state, UNRESOLVED_RECORD_STATES),
      ),
    );
  if (!recs.length || !job.previewId) return new Set();
  const [p] = await db().select().from(schema.previews).where(eq(schema.previews.id, job.previewId)).limit(1);
  if (!p) return "all";
  const keys = new Set<string>();
  for (const r of recs) {
    const k = resourceKeyForItem(p.kind, p.connectionId, p.scope, r.key);
    if (!k) return "all";
    keys.add(k);
  }
  return keys;
}

async function finish(job: JobRow, lease: Lease, out: JobOutcome): Promise<void> {
  const terminal = TERMINAL_STATES.includes(out.state);
  const held = terminal ? await heldResources(job, out) : new Set<string>();
  const anyHeld = held === "all" || held.size > 0;
  const ok = await db().transaction(async (tx) => {
    const moved = await transitionJob(
      lease,
      {
        state: out.state,
        result: anyHeld
          ? { ...(out.result ?? {}), unresolvedResources: held === "all" ? "all" : [...held] }
          : out.result,
        error: out.error,
        runAfterMs: out.runAfterMs,
        scopeHold: anyHeld,
      },
      tx,
    );
    // Reservations change in the same transaction as the job state, so no other job can slip
    // between a terminal state and the release (or hold) of its resources.
    if (moved && terminal) await settleReservations(tx, job.id, held);
    return moved;
  });
  if (!ok) log("warn", "job_transition_lease_lost", { jobId: job.id, state: out.state });
}

/**
 * Executes one claimed job. Authority is re-validated at every execution start: a disabled,
 * demoted or removed requester stops queued work before any Microsoft call is made, and stops
 * further changes for work already in flight.
 */
export async function executeJob(job: JobRow, owner: string, leaseSeconds: number): Promise<void> {
  const lease = leaseOf({ ...job, leaseOwner: job.leaseOwner ?? owner });
  const handler = handlers.get(job.type);
  try {
    if (!handler) {
      await finish(job, lease, { state: "failed", error: { reason: "unknown_job_type" } });
      return;
    }
    const [workspace] = await db()
      .select()
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, job.workspaceId))
      .limit(1);
    const [connection] = job.connectionId
      ? await db()
          .select()
          .from(schema.tenantConnections)
          .where(eq(schema.tenantConnections.id, job.connectionId))
          .limit(1)
      : [null];
    if (!workspace) {
      await finish(job, lease, { state: "failed", error: { reason: "workspace_missing" } });
      return;
    }
    let authority: Authority = { ok: true };
    if (job.requestedBy) {
      const auth = await revalidateUserAuthority(job.requestedBy, job.workspaceId, handler.capability);
      if (!auth.ok) {
        authority = auth;
        await audit({
          actorType: "system",
          workspaceId: job.workspaceId,
          action: "job.authority_revoked",
          targetType: "job",
          targetId: job.id,
          result: "denied",
          detail: { reason: auth.reason },
        });
        if (!handler.mutating) {
          await addEvent(
            job.id,
            "error",
            "Requester no longer holds the required authority; job stopped.",
            {
              reason: auth.reason,
            },
            lease,
          );
          await finish(job, lease, { state: "failed", error: { reason: auth.reason } });
          await handler.onStopped?.(job, auth.reason).catch(() => {});
          return;
        }
      }
    }
    if (
      job.attempts >
      job.maxAttempts + (job.state === "submitted_external" || job.state === "verifying" ? 10_000 : 0)
    ) {
      const started = handler.mutating && (await mutationMayHaveStarted(job));
      await addEvent(
        job.id,
        "error",
        started
          ? "Maximum attempts exceeded. Changes may already have been made in Microsoft 365; the outcome is unknown."
          : "Maximum attempts exceeded. No change was made.",
        undefined,
        lease,
      );
      await finish(job, lease, {
        state: started ? "unknown_external_outcome" : "failed",
        error: { reason: "max_attempts" },
      });
      await handler.onStopped?.(job, "max_attempts").catch(() => {});
      return;
    }
    const ac = new AbortController();
    const hb = setInterval(
      async () => {
        try {
          const ok = await heartbeat(lease, leaseSeconds);
          if (!ok) ac.abort(new LeaseLostError());
        } catch {
          /* transient; next beat retries */
        }
      },
      Math.max(5_000, (leaseSeconds * 1000) / 3),
    );
    hb.unref();
    const ctx: JobContext = {
      job,
      owner,
      lease,
      signal: ac.signal,
      resumed: job.attempts > 1 || job.state !== "running",
      workspace,
      connection: connection ?? null,
      checkpoint: job.checkpoint ?? {},
      authority,
      event: (level, message, data) => addEvent(job.id, level, message, data, lease),
      step: (seq, key, label, patch) => upsertStep(lease, seq, key, label, patch),
      saveCheckpoint: async (cp) => {
        await saveCheckpoint(lease, cp);
        ctx.checkpoint = cp;
      },
      fenced: (fn) => withLease(lease, fn),
      cancelRequested: () => isCancelRequested(job.id),
    };
    try {
      const out = await handler.run(ctx);
      await finish(job, lease, out);
    } catch (e) {
      if (e instanceof LeaseLostError || ac.signal.reason instanceof LeaseLostError)
        throw new LeaseLostError();
      const msg = e instanceof Error ? e.name : "unknown";
      log("error", "job_handler_failed", { jobId: job.id, type: job.type, error: msg });
      if (handler.mutating) {
        // Never retried blindly. Truthful about whether anything may have changed remotely.
        const [fresh] = await db().select().from(schema.jobs).where(eq(schema.jobs.id, job.id)).limit(1);
        const started = await mutationMayHaveStarted(fresh ?? job);
        const cp = fresh?.checkpoint ?? {};
        const retries = Number(cp.errorRetries ?? 0);
        if (started && cp.resumable === true && retries < 5) {
          // The handler persisted a read-only reconciliation phase: try again later instead of
          // giving up, without repeating any remote change.
          await addEvent(
            job.id,
            "warn",
            "Unexpected error after changes may have started. TenantOps will reconcile read-only; nothing is resent.",
            { errorType: msg },
            lease,
          );
          const ok = await transitionJob(lease, {
            state: "submitted_external",
            runAfterMs: 60_000,
            checkpoint: { ...cp, errorRetries: retries + 1 },
            error: { reason: "handler_error_will_reconcile", errorType: msg },
          });
          if (!ok) log("warn", "job_transition_lease_lost", { jobId: job.id });
          return;
        }
        await addEvent(
          job.id,
          "error",
          started
            ? "Job failed with an unexpected error after changes may have started. The outcome in Microsoft 365 is unknown; nothing will be retried automatically."
            : "Job failed with an unexpected error before any change was made.",
          { errorType: msg },
          lease,
        );
        await finish(
          job,
          lease,
          started
            ? { state: "unknown_external_outcome", error: { reason: "handler_error", errorType: msg } }
            : { state: "failed", error: { reason: "handler_error", errorType: msg, changed: false } },
        );
      } else {
        await addEvent(job.id, "error", "Job failed with an unexpected error.", { errorType: msg }, lease);
        await finish(
          job,
          lease,
          job.attempts < job.maxAttempts
            ? {
                state: "queued",
                runAfterMs: 30_000 * job.attempts,
                error: { reason: "retrying", errorType: msg },
              }
            : { state: "failed", error: { reason: "handler_error", errorType: msg } },
        );
      }
    } finally {
      clearInterval(hb);
    }
  } catch (e) {
    if (e instanceof LeaseLostError) {
      // Another worker owns the job now (or the lease expired); this worker must not write.
      log("warn", "job_lease_lost", { jobId: job.id, type: job.type });
      return;
    }
    throw e;
  }
}
