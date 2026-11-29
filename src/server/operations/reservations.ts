import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { db, schema, type DbOrTx } from "../db/client";
import { DomainError } from "../errors";

/**
 * Per-resource conflict barrier (see schema.scopeReservations). Resource keys are scoped by
 * connection, so workspaces and connections never collide. Operation families that change the
 * same thing share a key: both SharePoint cleanups share the site, identity actions share the
 * user, group actions share the group, license changes and Intune syncs have their own keys.
 * Keep in sync with the backfill in migrations/0002_conflict_reservations.sql.
 */
export function resourceKeys(p: {
  kind: string;
  connectionId: string;
  scope: Record<string, unknown>;
  candidates: Record<string, unknown>[];
}): string[] {
  const cid = p.connectionId;
  const lower = (v: unknown) => String(v ?? "").toLowerCase();
  const keys = new Set<string>();
  if (p.kind === "sp.recycle_purge" || p.kind === "sp.version_trim")
    keys.add(`site:${cid}:${lower(p.scope.siteUrl)}`);
  else if (p.kind === "license.change")
    for (const c of p.candidates) keys.add(`license:${cid}:${lower(c.userId)}`);
  else if (p.kind.startsWith("identity."))
    for (const c of p.candidates) keys.add(`identity:${cid}:${lower(c.userId)}`);
  else if (p.kind.startsWith("group.")) keys.add(`group:${cid}:${lower(p.scope.groupId)}`);
  else if (p.kind === "intune.sync")
    for (const c of p.candidates) keys.add(`device:${cid}:${lower(c.deviceId)}`);
  return [...keys].sort();
}

/** Resource key for one mutation record of a job of the given kind. */
export function resourceKeyForItem(
  kind: string,
  connectionId: string,
  scope: Record<string, unknown>,
  itemKey: string,
) {
  return resourceKeys({
    kind,
    connectionId,
    scope,
    candidates: [{ userId: itemKey, deviceId: itemKey }],
  })[0];
}

/** Current unreleased reservations that intersect the given keys (other jobs only). */
export async function conflictingReservations(keys: string[], exceptJobId?: string, tx: DbOrTx = db()) {
  if (!keys.length) return [];
  const rows = await tx
    .select()
    .from(schema.scopeReservations)
    .where(
      and(inArray(schema.scopeReservations.resourceKey, keys), isNull(schema.scopeReservations.releasedAt)),
    );
  return rows.filter((r) => r.jobId !== exceptJobId);
}

export function conflictError(rows: Array<{ state: string; jobId: string }>): DomainError {
  const held = rows.find((r) => r.state === "held");
  return held
    ? new DomainError("conflict", "scope_unresolved", { reason: "scope_unresolved", jobId: held.jobId })
    : new DomainError("conflict", "scope_busy", { reason: "scope_busy", jobId: rows[0]?.jobId ?? null });
}

/**
 * Inserts the job's reservations atomically. A concurrent intersecting reservation makes the
 * unique index fail the statement (and the surrounding transaction), so two jobs can never hold
 * the same resource. Idempotent for the same job.
 */
export async function reserve(
  tx: DbOrTx,
  job: { id: string; workspaceId: string; connectionId: string },
  keys: string[],
): Promise<void> {
  const existing = await conflictingReservations(keys, job.id, tx);
  if (existing.length) throw conflictError(existing);
  const mine = await tx
    .select({ key: schema.scopeReservations.resourceKey })
    .from(schema.scopeReservations)
    .where(and(eq(schema.scopeReservations.jobId, job.id), isNull(schema.scopeReservations.releasedAt)));
  const have = new Set(mine.map((m) => m.key));
  const missing = keys.filter((k) => !have.has(k));
  if (!missing.length) return;
  try {
    await tx.insert(schema.scopeReservations).values(
      missing.map((resourceKey) => ({
        workspaceId: job.workspaceId,
        connectionId: job.connectionId,
        jobId: job.id,
        resourceKey,
      })),
    );
  } catch (e) {
    const msg = e instanceof Error ? `${e.message} ${String((e as { cause?: unknown }).cause ?? "")}` : "";
    if (msg.includes("scope_reservations_resource_uq")) {
      const rows = await conflictingReservations(keys, job.id);
      throw conflictError(rows.length ? rows : [{ state: "active", jobId: "" }]);
    }
    throw e;
  }
}

/**
 * Settles a job's reservations when it reaches a terminal state: keys with unresolved items are
 * marked held, all others are released. Runs inside the transition transaction.
 */
export async function settleReservations(tx: DbOrTx, jobId: string, heldKeys: Set<string> | "all") {
  const rows = await tx
    .select()
    .from(schema.scopeReservations)
    .where(and(eq(schema.scopeReservations.jobId, jobId), isNull(schema.scopeReservations.releasedAt)));
  for (const r of rows) {
    const held = heldKeys === "all" || heldKeys.has(r.resourceKey);
    await tx
      .update(schema.scopeReservations)
      .set(
        held
          ? { state: "held", heldAt: sql`coalesce(${schema.scopeReservations.heldAt}, now())` }
          : { releasedAt: new Date(), releaseReason: "job_resolved" },
      )
      .where(eq(schema.scopeReservations.id, r.id));
  }
}

/** Releases held reservations for which read-only reconciliation produced completion evidence. */
export async function releaseResolved(tx: DbOrTx, jobId: string, keys: string[], reason: string) {
  if (!keys.length) return 0;
  const rows = await tx
    .update(schema.scopeReservations)
    .set({ releasedAt: new Date(), releaseReason: reason })
    .where(
      and(
        eq(schema.scopeReservations.jobId, jobId),
        inArray(schema.scopeReservations.resourceKey, keys),
        isNull(schema.scopeReservations.releasedAt),
      ),
    )
    .returning({ id: schema.scopeReservations.id });
  return rows.length;
}

export async function heldKeysOf(jobId: string, tx: DbOrTx = db()): Promise<string[]> {
  const rows = await tx
    .select({ key: schema.scopeReservations.resourceKey })
    .from(schema.scopeReservations)
    .where(
      and(
        eq(schema.scopeReservations.jobId, jobId),
        eq(schema.scopeReservations.state, "held"),
        isNull(schema.scopeReservations.releasedAt),
      ),
    );
  return rows.map((r) => r.key);
}
