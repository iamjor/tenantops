import { and, asc, count, desc, eq, inArray, sql } from "drizzle-orm";
import { db, schema, type DbOrTx, type Tx } from "../db/client";
import { DomainError, notFound } from "../errors";
import { audit } from "../audit/audit";
import { redact, redactString } from "../redact";
import { displayStepState, stepCounters, stepDiagnostics } from "./step-details";
import { actorAuditType, actorUserId, requireWorkspaceCap, type Actor } from "../rbac/access";

export type JobRow = typeof schema.jobs.$inferSelect;
export type JobStepRow = typeof schema.jobSteps.$inferSelect;
export type JobState = JobRow["state"];

export const ACTIVE_STATES: JobState[] = [
  "queued",
  "running",
  "awaiting_approval",
  "submitted_external",
  "verifying",
  "cancel_requested",
];
export const TERMINAL_STATES: JobState[] = [
  "succeeded",
  "partially_succeeded",
  "failed",
  "cancelled",
  "unknown_external_outcome",
];
const CLAIMABLE_STATES: JobState[] = [
  "queued",
  "running",
  "submitted_external",
  "verifying",
  "cancel_requested",
];
const MAX_EVENTS_PER_JOB = 500;

/** The claim a worker holds on a job: owner plus the generation assigned at claim time. */
export type Lease = { jobId: string; owner: string; generation: number };

/** Raised when a fenced write finds that the lease was lost (expired, taken over or released). */
export class LeaseLostError extends Error {
  constructor() {
    super("lease_lost");
    this.name = "LeaseLostError";
  }
}

export function leaseOf(job: Pick<JobRow, "id" | "leaseOwner" | "leaseGeneration">): Lease {
  return { jobId: job.id, owner: job.leaseOwner ?? "", generation: job.leaseGeneration };
}

/**
 * Runs `fn` in a transaction that first confirms the lease is still held, holding a share lock on
 * the job row so a concurrent claim cannot take the job over until the write commits. A worker
 * that lost its lease (expired, reclaimed, released) gets LeaseLostError and writes nothing.
 */
export async function withLease<T>(lease: Lease, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return db().transaction(async (tx) => {
    const rows = await tx.execute(sql`
      SELECT 1 FROM jobs
      WHERE id = ${lease.jobId} AND lease_owner = ${lease.owner}
        AND lease_generation = ${lease.generation} AND lease_expires_at > now()
      FOR SHARE`);
    if (rows.length !== 1) throw new LeaseLostError();
    return fn(tx);
  });
}

export async function enqueueJob(
  input: {
    workspaceId: string;
    connectionId: string | null;
    type: string;
    requestedBy: string | null;
    requestedVia?: "user" | "system" | "mcp" | "assistant" | "cli";
    input: Record<string, unknown>;
    state?: "queued" | "awaiting_approval";
    previewId?: string;
    scopeKey?: string | null;
    idempotencyKey?: string | null;
    maxAttempts?: number;
  },
  tx: DbOrTx = db(),
): Promise<JobRow> {
  try {
    const [job] = await tx
      .insert(schema.jobs)
      .values({
        workspaceId: input.workspaceId,
        connectionId: input.connectionId,
        type: input.type,
        state: input.state ?? "queued",
        requestedBy: input.requestedBy,
        requestedVia: input.requestedVia ?? "user",
        previewId: input.previewId ?? null,
        input: input.input,
        scopeKey: input.scopeKey ?? null,
        idempotencyKey: input.idempotencyKey ?? null,
        maxAttempts: input.maxAttempts ?? 3,
      })
      .returning();
    return job!;
  } catch (e) {
    const msg = e instanceof Error ? e.message + String((e as { cause?: unknown }).cause ?? "") : "";
    if (msg.includes("jobs_active_scope_uq"))
      throw new DomainError("conflict", "scope_busy", { reason: "scope_busy" });
    if (msg.includes("jobs_idempotency_uq"))
      throw new DomainError("conflict", "duplicate_submission", { reason: "duplicate_submission" });
    throw e;
  }
}

/**
 * Claims one runnable job with a lease. A job whose lease expired (worker crash) becomes claimable
 * again and is resumed from its checkpoint by the handler.
 */
export async function claimJob(
  owner: string,
  leaseSeconds: number,
  types?: string[],
): Promise<JobRow | null> {
  return db().transaction(async (tx) => {
    const rows = await tx.execute<{ id: string }>(sql`
      SELECT id FROM jobs
      WHERE state IN (${sql.join(
        CLAIMABLE_STATES.map((s) => sql`${s}`),
        sql`, `,
      )})
        AND run_after <= now()
        AND (lease_expires_at IS NULL OR lease_expires_at < now())
        ${
          types && types.length
            ? sql`AND type IN (${sql.join(
                types.map((t) => sql`${t}`),
                sql`, `,
              )})`
            : sql``
        }
      ORDER BY run_after ASC
      FOR UPDATE SKIP LOCKED
      LIMIT 1`);
    const id = rows[0]?.id;
    if (!id) return null;
    const [job] = await tx
      .update(schema.jobs)
      .set({
        leaseOwner: owner,
        leaseExpiresAt: sql`now() + make_interval(secs => ${leaseSeconds})`,
        leaseGeneration: sql`${schema.jobs.leaseGeneration} + 1`,
        heartbeatAt: sql`now()`,
        attempts: sql`${schema.jobs.attempts} + 1`,
        state: sql`CASE WHEN ${schema.jobs.state} = 'queued' THEN 'running'::job_state ELSE ${schema.jobs.state} END`,
        startedAt: sql`coalesce(${schema.jobs.startedAt}, now())`,
        updatedAt: sql`now()`,
      })
      .where(eq(schema.jobs.id, id))
      .returning();
    return job ?? null;
  });
}

/** Extends the lease only while this exact claim (owner and generation) still holds it. */
export async function heartbeat(lease: Lease, leaseSeconds: number): Promise<boolean> {
  const rows = await db()
    .update(schema.jobs)
    .set({ leaseExpiresAt: sql`now() + make_interval(secs => ${leaseSeconds})`, heartbeatAt: sql`now()` })
    .where(
      and(
        eq(schema.jobs.id, lease.jobId),
        eq(schema.jobs.leaseOwner, lease.owner),
        eq(schema.jobs.leaseGeneration, lease.generation),
        sql`${schema.jobs.leaseExpiresAt} > now()`,
      ),
    )
    .returning({ id: schema.jobs.id });
  return rows.length === 1;
}

export async function isCancelRequested(jobId: string): Promise<boolean> {
  const [j] = await db()
    .select({ c: schema.jobs.cancelRequestedAt })
    .from(schema.jobs)
    .where(eq(schema.jobs.id, jobId))
    .limit(1);
  return Boolean(j?.c);
}

/**
 * Final or rescheduled transition. Releases the lease. Only the exact current claim (owner and
 * generation) may transition; returns false when the lease was lost and nothing was written.
 * `scopeHold` keeps conflict protection for the scope after a terminal unknown outcome.
 */
export async function transitionJob(
  lease: Lease,
  patch: {
    state: JobState;
    result?: Record<string, unknown>;
    error?: Record<string, unknown>;
    checkpoint?: Record<string, unknown> | null;
    runAfterMs?: number;
    scopeHold?: boolean;
  },
  tx: DbOrTx = db(),
): Promise<boolean> {
  const terminal = TERMINAL_STATES.includes(patch.state);
  const rows = await tx
    .update(schema.jobs)
    .set({
      state: patch.state,
      ...(patch.result !== undefined ? { result: redact(patch.result) as Record<string, unknown> } : {}),
      ...(patch.error !== undefined ? { error: redact(patch.error) as Record<string, unknown> } : {}),
      ...(patch.checkpoint !== undefined ? { checkpoint: patch.checkpoint } : {}),
      ...(patch.scopeHold ? { scopeHold: true } : {}),
      runAfter: patch.runAfterMs ? new Date(Date.now() + patch.runAfterMs) : sql`${schema.jobs.runAfter}`,
      leaseOwner: null,
      leaseExpiresAt: null,
      updatedAt: new Date(),
      finishedAt: terminal ? new Date() : null,
    })
    .where(
      and(
        eq(schema.jobs.id, lease.jobId),
        eq(schema.jobs.leaseOwner, lease.owner),
        eq(schema.jobs.leaseGeneration, lease.generation),
      ),
    )
    .returning({ id: schema.jobs.id });
  return rows.length === 1;
}

/** Checkpoint write, fenced on the lease. */
export async function saveCheckpoint(lease: Lease, checkpoint: Record<string, unknown>): Promise<void> {
  await withLease(lease, (tx) =>
    tx.update(schema.jobs).set({ checkpoint, updatedAt: new Date() }).where(eq(schema.jobs.id, lease.jobId)),
  );
}

/**
 * Appends a job event. Worker code passes its lease so a stale worker cannot add misleading
 * events; API code (cancellation, acknowledgement) writes without a lease.
 */
export async function addEvent(
  jobId: string,
  level: "info" | "warn" | "error",
  message: string,
  data?: Record<string, unknown>,
  lease?: Lease,
): Promise<void> {
  const write = async (tx: DbOrTx) => {
    const [c] = await tx
      .select({ n: count() })
      .from(schema.jobEvents)
      .where(eq(schema.jobEvents.jobId, jobId));
    if (Number(c?.n ?? 0) >= MAX_EVENTS_PER_JOB) return;
    await tx.insert(schema.jobEvents).values({
      jobId,
      level,
      message: redactString(message, 500),
      data: data ? (redact(data) as Record<string, unknown>) : null,
    });
  };
  if (lease) await withLease(lease, write);
  else await write(db());
}

/** Step upsert, fenced on the lease. */
export async function upsertStep(
  lease: Lease,
  seq: number,
  key: string,
  label: string,
  patch: Partial<Pick<JobStepRow, "state" | "externalRef" | "detail">> & { incrementAttempt?: boolean } = {},
): Promise<JobStepRow> {
  return withLease(lease, (tx) => upsertStepTx(tx, lease.jobId, seq, key, label, patch));
}

async function upsertStepTx(
  tx: DbOrTx,
  jobId: string,
  seq: number,
  key: string,
  label: string,
  patch: Partial<Pick<JobStepRow, "state" | "externalRef" | "detail">> & { incrementAttempt?: boolean },
): Promise<JobStepRow> {
  const now = new Date();
  const [row] = await tx
    .insert(schema.jobSteps)
    .values({
      jobId,
      seq,
      key,
      label: label.slice(0, 300),
      state: patch.state ?? "pending",
      externalRef: patch.externalRef ?? null,
      // Redacted like the update path below; the insert path used to store detail unredacted.
      detail: patch.detail ? (redact(patch.detail) as Record<string, unknown>) : {},
      // The first execution of a step is recorded when the step is created by it; before this,
      // only later executions (the conflict path) were counted, so first runs showed 0.
      attempts: patch.incrementAttempt ? 1 : 0,
      startedAt: patch.state === "running" ? now : null,
    })
    .onConflictDoUpdate({
      target: [schema.jobSteps.jobId, schema.jobSteps.key],
      set: {
        ...(patch.state ? { state: patch.state } : {}),
        ...(patch.externalRef !== undefined ? { externalRef: patch.externalRef } : {}),
        ...(patch.detail ? { detail: redact(patch.detail) as Record<string, unknown> } : {}),
        ...(patch.incrementAttempt ? { attempts: sql`${schema.jobSteps.attempts} + 1` } : {}),
        ...(patch.state === "running"
          ? { startedAt: sql`coalesce(${schema.jobSteps.startedAt}, now())` }
          : {}),
        ...(patch.state &&
        ["succeeded", "failed", "skipped", "blocked", "unknown_external_outcome", "cancelled"].includes(
          patch.state,
        )
          ? { finishedAt: now }
          : {}),
        updatedAt: now,
      },
    })
    .returning();
  return row!;
}

export async function getSteps(jobId: string): Promise<JobStepRow[]> {
  return db()
    .select()
    .from(schema.jobSteps)
    .where(eq(schema.jobSteps.jobId, jobId))
    .orderBy(asc(schema.jobSteps.seq));
}

// ------------------------------------------------------------------------------------------
// Authorized reads and user actions
// ------------------------------------------------------------------------------------------

export async function listJobs(
  actor: Actor,
  workspaceId: string,
  opts: { limit?: number; active?: boolean } = {},
) {
  await requireWorkspaceCap(actor, workspaceId, "tenant.read");
  const where = [eq(schema.jobs.workspaceId, workspaceId)];
  if (opts.active) where.push(inArray(schema.jobs.state, ACTIVE_STATES));
  return db()
    .select({
      id: schema.jobs.id,
      type: schema.jobs.type,
      state: schema.jobs.state,
      requestedBy: schema.jobs.requestedBy,
      requestedVia: schema.jobs.requestedVia,
      attempts: schema.jobs.attempts,
      createdAt: schema.jobs.createdAt,
      startedAt: schema.jobs.startedAt,
      finishedAt: schema.jobs.finishedAt,
      previewId: schema.jobs.previewId,
      correlationId: schema.jobs.correlationId,
    })
    .from(schema.jobs)
    .where(and(...where))
    .orderBy(desc(schema.jobs.createdAt))
    .limit(Math.min(opts.limit ?? 100, 200));
}

export async function getJobDetail(
  actor: Actor,
  workspaceId: string,
  jobId: string,
  opts: { afterEventId?: number } = {},
) {
  await requireWorkspaceCap(actor, workspaceId, "tenant.read");
  const [job] = await db()
    .select()
    .from(schema.jobs)
    .where(and(eq(schema.jobs.id, jobId), eq(schema.jobs.workspaceId, workspaceId)))
    .limit(1);
  if (!job) throw notFound();
  // Explicit safe projection: raw step details never leave the server.
  const steps = (await getSteps(jobId)).map(({ detail, ...st }) => ({
    ...st,
    displayState: displayStepState(st.state, detail),
    detail: stepCounters(detail),
    diagnostics: stepDiagnostics(detail) ?? null,
  }));
  const events = await db()
    .select()
    .from(schema.jobEvents)
    .where(
      and(
        eq(schema.jobEvents.jobId, jobId),
        opts.afterEventId ? sql`${schema.jobEvents.id} > ${opts.afterEventId}` : sql`true`,
      ),
    )
    .orderBy(asc(schema.jobEvents.id))
    .limit(200);
  const { input: _input, checkpoint: _cp, leaseOwner: _lo, ...safe } = job;
  return { job: { ...safe, inputSummary: summarizeInput(job.input) }, steps, events };
}

function summarizeInput(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input).slice(0, 20)) {
    if (Array.isArray(v)) out[k] = { count: v.length };
    else if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") out[k] = v;
  }
  return out;
}

export async function requestCancel(actor: Actor, workspaceId: string, jobId: string) {
  const access = await requireWorkspaceCap(actor, workspaceId, "tenant.read");
  const [job] = await db()
    .select()
    .from(schema.jobs)
    .where(and(eq(schema.jobs.id, jobId), eq(schema.jobs.workspaceId, workspaceId)))
    .limit(1);
  if (!job) throw notFound();
  const uid = actorUserId(actor);
  if (job.requestedBy !== uid && !access.isAdmin)
    throw new DomainError("forbidden", "requester_or_admin_only");
  if (TERMINAL_STATES.includes(job.state))
    throw new DomainError("conflict", "job_finished", { reason: "job_finished" });
  if (job.state === "queued" || job.state === "awaiting_approval") {
    // Not started: cancel immediately (conditional on still not being leased).
    const rows = await db()
      .update(schema.jobs)
      .set({
        state: "cancelled",
        cancelRequestedAt: new Date(),
        finishedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.jobs.id, jobId),
          inArray(schema.jobs.state, ["queued", "awaiting_approval"]),
          sql`${schema.jobs.leaseOwner} IS NULL`,
        ),
      )
      .returning({ id: schema.jobs.id });
    if (rows.length === 1) {
      // A deferred read job may hold an unfinished snapshot; no worker owns it any more.
      if (job.type === "inventory.refresh")
        await (await import("../inventory/store")).closeRunningSnapshots(jobId, "cancelled");
      // Nothing ran: release any reservation taken at approval.
      await db()
        .update(schema.scopeReservations)
        .set({ releasedAt: new Date(), releaseReason: "cancelled_before_start" })
        .where(
          and(eq(schema.scopeReservations.jobId, jobId), sql`${schema.scopeReservations.releasedAt} IS NULL`),
        );
      await addEvent(jobId, "info", "Cancelled before execution.");
      await audit({
        actorType: actorAuditType(actor),
        actorUserId: uid,
        workspaceId,
        action: "job.cancel",
        targetType: "job",
        targetId: jobId,
        result: "success",
        detail: { before: job.state },
      });
      return { state: "cancelled" as const };
    }
  }
  await db()
    .update(schema.jobs)
    .set({
      cancelRequestedAt: new Date(),
      state: sql`CASE WHEN ${schema.jobs.state} IN ('running','submitted_external','verifying') THEN 'cancel_requested'::job_state ELSE ${schema.jobs.state} END`,
      runAfter: new Date(),
      updatedAt: new Date(),
    })
    .where(eq(schema.jobs.id, jobId));
  await addEvent(
    jobId,
    "warn",
    "Cancellation requested. Work already performed in Microsoft 365 is not reverted.",
  );
  await audit({
    actorType: actorAuditType(actor),
    actorUserId: uid,
    workspaceId,
    action: "job.cancel_requested",
    targetType: "job",
    targetId: jobId,
    result: "success",
  });
  return { state: "cancel_requested" as const };
}

/** Leases one specific runnable job (used for inline execution by the CLI and tests). */
export async function claimSpecificJob(
  jobId: string,
  owner: string,
  leaseSeconds: number,
): Promise<JobRow | null> {
  const [job] = await db()
    .update(schema.jobs)
    .set({
      leaseOwner: owner,
      leaseExpiresAt: sql`now() + make_interval(secs => ${leaseSeconds})`,
      leaseGeneration: sql`${schema.jobs.leaseGeneration} + 1`,
      heartbeatAt: sql`now()`,
      attempts: sql`${schema.jobs.attempts} + 1`,
      state: sql`CASE WHEN ${schema.jobs.state} = 'queued' THEN 'running'::job_state ELSE ${schema.jobs.state} END`,
      startedAt: sql`coalesce(${schema.jobs.startedAt}, now())`,
      updatedAt: sql`now()`,
    })
    .where(
      and(
        eq(schema.jobs.id, jobId),
        inArray(schema.jobs.state, CLAIMABLE_STATES),
        sql`(${schema.jobs.leaseExpiresAt} IS NULL OR ${schema.jobs.leaseExpiresAt} < now())`,
      ),
    )
    .returning();
  return job ?? null;
}

/**
 * Returns the id of an unacknowledged job that left this scope in an unknown remote state, or null.
 * Previews and approvals for the scope are refused while such a hold exists.
 */
export async function activeScopeHold(scopeKey: string, tx: DbOrTx = db()): Promise<string | null> {
  const [row] = await tx
    .select({ id: schema.jobs.id })
    .from(schema.jobs)
    .where(
      and(
        eq(schema.jobs.scopeKey, scopeKey),
        eq(schema.jobs.scopeHold, true),
        // Acknowledgement never releases a hold; only reconciliation evidence resolves it.
        sql`${schema.jobs.scopeHoldResolvedAt} IS NULL`,
      ),
    )
    .limit(1);
  return row?.id ?? null;
}

/** Mutation-record writes for worker handlers, fenced on the lease. */
export async function writeMutationRecords(lease: Lease, fn: (tx: Tx) => Promise<void>): Promise<void> {
  await withLease(lease, fn);
}
