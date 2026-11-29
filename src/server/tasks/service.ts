import { and, asc, desc, eq, gte, ilike, isNotNull, lt, lte, ne, or, sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { db, schema } from "../db/client";
import { DomainError, notFound } from "../errors";
import { audit } from "../audit/audit";
import { actorAuditType, actorUserId, requireWorkspaceCap, type Actor } from "../rbac/access";
import { effectiveSettings } from "../workspace/service";
import { isValidTimeZone, LocalTimeError, zonedToUtc, addDays, dateInZone } from "@/lib/time";

export type TaskRow = typeof schema.tasks.$inferSelect;

export const taskInput = z
  .object({
    title: z.string().trim().min(1).max(200),
    notes: z.string().max(5000).nullish(),
    status: z.enum(["todo", "in_progress", "blocked", "done"]).default("todo"),
    priority: z.enum(["low", "normal", "high", "urgent"]).default("normal"),
    visibility: z.enum(["private", "shared"]).default("private"),
    assigneeId: z.uuid().nullish(),
    // Either all-day (dueDate) or timed (dueDate + dueTime in the given timezone).
    dueDate: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .nullish(),
    dueTime: z
      .string()
      .regex(/^\d{2}:\d{2}$/)
      .nullish(),
    timezone: z.string().max(64).optional(),
    sourceFindingId: z.uuid().nullish(),
    sourceJobId: z.uuid().nullish(),
  })
  .strict();

export type TaskInput = z.infer<typeof taskInput>;

/**
 * Visibility rule: private tasks are visible only to their owner (admin role does not grant access);
 * shared tasks are visible to every workspace member holding tasks.manage.
 */
function visibleTo(userId: string): SQL {
  return or(eq(schema.tasks.visibility, "shared"), eq(schema.tasks.ownerId, userId))!;
}

/**
 * Deduplication key for a task created from a finding. Shared tasks deduplicate across the
 * workspace (they are visible to every member with tasks.manage). Private tasks deduplicate only
 * per owner, so one user's private task never blocks or reveals anything to another user.
 */
export function findingTaskDedupeKey(findingId: string, visibility: string, ownerId: string): string {
  return visibility === "shared" ? `finding:${findingId}:shared` : `finding:${findingId}:owner:${ownerId}`;
}

function isDedupeConflict(e: unknown): boolean {
  const s = e instanceof Error ? `${e.message} ${String((e as { cause?: unknown }).cause ?? "")}` : "";
  return s.includes("tasks_dedupe_uq");
}

async function access(actor: Actor, workspaceId: string) {
  const a = await requireWorkspaceCap(actor, workspaceId, "tasks.manage");
  const uid = actorUserId(actor);
  if (!uid) throw new DomainError("forbidden");
  return { ...a, uid };
}

function resolveDue(
  input: Pick<TaskInput, "dueDate" | "dueTime" | "timezone">,
  defaultTz: string,
): { dueAt: Date | null; dueDate: string | null } {
  if (!input.dueDate) return { dueAt: null, dueDate: null };
  if (!input.dueTime) return { dueAt: null, dueDate: input.dueDate };
  const tz = input.timezone && isValidTimeZone(input.timezone) ? input.timezone : defaultTz;
  try {
    return { dueAt: zonedToUtc(input.dueDate, input.dueTime, tz), dueDate: null };
  } catch (e) {
    if (e instanceof LocalTimeError)
      throw new DomainError("validation_failed", e.message, { field: "dueTime", reason: e.message });
    throw e;
  }
}

async function assertAssignee(
  workspaceId: string,
  assigneeId: string | null | undefined,
  visibility: string,
  ownerId: string,
) {
  if (!assigneeId) return;
  if (visibility === "private" && assigneeId !== ownerId)
    throw new DomainError("validation_failed", "private_task_assignee", {
      field: "assigneeId",
      reason: "private_task_assignee",
    });
  const [m] = await db()
    .select({ id: schema.memberships.id })
    .from(schema.memberships)
    .innerJoin(schema.users, eq(schema.users.id, schema.memberships.userId))
    .where(
      and(
        eq(schema.memberships.workspaceId, workspaceId),
        eq(schema.memberships.userId, assigneeId),
        eq(schema.users.status, "active"),
      ),
    )
    .limit(1);
  const [adminUser] = m
    ? [m]
    : await db()
        .select({ id: schema.users.id })
        .from(schema.users)
        .where(
          and(
            eq(schema.users.id, assigneeId),
            eq(schema.users.role, "admin"),
            eq(schema.users.status, "active"),
          ),
        )
        .limit(1);
  if (!m && !adminUser)
    throw new DomainError("validation_failed", "assignee_not_member", {
      field: "assigneeId",
      reason: "assignee_not_member",
    });
}

async function assertSourceRefs(
  workspaceId: string,
  input: Pick<TaskInput, "sourceFindingId" | "sourceJobId">,
) {
  if (input.sourceFindingId) {
    const [f] = await db()
      .select({ id: schema.findings.id })
      .from(schema.findings)
      .where(and(eq(schema.findings.id, input.sourceFindingId), eq(schema.findings.workspaceId, workspaceId)))
      .limit(1);
    if (!f) throw notFound();
  }
  if (input.sourceJobId) {
    const [j] = await db()
      .select({ id: schema.jobs.id })
      .from(schema.jobs)
      .where(and(eq(schema.jobs.id, input.sourceJobId), eq(schema.jobs.workspaceId, workspaceId)))
      .limit(1);
    if (!j) throw notFound();
  }
}

export async function createTask(
  actor: Actor,
  workspaceId: string,
  raw: unknown,
  opts: { dedupeFinding?: boolean } = {},
) {
  const input = taskInput.parse(raw);
  const a = await access(actor, workspaceId);
  const tz = effectiveSettings(a.workspace.settings).timezone;
  await assertAssignee(workspaceId, input.assigneeId, input.visibility, a.uid);
  await assertSourceRefs(workspaceId, input);
  const due = resolveDue(input, tz);
  const dedupeKey =
    opts.dedupeFinding && input.sourceFindingId
      ? findingTaskDedupeKey(input.sourceFindingId, input.visibility, a.uid)
      : null;
  const rows = await db()
    .insert(schema.tasks)
    .values({
      workspaceId,
      ownerId: a.uid,
      visibility: input.visibility,
      assigneeId: input.assigneeId ?? null,
      title: input.title,
      notes: input.notes ?? null,
      status: input.status,
      priority: input.priority,
      dueAt: due.dueAt,
      dueDate: due.dueDate,
      sourceFindingId: input.sourceFindingId ?? null,
      sourceJobId: input.sourceJobId ?? null,
      dedupeKey,
      completedAt: input.status === "done" ? new Date() : null,
    })
    .onConflictDoNothing()
    .returning();
  if (rows.length === 0) {
    // An open task with the same dedupe key exists. The key is either shared (visible to every
    // member) or owned by this user, so returning it reveals nothing the caller cannot see.
    const [existing] = await db()
      .select()
      .from(schema.tasks)
      .where(
        and(
          eq(schema.tasks.workspaceId, workspaceId),
          eq(schema.tasks.dedupeKey, dedupeKey ?? ""),
          ne(schema.tasks.status, "done"),
          visibleTo(a.uid),
        ),
      )
      .limit(1);
    if (existing) return { task: existing, deduplicated: true };
    // Only reachable in a race where the conflicting task was completed meanwhile.
    throw new DomainError("conflict", "duplicate_task", { reason: "duplicate_task" });
  }
  const task = rows[0]!;
  if (task.visibility === "shared") {
    await audit({
      actorType: actorAuditType(actor),
      actorUserId: a.uid,
      mcpClientId: actor.kind === "mcp" ? actor.clientId : null,
      workspaceId,
      action: "task.create",
      targetType: "task",
      targetId: task.id,
      result: "success",
    });
  }
  return { task, deduplicated: false };
}

/** Creates (at most one open) task for a finding. Only on explicit user request. */
export async function createTaskFromFinding(
  actor: Actor,
  workspaceId: string,
  findingId: string,
  overrides: Partial<TaskInput> = {},
) {
  const a = await access(actor, workspaceId);
  const [f] = await db()
    .select()
    .from(schema.findings)
    .where(and(eq(schema.findings.id, findingId), eq(schema.findings.workspaceId, workspaceId)))
    .limit(1);
  if (!f) throw notFound();
  if (f.securitySensitive && !a.capabilities.has("tenant.security.read")) throw notFound();
  return createTask(
    actor,
    workspaceId,
    {
      title: (overrides.title ?? `${f.kind}: ${f.subjectLabel ?? f.subjectExternalId ?? ""}`).slice(0, 200),
      notes: overrides.notes ?? null,
      visibility: overrides.visibility ?? "shared",
      priority:
        overrides.priority ?? (f.severity === "critical" || f.severity === "high" ? "high" : "normal"),
      sourceFindingId: f.id,
      dueDate: overrides.dueDate,
      dueTime: overrides.dueTime,
      assigneeId: overrides.assigneeId,
    },
    { dedupeFinding: true },
  );
}

export async function getTask(actor: Actor, workspaceId: string, taskId: string) {
  const a = await access(actor, workspaceId);
  const [t] = await db()
    .select()
    .from(schema.tasks)
    .where(and(eq(schema.tasks.id, taskId), eq(schema.tasks.workspaceId, workspaceId), visibleTo(a.uid)))
    .limit(1);
  if (!t) throw notFound();
  return t;
}

export const taskPatch = taskInput.partial().extend({ version: z.number().int().positive() }).strict();

export async function updateTask(actor: Actor, workspaceId: string, taskId: string, raw: unknown) {
  const patch = taskPatch.parse(raw);
  const a = await access(actor, workspaceId);
  const current = await getTask(actor, workspaceId, taskId);
  // Only the owner may change visibility of a task; shared tasks can be edited by any member with tasks.manage.
  if (patch.visibility && patch.visibility !== current.visibility && current.ownerId !== a.uid)
    throw new DomainError("forbidden", "owner_only");
  const visibility = patch.visibility ?? current.visibility;
  if (patch.assigneeId !== undefined || patch.visibility)
    await assertAssignee(
      workspaceId,
      patch.assigneeId === undefined ? current.assigneeId : patch.assigneeId,
      visibility,
      current.ownerId,
    );
  await assertSourceRefs(workspaceId, patch);
  const set: Partial<typeof schema.tasks.$inferInsert> = { updatedAt: new Date() };
  if (patch.title !== undefined) set.title = patch.title;
  if (patch.notes !== undefined) set.notes = patch.notes ?? null;
  if (patch.priority !== undefined) set.priority = patch.priority;
  if (patch.visibility !== undefined) set.visibility = patch.visibility;
  // Keep the finding dedupe key consistent with the task's visibility and owner.
  if (current.dedupeKey?.startsWith("finding:") && current.sourceFindingId)
    set.dedupeKey = findingTaskDedupeKey(current.sourceFindingId, visibility, current.ownerId);
  if (patch.assigneeId !== undefined) set.assigneeId = patch.assigneeId ?? null;
  if (patch.status !== undefined) {
    set.status = patch.status;
    set.completedAt = patch.status === "done" ? (current.completedAt ?? new Date()) : null;
  }
  if (patch.dueDate !== undefined || patch.dueTime !== undefined) {
    const due = resolveDue(
      { dueDate: patch.dueDate ?? null, dueTime: patch.dueTime ?? null, timezone: patch.timezone },
      effectiveSettings(a.workspace.settings).timezone,
    );
    set.dueAt = due.dueAt;
    set.dueDate = due.dueDate;
  }
  let rows: TaskRow[];
  try {
    rows = await db()
      .update(schema.tasks)
      .set({ ...set, version: sql`${schema.tasks.version} + 1` })
      .where(
        and(
          eq(schema.tasks.id, taskId),
          eq(schema.tasks.workspaceId, workspaceId),
          eq(schema.tasks.version, patch.version),
        ),
      )
      .returning();
  } catch (e) {
    // Another open task for the same finding already exists in the target visibility. For a
    // shared target that task is visible to the caller; for a private target it is their own.
    if (isDedupeConflict(e))
      throw new DomainError("conflict", "duplicate_finding_task", { reason: "duplicate_finding_task" });
    throw e;
  }
  if (rows.length === 0) throw new DomainError("stale_version");
  if (rows[0]!.visibility === "shared" || current.visibility === "shared") {
    await audit({
      actorType: actorAuditType(actor),
      actorUserId: a.uid,
      mcpClientId: actor.kind === "mcp" ? actor.clientId : null,
      workspaceId,
      action: "task.update",
      targetType: "task",
      targetId: taskId,
      result: "success",
      detail: { fields: Object.keys(set) },
    });
  }
  return rows[0]!;
}

export async function deleteTask(actor: Actor, workspaceId: string, taskId: string) {
  const a = await access(actor, workspaceId);
  const t = await getTask(actor, workspaceId, taskId);
  if (t.visibility === "private" && t.ownerId !== a.uid) throw notFound();
  if (t.visibility === "shared" && t.ownerId !== a.uid && !a.isAdmin)
    throw new DomainError("forbidden", "owner_or_admin_only");
  await db()
    .delete(schema.tasks)
    .where(and(eq(schema.tasks.id, taskId), eq(schema.tasks.workspaceId, workspaceId)));
  if (t.visibility === "shared")
    await audit({
      actorType: actorAuditType(actor),
      actorUserId: a.uid,
      workspaceId,
      action: "task.delete",
      targetType: "task",
      targetId: taskId,
      result: "success",
    });
}

export const taskQuery = z.object({
  scope: z.enum(["mine", "team", "all"]).default("all"),
  status: z.enum(["todo", "in_progress", "blocked", "done", "open"]).optional(),
  due: z.enum(["overdue", "soon"]).optional(),
  source: z.enum(["finding", "job", "manual"]).optional(),
  q: z.string().max(100).optional(),
  from: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  to: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .optional(),
  page: z.coerce.number().int().min(1).max(1000).default(1),
  pageSize: z.coerce.number().int().min(1).max(200).default(50),
});

export async function listTasks(actor: Actor, workspaceId: string, raw: unknown) {
  const q = taskQuery.parse(raw ?? {});
  const a = await access(actor, workspaceId);
  const tz = effectiveSettings(a.workspace.settings).timezone;
  const today = dateInZone(new Date(), tz);
  const where: SQL[] = [eq(schema.tasks.workspaceId, workspaceId), visibleTo(a.uid)];
  if (q.scope === "mine")
    where.push(
      or(
        eq(schema.tasks.assigneeId, a.uid),
        and(eq(schema.tasks.ownerId, a.uid), sql`${schema.tasks.assigneeId} IS NULL`),
      )!,
    );
  if (q.scope === "team") where.push(eq(schema.tasks.visibility, "shared"));
  if (q.status === "open") where.push(ne(schema.tasks.status, "done"));
  else if (q.status) where.push(eq(schema.tasks.status, q.status));
  if (q.source === "finding") where.push(isNotNull(schema.tasks.sourceFindingId));
  if (q.source === "job") where.push(isNotNull(schema.tasks.sourceJobId));
  if (q.source === "manual")
    where.push(sql`${schema.tasks.sourceFindingId} IS NULL AND ${schema.tasks.sourceJobId} IS NULL`);
  if (q.q) where.push(ilike(schema.tasks.title, `%${q.q.replace(/[%_\\]/g, (m) => `\\${m}`)}%`));
  if (q.due === "overdue") {
    where.push(ne(schema.tasks.status, "done"));
    where.push(or(lt(schema.tasks.dueAt, new Date()), lt(schema.tasks.dueDate, today))!);
  }
  if (q.due === "soon") {
    const soon = new Date(Date.now() + 3 * 86_400_000);
    where.push(ne(schema.tasks.status, "done"));
    where.push(
      or(
        and(gte(schema.tasks.dueAt, new Date()), lte(schema.tasks.dueAt, soon)),
        and(gte(schema.tasks.dueDate, today), lte(schema.tasks.dueDate, addDays(today, 3))),
      )!,
    );
  }
  if (q.from && q.to) {
    // Calendar range: include all-day tasks by date and timed tasks by instant (with a day of slack for zones).
    const fromInst = new Date(`${addDays(q.from, -1)}T00:00:00Z`);
    const toInst = new Date(`${addDays(q.to, 2)}T00:00:00Z`);
    where.push(
      or(
        and(gte(schema.tasks.dueDate, q.from), lte(schema.tasks.dueDate, q.to)),
        and(gte(schema.tasks.dueAt, fromInst), lt(schema.tasks.dueAt, toInst)),
      )!,
    );
  }
  const rows = await db()
    .select()
    .from(schema.tasks)
    .where(and(...where))
    .orderBy(
      asc(sql`coalesce(${schema.tasks.dueAt}, (${schema.tasks.dueDate}::timestamp AT TIME ZONE 'UTC'))`),
      desc(schema.tasks.createdAt),
    )
    .limit(q.pageSize + 1)
    .offset((q.page - 1) * q.pageSize);
  return { items: rows.slice(0, q.pageSize), hasMore: rows.length > q.pageSize, page: q.page, timezone: tz };
}
