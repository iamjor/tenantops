import { and, eq, inArray } from "drizzle-orm";
import { registerHandler, type JobContext, type JobOutcome } from "../framework";
import { db, schema } from "../../db/client";
import { audit } from "../../audit/audit";
import { addEvent } from "../queue";
import { tenantClients } from "../../microsoft/clients";
import { itemsByIds } from "../../inventory/store";
import { heldKeysOf, releaseResolved, resourceKeyForItem, resourceKeys } from "../../operations/reservations";
import { reconcile as reconcileGraphTarget } from "./graph-ops";
import { correlateTrim, intentOf, refreshScoped, statusClients, trimStatusOf } from "./sharepoint-ops";

const UNRESOLVED = ["attempted", "accepted", "uncertain"];

/**
 * Read-only reconciliation of a job that ended with unresolved remote work. It never sends a
 * change. A held resource is released only on completion evidence:
 * - Graph actions: the target is observed in the requested state (eventual consistency means an
 *   old value is not proof either way, so it stays held).
 * - Recycle purge: a fresh, complete recycle-bin read shows each uncertain item gone (deleted) or
 *   still present (not deleted).
 * - Version trim: a status read that correlates with the job's submission evidence and reports a
 *   recognized terminal state (completed or failed).
 * Anything else leaves the resource held. Requested by a human with the operation capability.
 */
registerHandler({
  type: "hold.reconcile",
  capability: "tenant.read",
  mutating: false,
  async run(ctx: JobContext): Promise<JobOutcome> {
    const targetId = String(ctx.job.input.targetJobId ?? "");
    const [target] = await db()
      .select()
      .from(schema.jobs)
      .where(and(eq(schema.jobs.id, targetId), eq(schema.jobs.workspaceId, ctx.job.workspaceId)))
      .limit(1);
    if (!target?.previewId) return { state: "failed", error: { reason: "target_missing" } };
    const [preview] = await db()
      .select()
      .from(schema.previews)
      .where(eq(schema.previews.id, target.previewId))
      .limit(1);
    if (!preview || !ctx.connection || preview.connectionId !== ctx.connection.id)
      return { state: "failed", error: { reason: "target_scope_mismatch" } };
    if (!target.scopeHold || target.scopeHoldResolvedAt)
      return { state: "succeeded", result: { held: 0, released: 0, note: "nothing_held" } };
    // Holds from before per-resource reservations have no rows: evaluate all of the job's resources.
    const reserved = await heldKeysOf(target.id);
    const held = new Set(reserved.length ? reserved : resourceKeys(preview));
    const recs = await db()
      .select()
      .from(schema.mutationRecords)
      .where(
        and(eq(schema.mutationRecords.jobId, target.id), inArray(schema.mutationRecords.state, UNRESOLVED)),
      );
    const resolved: string[] = [];
    const evidence: Record<string, unknown> = {};

    if (
      preview.kind.startsWith("identity.") ||
      preview.kind.startsWith("group.") ||
      preview.kind === "license.change" ||
      preview.kind === "intune.sync"
    ) {
      const read = await tenantClients(ctx.connection, ctx.workspace.mode, "read", { signal: ctx.signal });
      if (!read.graph) return { state: "failed", error: { reason: "read_client_unavailable" } };
      const policy = { ...preview.policy, ...preview.scope };
      const stillOpen = new Set<string>();
      for (const r of recs) {
        const t = preview.candidates.find((c) => String(c.userId ?? c.deviceId) === r.itemKey) ?? {};
        const outcome = await reconcileGraphTarget(preview.kind, t, read.graph, policy);
        const key = resourceKeyForItem(preview.kind, preview.connectionId, preview.scope, r.itemKey);
        if (outcome === "confirmed") {
          await db()
            .update(schema.mutationRecords)
            .set({
              state: "confirmed",
              resolvedAt: new Date(),
              detail: { ...r.detail, reconciledBy: ctx.job.id },
            })
            .where(eq(schema.mutationRecords.id, r.id));
        } else if (key) stillOpen.add(key);
      }
      // A held key with no unresolved record had no request that could have been applied: every
      // Graph request is preceded by an "attempted" record.
      for (const k of held) if (!stillOpen.has(k)) resolved.push(k);
      evidence.graph = { checked: recs.length, unresolved: stillOpen.size };
    } else if (preview.kind === "sp.recycle_purge") {
      const siteUrl = String(preview.scope.siteUrl);
      const readStatus = await refreshScoped(ctx, "sharepoint.recycle_bin", [siteUrl]);
      evidence.readStatus = readStatus;
      if (readStatus === "complete") {
        const present = new Set(
          (
            await itemsByIds(
              ctx.connection.id,
              "sharepoint.recycle_bin",
              recs.map((r) => `${siteUrl}|${r.itemKey}`),
            )
          )
            .filter((i) => !i.missingSince)
            .map((i) => String(i.data.id)),
        );
        for (const r of recs)
          await db()
            .update(schema.mutationRecords)
            .set({
              state: present.has(r.itemKey) ? "failed" : "confirmed",
              resolvedAt: new Date(),
              detail: {
                ...r.detail,
                reconciledBy: ctx.job.id,
                observed: present.has(r.itemKey) ? "present" : "absent",
              },
            })
            .where(eq(schema.mutationRecords.id, r.id));
        resolved.push(...held);
      }
    } else if (preview.kind === "sp.version_trim") {
      const status = await statusClients(ctx);
      const out = status
        ? await status.ps!.run(
            "sp-version-trim-status",
            {
              connection: status.psConnection,
              siteUrl: preview.scope.siteUrl,
              libraryId: preview.scope.libraryId ?? null,
            },
            { signal: ctx.signal, correlationId: ctx.job.correlationId },
          )
        : null;
      const st = out ? trimStatusOf(out) : null;
      const correlation = correlateTrim(st, intentOf(target.checkpoint ?? {}, preview.policy));
      evidence.trim = { correlation, status: st?.status ?? null };
      if (correlation === "match" && (st?.status === "completed" || st?.status === "failed"))
        resolved.push(...held);
    }

    const released = await db().transaction(async (tx) => {
      const n = await releaseResolved(tx, target.id, resolved, `reconciled_by:${ctx.job.id}`);
      // Every held key must have evidence; reservation rows alone are not the measure.
      const remaining = [...held].filter((k) => !resolved.includes(k));
      if (!remaining.length)
        await tx
          .update(schema.jobs)
          .set({ scopeHoldResolvedAt: new Date(), scopeHoldResolvedByJob: ctx.job.id, updatedAt: new Date() })
          .where(eq(schema.jobs.id, target.id));
      return { n, remaining: remaining.length };
    });
    await addEvent(
      target.id,
      released.remaining ? "warn" : "info",
      released.remaining
        ? `Read-only reconciliation could not confirm ${released.remaining} held resource(s); they stay protected.`
        : "Read-only reconciliation confirmed the remote state; the scope is no longer held.",
      { reconcileJobId: ctx.job.id },
    );
    await audit({
      actorType: "system",
      actorUserId: ctx.job.requestedBy,
      workspaceId: ctx.workspace.id,
      action: released.remaining ? "job.scope_hold_reconcile_unresolved" : "job.scope_hold_resolved",
      targetType: "job",
      targetId: target.id,
      result: released.remaining ? "failure" : "success",
      detail: { released: released.n, remaining: released.remaining, ...evidence },
    });
    return {
      state: released.remaining ? "partially_succeeded" : "succeeded",
      result: { held: held.size, released: released.n, remaining: released.remaining, evidence },
    };
  },
});
