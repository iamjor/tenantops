import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { purgeExpiredMemories } from "../ai/memory";
import { db, schema } from "../db/client";
import { pruneExpiredSessions } from "../auth/sessions";
import { pruneExpired } from "../ratelimit";
import { expirePreviews } from "../operations/previews";
import { effectiveSettings } from "../workspace/service";
import { enqueueJob, ACTIVE_STATES } from "../jobs/queue";
import { refreshableSources, refreshMaxAttempts, withoutUnconfiguredOptional } from "../microsoft/catalog";
import { log } from "../log";

/** Removes expired short-lived records and applies configured chat retention. Never touches tenant content. */
export async function runMaintenance(now = new Date()): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  out.sessions = await pruneExpiredSessions();
  out.rateLimits = await pruneExpired();
  out.previews = await expirePreviews();
  const tx = await db()
    .delete(schema.oidcTransactions)
    .where(lt(schema.oidcTransactions.expiresAt, new Date(now.getTime() - 3_600_000)))
    .returning({ id: schema.oidcTransactions.id });
  out.oidc = tx.length;
  const resets = await db()
    .delete(schema.passwordResetTokens)
    .where(lt(schema.passwordResetTokens.expiresAt, new Date(now.getTime() - 86_400_000)))
    .returning({ id: schema.passwordResetTokens.id });
  out.resetTokens = resets.length;
  // Assistant memory retention is separate from conversation retention.
  out.memories = await purgeExpiredMemories(now);
  let chats = 0;
  for (const ws of await db().select().from(schema.workspaces)) {
    const days = effectiveSettings(ws.settings).chatRetentionDays;
    const rows = await db()
      .delete(schema.chats)
      .where(
        and(
          eq(schema.chats.workspaceId, ws.id),
          lt(schema.chats.updatedAt, new Date(now.getTime() - days * 86_400_000)),
        ),
      )
      .returning({ id: schema.chats.id });
    chats += rows.length;
  }
  out.chats = chats;
  return out;
}

/**
 * Enqueues read-only refreshes for workspaces whose admin enabled a schedule. The job type is
 * fixed to inventory.refresh, so a schedule can never start a deletion or any mutation.
 */
export async function enqueueScheduledRefreshes(now = new Date()): Promise<number> {
  let n = 0;
  for (const ws of await db().select().from(schema.workspaces)) {
    const sched = effectiveSettings(ws.settings).refreshSchedule;
    if (!sched?.enabled) continue;
    const [conn] = await db()
      .select()
      .from(schema.tenantConnections)
      .where(eq(schema.tenantConnections.workspaceId, ws.id))
      .limit(1);
    if (!conn) continue;
    const [recent] = await db()
      .select({ id: schema.jobs.id })
      .from(schema.jobs)
      .where(
        and(
          eq(schema.jobs.workspaceId, ws.id),
          eq(schema.jobs.type, "inventory.refresh"),
          sql`(${schema.jobs.createdAt} > ${new Date(now.getTime() - Math.max(1, sched.intervalHours) * 3_600_000)} OR ${inArray(schema.jobs.state, ACTIVE_STATES)})`,
        ),
      )
      .limit(1);
    if (recent) continue;
    const allowed = new Set(refreshableSources());
    const sources = withoutUnconfiguredOptional(
      (sched.sources?.length ? sched.sources : refreshableSources()).filter((s) => allowed.has(s)),
      conn,
      ws.mode,
    );
    await enqueueJob({
      workspaceId: ws.id,
      connectionId: conn.id,
      type: "inventory.refresh",
      requestedBy: null,
      requestedVia: "system",
      input: { sources, scheduled: true },
      maxAttempts: refreshMaxAttempts(sources),
    });
    n++;
  }
  if (n) log("info", "scheduled_refresh_enqueued", { count: n });
  return n;
}
