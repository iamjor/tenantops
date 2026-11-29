import { and, count, desc, eq, inArray, lte, sql } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "../db/client";
import type { AutomationInputField, AutomationSchedule } from "../db/schema";
import { audit } from "../audit/audit";
import { encrypt } from "../crypto/keyring";
import { DomainError, notFound } from "../errors";
import { enqueueJob, requestCancel } from "../jobs/queue";
import {
  requirePrivileged,
  requirePrivilegedAdmin,
  requireWorkspaceCap,
  workspaceAccess,
  type Actor,
} from "../rbac/access";
import { effectiveSettings } from "../workspace/service";
import { addDays, dateInZone, LocalTimeError, zonedToUtc } from "@/lib/time";
import { guardedRequest, OutboundError, originRule } from "./outbound";
import { log } from "../log";

/**
 * Automation center (docs/guides/automations.md).
 *
 * Direction: TenantOps calls selected n8n workflows through authenticated production webhooks.
 * TenantOps owns run requests, authority checks, schedules and history; n8n owns the workflow.
 * The MCP server (inbound, scoped tokens) is separate and is not a scheduler.
 *
 * Connections and bindings are managed by platform administrators with strong reauthentication.
 * Runs need the privileged `automations.run` capability. Nothing here can approve or execute a
 * tenant change: the only TenantOps side effect of a run is creating bounded tasks for the
 * initiator, under the initiator's current `tasks.manage`.
 */

export { CONTRACT } from "./contract";
export const MAX_ACTIVE_RUNS_PER_WORKSPACE = 3;
const RESERVED_PREFIXES = new Set([
  "webhook-test",
  "webhook-waiting",
  "rest",
  "form",
  "form-test",
  "form-waiting",
  "mcp",
  "mcp-test",
]);

// ---------------------------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------------------------

const fieldSchema = z
  .object({
    name: z.string().regex(/^[a-z][a-zA-Z0-9_]{0,39}$/),
    label: z.string().trim().min(1).max(80),
    type: z.enum(["string", "number", "boolean", "enum"]),
    required: z.boolean(),
    maxLength: z.number().int().min(1).max(500).optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    options: z.array(z.string().trim().min(1).max(60)).min(1).max(20).optional(),
  })
  .strict()
  .refine((f) => f.type !== "enum" || (f.options && f.options.length > 0), {
    message: "enum_options_required",
  });

const scheduleSchema = z
  .object({
    enabled: z.boolean(),
    mode: z.enum(["interval", "daily"]),
    intervalHours: z.number().int().min(1).max(168).optional(),
    time: z
      .string()
      .regex(/^([01]\d|2[0-3]):[0-5]\d$/)
      .optional(),
  })
  .strict()
  .refine((s) => (s.mode === "interval" ? s.intervalHours !== undefined : s.time !== undefined), {
    message: "schedule_incomplete",
  });

export const connectionInput = z
  .object({
    id: z.uuid().optional(),
    version: z.number().int().optional(),
    name: z.string().trim().min(1).max(80),
    baseUrl: z.string().trim().max(200),
    webhookPrefix: z
      .string()
      .regex(/^[a-z0-9][a-z0-9_-]{0,30}$/)
      .refine((p) => !RESERVED_PREFIXES.has(p), { message: "reserved_prefix" })
      .default("webhook"),
    healthPath: z
      .string()
      .regex(/^[a-z0-9][a-z0-9/_-]{0,40}$/)
      .default("healthz"),
    authHeaderName: z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,63}$/),
    // undefined: keep; null: remove; string: replace. Never returned.
    authSecret: z.string().min(16).max(512).nullable().optional(),
    enabled: z.boolean().default(true),
  })
  .strict();

export const bindingInput = z
  .object({
    id: z.uuid().optional(),
    version: z.number().int().optional(),
    connectionId: z.uuid(),
    name: z.string().trim().min(1).max(80),
    description: z.string().trim().max(500).nullish(),
    kind: z.enum(["report", "findings_summary", "tasks"]),
    webhookPath: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/),
    inputFields: z.array(fieldSchema).max(8).default([]),
    contextSource: z.enum(["none", "findings", "licenses"]).default("none"),
    idempotent: z.boolean().default(false),
    timeoutSeconds: z.number().int().min(5).max(300).default(60),
    schedule: scheduleSchema.nullable().default(null),
  })
  .strict();

/** Validates run input against the binding's typed fields. Unknown fields are refused. */
export function validateRunInput(fields: AutomationInputField[], raw: unknown): Record<string, unknown> {
  if (raw === undefined || raw === null) raw = {};
  if (typeof raw !== "object" || Array.isArray(raw))
    throw new DomainError("validation_failed", "invalid_input", { reason: "invalid_input" });
  const obj = raw as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  const names = new Set(fields.map((f) => f.name));
  for (const k of Object.keys(obj))
    if (!names.has(k))
      throw new DomainError("validation_failed", "unknown_input_field", {
        reason: "unknown_input_field",
        field: k,
      });
  for (const f of fields) {
    const v = obj[f.name];
    if (v === undefined || v === null || v === "") {
      if (f.required)
        throw new DomainError("validation_failed", "input_required", {
          reason: "input_required",
          field: f.name,
        });
      continue;
    }
    const bad = () =>
      new DomainError("validation_failed", "invalid_input", { reason: "invalid_input", field: f.name });
    if (f.type === "string") {
      if (typeof v !== "string" || v.length > (f.maxLength ?? 200)) throw bad();
      out[f.name] = v;
    } else if (f.type === "number") {
      const n = typeof v === "number" ? v : Number(v);
      if (!Number.isFinite(n) || (f.min !== undefined && n < f.min) || (f.max !== undefined && n > f.max))
        throw bad();
      out[f.name] = n;
    } else if (f.type === "boolean") {
      if (typeof v !== "boolean") throw bad();
      out[f.name] = v;
    } else {
      if (typeof v !== "string" || !f.options?.includes(v)) throw bad();
      out[f.name] = v;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Schedules (worker timezone independent: workspace time zone, DST aware)
// ---------------------------------------------------------------------------------------------

/**
 * Next slot strictly after `after`. Interval schedules add whole hours to the previous slot.
 * Daily schedules use the workspace time zone: a local time that does not exist on a spring
 * forward day runs one hour later; an ambiguous time on a fall back day runs at the first
 * occurrence.
 */
export function nextSlot(s: AutomationSchedule, tz: string, after: Date, previous?: Date | null): Date {
  if (s.mode === "interval") {
    const step = (s.intervalHours ?? 24) * 3_600_000;
    let next = previous ? previous.getTime() + step : after.getTime() + step;
    while (next <= after.getTime()) next += step;
    return new Date(next);
  }
  let day = dateInZone(after, tz);
  for (let i = 0; i < 3; i++) {
    let candidate: Date;
    try {
      candidate = zonedToUtc(day, s.time!, tz);
    } catch (e) {
      if (!(e instanceof LocalTimeError)) throw e;
      const [h, m] = s.time!.split(":").map(Number) as [number, number];
      candidate = zonedToUtc(
        day,
        `${String((h + 1) % 24).padStart(2, "0")}:${String(m).padStart(2, "0")}`,
        tz,
      );
    }
    if (candidate.getTime() > after.getTime()) return candidate;
    day = addDays(day, 1);
  }
  throw new Error("no_next_slot");
}

/** Missed slots older than this are skipped, not caught up. */
export const SCHEDULE_GRACE_MS = 15 * 60_000;

// ---------------------------------------------------------------------------------------------
// Views
// ---------------------------------------------------------------------------------------------

function connectionView(c: typeof schema.automationConnections.$inferSelect) {
  return {
    id: c.id,
    name: c.name,
    baseUrl: c.baseUrl,
    webhookPrefix: c.webhookPrefix,
    healthPath: c.healthPath,
    authHeaderName: c.authHeaderName,
    secretStored: Boolean(c.authSecretEnc),
    secretHint: c.authSecretHint,
    enabled: c.enabled,
    lastTestAt: c.lastTestAt,
    lastTestResult: c.lastTestResult,
    version: c.version,
  };
}

function runView(r: typeof schema.automationRuns.$inferSelect) {
  return {
    id: r.id,
    bindingId: r.bindingId,
    initiatorId: r.initiatorId,
    trigger: r.trigger,
    state: r.state,
    correlationId: r.correlationId,
    jobId: r.jobId,
    input: r.input,
    output: r.output,
    httpStatus: r.httpStatus,
    errorCode: r.errorCode,
    attempts: r.attempts,
    slotAt: r.slotAt,
    createdAt: r.createdAt,
    startedAt: r.startedAt,
    finishedAt: r.finishedAt,
    acknowledgedAt: r.acknowledgedAt,
  };
}

export async function automationOverview(actor: Actor, workspaceId: string) {
  const access = await workspaceAccess(actor, workspaceId);
  const canRun = access.capabilities.has("automations.run");
  const isAdmin = access.isAdmin;
  if (!canRun && !isAdmin)
    throw new DomainError("forbidden", "capability_required", { reason: "capability_required" });
  const [connections, bindings, runs] = await Promise.all([
    db()
      .select()
      .from(schema.automationConnections)
      .where(eq(schema.automationConnections.workspaceId, workspaceId)),
    db()
      .select()
      .from(schema.automationBindings)
      .where(eq(schema.automationBindings.workspaceId, workspaceId)),
    db()
      .select()
      .from(schema.automationRuns)
      .where(eq(schema.automationRuns.workspaceId, workspaceId))
      .orderBy(desc(schema.automationRuns.createdAt))
      .limit(50),
  ]);
  return {
    canRun,
    canManage: isAdmin,
    timezone: effectiveSettings(access.workspace.settings).timezone,
    connections: connections.map(connectionView),
    bindings: bindings.map((b) => ({
      id: b.id,
      connectionId: b.connectionId,
      name: b.name,
      description: b.description,
      kind: b.kind,
      webhookPath: b.webhookPath,
      inputFields: b.inputFields,
      contextSource: b.contextSource,
      idempotent: b.idempotent,
      timeoutSeconds: b.timeoutSeconds,
      status: b.status,
      schedule: b.schedule,
      scheduleNextAt: b.scheduleNextAt,
      ownerId: b.ownerId,
      version: b.version,
    })),
    runs: runs.map(runView),
  };
}

// ---------------------------------------------------------------------------------------------
// Connections (platform administrators, strong reauthentication)
// ---------------------------------------------------------------------------------------------

async function ensureWorkspace(actor: Actor, workspaceId: string) {
  requirePrivilegedAdmin(actor);
  await workspaceAccess(actor, workspaceId);
}

export async function saveConnection(actor: Actor, workspaceId: string, raw: unknown) {
  const v = connectionInput.parse(raw);
  await ensureWorkspace(actor, workspaceId);
  const rule = originRule(v.baseUrl);
  const a = actor as Extract<Actor, { kind: "user" }>;
  const base = {
    name: v.name,
    baseUrl: rule.origin,
    webhookPrefix: v.webhookPrefix,
    healthPath: v.healthPath,
    authHeaderName: v.authHeaderName,
    enabled: v.enabled,
  };
  let id = v.id;
  if (id) {
    const [cur] = await db()
      .select()
      .from(schema.automationConnections)
      .where(
        and(
          eq(schema.automationConnections.id, id),
          eq(schema.automationConnections.workspaceId, workspaceId),
        ),
      )
      .limit(1);
    if (!cur) throw notFound();
    if (v.version !== undefined && v.version !== cur.version) throw new DomainError("stale_version");
    const secret =
      v.authSecret === undefined
        ? {}
        : v.authSecret === null
          ? { authSecretEnc: null, authSecretHint: null }
          : {
              authSecretEnc: encrypt(v.authSecret, `automation-connection:${id}`),
              authSecretHint: `...${v.authSecret.slice(-4)}`,
            };
    await db()
      .update(schema.automationConnections)
      .set({ ...base, ...secret, version: cur.version + 1, updatedAt: new Date() })
      .where(eq(schema.automationConnections.id, id));
  } else {
    id = crypto.randomUUID();
    await db()
      .insert(schema.automationConnections)
      .values({
        id,
        workspaceId,
        ...base,
        authSecretEnc: v.authSecret ? encrypt(v.authSecret, `automation-connection:${id}`) : null,
        authSecretHint: v.authSecret ? `...${v.authSecret.slice(-4)}` : null,
        createdBy: a.user.id,
      });
  }
  await audit({
    actorType: "user",
    actorUserId: a.user.id,
    workspaceId,
    action: "automation.connection_save",
    targetType: "automation_connection",
    targetId: id,
    result: "success",
    detail: { origin: rule.origin, secretChanged: v.authSecret !== undefined, enabled: v.enabled },
  });
  return { id };
}

/**
 * Read-only reachability check: GET <origin>/<healthPath> without the webhook secret. It proves
 * TLS, DNS policy and that n8n answers; it does not run a workflow or validate the credential.
 */
export async function testConnection(actor: Actor, workspaceId: string, id: string) {
  await ensureWorkspace(actor, workspaceId);
  const [c] = await db()
    .select()
    .from(schema.automationConnections)
    .where(
      and(eq(schema.automationConnections.id, id), eq(schema.automationConnections.workspaceId, workspaceId)),
    )
    .limit(1);
  if (!c) throw notFound();
  let result: string;
  let ok = false;
  try {
    const rule = originRule(c.baseUrl);
    const r = await guardedRequest({
      url: `${rule.origin}/${c.healthPath}`,
      method: "GET",
      timeoutMs: 10_000,
      maxBytes: 4096,
      allowPrivate: rule.allowPrivate,
    });
    ok = r.status === 200;
    result = ok ? "reachable" : `http_${r.status}`;
  } catch (e) {
    result =
      e instanceof OutboundError
        ? e.code
        : e instanceof DomainError
          ? String(e.details?.reason ?? e.code)
          : "failed";
  }
  await db()
    .update(schema.automationConnections)
    .set({ lastTestAt: new Date(), lastTestResult: result })
    .where(eq(schema.automationConnections.id, c.id));
  await audit({
    actorType: "user",
    actorUserId: (actor as Extract<Actor, { kind: "user" }>).user.id,
    workspaceId,
    action: "automation.connection_test",
    targetType: "automation_connection",
    targetId: c.id,
    result: ok ? "success" : "failure",
    detail: { result },
  });
  return { ok, result };
}

// ---------------------------------------------------------------------------------------------
// Bindings
// ---------------------------------------------------------------------------------------------

export async function saveBinding(actor: Actor, workspaceId: string, raw: unknown) {
  const v = bindingInput.parse(raw);
  await ensureWorkspace(actor, workspaceId);
  const a = actor as Extract<Actor, { kind: "user" }>;
  const [conn] = await db()
    .select()
    .from(schema.automationConnections)
    .where(
      and(
        eq(schema.automationConnections.id, v.connectionId),
        eq(schema.automationConnections.workspaceId, workspaceId),
      ),
    )
    .limit(1);
  if (!conn) throw notFound();
  if (v.schedule?.enabled && v.inputFields.some((f) => f.required))
    throw new DomainError("validation_failed", "schedule_requires_optional_inputs", {
      reason: "schedule_requires_optional_inputs",
      field: "schedule",
    });
  const access = await workspaceAccess(actor, workspaceId);
  const tz = effectiveSettings(access.workspace.settings).timezone;
  const values = {
    connectionId: v.connectionId,
    name: v.name,
    description: v.description ?? null,
    kind: v.kind,
    webhookPath: v.webhookPath,
    inputFields: v.inputFields as AutomationInputField[],
    contextSource: v.contextSource,
    idempotent: v.idempotent,
    timeoutSeconds: v.timeoutSeconds,
    schedule: v.schedule as AutomationSchedule | null,
    ownerId: a.user.id,
  };
  let id = v.id;
  let status = "paused";
  if (id) {
    const [cur] = await db()
      .select()
      .from(schema.automationBindings)
      .where(
        and(eq(schema.automationBindings.id, id), eq(schema.automationBindings.workspaceId, workspaceId)),
      )
      .limit(1);
    if (!cur) throw notFound();
    if (v.version !== undefined && v.version !== cur.version) throw new DomainError("stale_version");
    status = cur.status;
    await db()
      .update(schema.automationBindings)
      .set({
        ...values,
        scheduleNextAt:
          status === "active" && values.schedule?.enabled ? nextSlot(values.schedule, tz, new Date()) : null,
        version: cur.version + 1,
        updatedAt: new Date(),
      })
      .where(eq(schema.automationBindings.id, id));
  } else {
    id = crypto.randomUUID();
    // New bindings start paused: nothing runs, and no schedule fires, until an admin activates it.
    await db()
      .insert(schema.automationBindings)
      .values({ id, workspaceId, ...values, status: "paused", scheduleNextAt: null, createdBy: a.user.id });
  }
  await audit({
    actorType: "user",
    actorUserId: a.user.id,
    workspaceId,
    action: "automation.binding_save",
    targetType: "automation_binding",
    targetId: id,
    result: "success",
    detail: {
      kind: v.kind,
      path: v.webhookPath,
      schedule: v.schedule?.enabled ? v.schedule.mode : "off",
      status,
    },
  });
  return { id };
}

export async function setBindingStatus(actor: Actor, workspaceId: string, id: string, raw: unknown) {
  const { status } = z
    .object({ status: z.enum(["active", "paused", "disabled"]) })
    .strict()
    .parse(raw);
  await ensureWorkspace(actor, workspaceId);
  const [b] = await db()
    .select()
    .from(schema.automationBindings)
    .where(and(eq(schema.automationBindings.id, id), eq(schema.automationBindings.workspaceId, workspaceId)))
    .limit(1);
  if (!b) throw notFound();
  const access = await workspaceAccess(actor, workspaceId);
  const tz = effectiveSettings(access.workspace.settings).timezone;
  await db()
    .update(schema.automationBindings)
    .set({
      status,
      scheduleNextAt:
        status === "active" && b.schedule?.enabled ? nextSlot(b.schedule, tz, new Date()) : null,
      updatedAt: new Date(),
      version: b.version + 1,
    })
    .where(eq(schema.automationBindings.id, b.id));
  await audit({
    actorType: "user",
    actorUserId: (actor as Extract<Actor, { kind: "user" }>).user.id,
    workspaceId,
    action: "automation.binding_status",
    targetType: "automation_binding",
    targetId: b.id,
    result: "success",
    detail: { from: b.status, to: status },
  });
  return { status };
}

// ---------------------------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------------------------

export const runInput = z
  .object({
    input: z.record(z.string(), z.unknown()).default({}),
    test: z.boolean().default(false),
    // Client-generated key; a repeated submit with the same key is refused, not run twice.
    requestKey: z.uuid(),
  })
  .strict();

async function createRun(
  b: typeof schema.automationBindings.$inferSelect,
  initiatorId: string,
  trigger: "manual" | "test" | "schedule",
  input: Record<string, unknown>,
  idempotencyKey: string,
  slotAt: Date | null,
) {
  return db().transaction(async (tx) => {
    // Serialize admission per workspace so concurrent requests cannot all pass the count. The
    // lock is released at commit, when the new run is visible to the next request.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(7342002, hashtext(${b.workspaceId}))`);
    const [{ n }] = (await tx
      .select({ n: count() })
      .from(schema.automationRuns)
      .where(
        and(
          eq(schema.automationRuns.workspaceId, b.workspaceId),
          inArray(schema.automationRuns.state, ["queued", "dispatching"]),
        ),
      )) as [{ n: number }];
    if (Number(n) >= MAX_ACTIVE_RUNS_PER_WORKSPACE)
      throw new DomainError("conflict", "automation_concurrency_limit", {
        reason: "automation_concurrency_limit",
      });
    let run: typeof schema.automationRuns.$inferSelect | undefined;
    try {
      [run] = await tx
        .insert(schema.automationRuns)
        .values({
          workspaceId: b.workspaceId,
          bindingId: b.id,
          initiatorId,
          trigger,
          input,
          idempotencyKey,
          slotAt,
        })
        .returning();
    } catch (e) {
      const msg = e instanceof Error ? e.message + String((e as { cause?: unknown }).cause ?? "") : "";
      if (msg.includes("automation_runs_idem_uq"))
        throw new DomainError("conflict", "duplicate_submission", { reason: "duplicate_submission" });
      throw e;
    }
    const job = await enqueueJob(
      {
        workspaceId: b.workspaceId,
        connectionId: null,
        type: "automation.run",
        requestedBy: initiatorId,
        requestedVia: trigger === "schedule" ? "system" : "user",
        input: { runId: run!.id },
        // One active run per binding (jobs_active_scope_uq) and one job per run request.
        scopeKey: `automation:${b.id}`,
        idempotencyKey: `automation:${idempotencyKey}`,
        maxAttempts: 1,
      },
      tx,
    );
    await tx
      .update(schema.automationRuns)
      .set({ jobId: job.id })
      .where(eq(schema.automationRuns.id, run!.id));
    return { ...run!, jobId: job.id };
  });
}

export async function requestRun(actor: Actor, workspaceId: string, bindingId: string, raw: unknown) {
  const v = runInput.parse(raw);
  await requirePrivileged(actor, workspaceId, "automations.run");
  const a = actor as Extract<Actor, { kind: "user" }>;
  const [b] = await db()
    .select()
    .from(schema.automationBindings)
    .where(
      and(
        eq(schema.automationBindings.id, bindingId),
        eq(schema.automationBindings.workspaceId, workspaceId),
      ),
    )
    .limit(1);
  if (!b) throw notFound();
  if (b.status === "disabled" || (b.status === "paused" && !v.test))
    throw new DomainError("conflict", "automation_not_active", { reason: "automation_not_active" });
  const input = validateRunInput(b.inputFields, v.input);
  const run = await createRun(
    b,
    a.user.id,
    v.test ? "test" : "manual",
    input,
    `${v.test ? "test" : "manual"}:${b.id}:${v.requestKey}`,
    null,
  );
  await audit({
    actorType: "user",
    actorUserId: a.user.id,
    workspaceId,
    action: "automation.run_requested",
    targetType: "automation_run",
    targetId: run.id,
    result: "success",
    detail: {
      bindingId: b.id,
      trigger: run.trigger,
      correlationId: run.correlationId,
      inputKeys: Object.keys(input),
    },
  });
  return { runId: run.id, correlationId: run.correlationId, jobId: run.jobId };
}

async function ownRun(workspaceId: string, runId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(runId)) throw notFound();
  const [r] = await db()
    .select()
    .from(schema.automationRuns)
    .where(and(eq(schema.automationRuns.id, runId), eq(schema.automationRuns.workspaceId, workspaceId)))
    .limit(1);
  if (!r) throw notFound();
  return r;
}

/**
 * Stops local processing. A queued run is cancelled before anything is sent. A run that is
 * already dispatching stops waiting, but n8n may still finish the workflow; the run is then
 * recorded as uncertain.
 */
export async function cancelRun(actor: Actor, workspaceId: string, runId: string) {
  await requireWorkspaceCap(actor, workspaceId, "automations.run");
  const r = await ownRun(workspaceId, runId);
  if (!r.jobId) throw new DomainError("conflict", "run_finished", { reason: "run_finished" });
  await requestCancel(actor, workspaceId, r.jobId);
  if (r.state === "queued")
    await db()
      .update(schema.automationRuns)
      .set({ state: "cancelled", finishedAt: new Date(), errorCode: "cancelled_before_dispatch" })
      .where(and(eq(schema.automationRuns.id, r.id), eq(schema.automationRuns.state, "queued")));
  return { ok: true };
}

/** Records that a person reviewed an uncertain run. It does not change the outcome or retry. */
export async function acknowledgeRun(actor: Actor, workspaceId: string, runId: string) {
  await requirePrivileged(actor, workspaceId, "automations.run");
  const r = await ownRun(workspaceId, runId);
  if (r.state !== "uncertain")
    throw new DomainError("conflict", "run_not_uncertain", { reason: "run_not_uncertain" });
  const a = actor as Extract<Actor, { kind: "user" }>;
  await db()
    .update(schema.automationRuns)
    .set({ acknowledgedBy: a.user.id, acknowledgedAt: new Date() })
    .where(eq(schema.automationRuns.id, r.id));
  await audit({
    actorType: "user",
    actorUserId: a.user.id,
    workspaceId,
    action: "automation.run_acknowledged",
    targetType: "automation_run",
    targetId: r.id,
    result: "success",
    detail: { correlationId: r.correlationId },
  });
  return { ok: true };
}

/**
 * Worker tick: dispatches due schedules of active bindings. The idempotency key includes the
 * slot, so concurrent workers or ticks cannot dispatch the same slot twice. Slots missed by more
 * than SCHEDULE_GRACE_MS are skipped (no catch-up). Owner authority is checked again by the job.
 */
export async function enqueueScheduledAutomations(now = new Date()): Promise<number> {
  const due = await db()
    .select()
    .from(schema.automationBindings)
    .where(
      and(eq(schema.automationBindings.status, "active"), lte(schema.automationBindings.scheduleNextAt, now)),
    );
  let n = 0;
  for (const b of due) {
    if (!b.schedule?.enabled || !b.scheduleNextAt) continue;
    const [ws] = await db()
      .select()
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, b.workspaceId))
      .limit(1);
    const tz = effectiveSettings(ws?.settings ?? {}).timezone;
    const slot = b.scheduleNextAt;
    const next = nextSlot(b.schedule, tz, now, b.schedule.mode === "interval" ? slot : null);
    await db()
      .update(schema.automationBindings)
      .set({ scheduleNextAt: next })
      .where(eq(schema.automationBindings.id, b.id));
    if (now.getTime() - slot.getTime() > SCHEDULE_GRACE_MS) {
      log("warn", "automation_schedule_slot_skipped", { bindingId: b.id, slot: slot.toISOString() });
      continue;
    }
    try {
      await createRun(b, b.ownerId, "schedule", {}, `schedule:${b.id}:${slot.toISOString()}`, slot);
      n++;
    } catch (e) {
      log("warn", "automation_schedule_not_dispatched", {
        bindingId: b.id,
        reason: e instanceof DomainError ? String(e.details?.reason ?? e.code) : "error",
      });
    }
  }
  return n;
}
