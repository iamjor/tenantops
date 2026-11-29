import { audit } from "../../audit/audit";
import { DomainError } from "../../errors";
import { revalidateUserAuthority } from "../../rbac/access";
import { liveUnavailableReason } from "../../operations/availability";
import { reserve, resourceKeys } from "../../operations/reservations";
import {
  consumeApprovalForJob,
  OPERATION_KINDS,
  type OperationKind,
  type PreviewRow,
} from "../../operations/previews";
import { mutationMayHaveStarted, type JobContext, type JobOutcome } from "../framework";

export type MutationGuard =
  /** Approval binds and both requester and approver hold authority: changes may proceed. */
  | { mode: "execute"; preview: PreviewRow; approverId: string }
  /**
   * Authority or approval is no longer valid but changes may already have started. The handler
   * must not send any further change; it may only observe or reconcile read-only (an internal
   * system boundary using the connection's app credentials, not the revoked actor's authority)
   * and must report partial or unknown outcomes truthfully.
   */
  | { mode: "halt"; preview: PreviewRow | null; reason: string }
  /** Nothing started: a definite failure with nothing changed. */
  | { mode: "fail"; outcome: JobOutcome };

/** Validates approval and authority before any change and on every resumed execution. */
export async function mutationGuard(ctx: JobContext): Promise<MutationGuard> {
  const started = await mutationMayHaveStarted({ ...ctx.job, checkpoint: ctx.checkpoint });
  // A requester without authority, or an operation unavailable for this workspace, must not
  // consume the approval of a job that never started.
  const early = liveUnavailableReason(String(ctx.job.input.kind ?? ""), ctx.workspace.mode);
  const res: Awaited<ReturnType<typeof consumeApprovalForJob>> =
    !ctx.authority.ok && !started
      ? { ok: false, reason: ctx.authority.reason, category: "authority", resumed: false, preview: null }
      : early && !started
        ? { ok: false, reason: early, category: "binding", resumed: false, preview: null }
        : await consumeApprovalForJob(ctx.job.id);
  const authorityReason = !ctx.authority.ok
    ? ctx.authority.reason
    : !res.ok && res.category === "authority"
      ? res.reason
      : null;
  let blockReason: string | null = null;
  if (res.ok && !authorityReason) {
    // Central live-availability rule, also at execution (a job approved earlier cannot run).
    blockReason = liveUnavailableReason(res.preview.kind, ctx.workspace.mode);
    if (!blockReason) {
      try {
        // Reservations normally exist from approval; jobs approved before they existed get them
        // here, atomically, before any change.
        await ctx.fenced((tx) =>
          reserve(
            tx,
            { id: ctx.job.id, workspaceId: ctx.job.workspaceId, connectionId: res.preview.connectionId },
            resourceKeys(res.preview),
          ),
        );
        return { mode: "execute", preview: res.preview, approverId: res.approverId };
      } catch (e) {
        if (!(e instanceof DomainError) || e.code !== "conflict") throw e;
        blockReason = String(e.details?.reason ?? "scope_busy");
      }
    }
  }
  const reason = authorityReason ?? blockReason ?? (res.ok ? "unknown" : res.reason);
  if (!started) {
    await ctx.event("error", "Approval or authority is not valid for execution; nothing was changed.", {
      reason,
    });
    await audit({
      actorType: "system",
      workspaceId: ctx.workspace.id,
      action: "job.approval_rejected",
      targetType: "job",
      targetId: ctx.job.id,
      result: "denied",
      detail: { reason },
    });
    return { mode: "fail", outcome: { state: "failed", error: { reason, changed: false } } };
  }
  await ctx.event(
    "warn",
    "Authority or approval is no longer valid. No further changes will be made; changes already made in Microsoft 365 remain.",
    { reason },
  );
  await audit({
    actorType: "system",
    workspaceId: ctx.workspace.id,
    action: "job.halted",
    targetType: "job",
    targetId: ctx.job.id,
    result: "denied",
    detail: { reason },
  });
  return { mode: "halt", preview: res.preview, reason };
}

/**
 * Re-checks requester and approver authority between remote changes (before each purge batch or
 * Graph target). Returns the reason when authority was lost, otherwise null.
 */
export async function authorityLost(
  ctx: JobContext,
  approverId: string,
  preview: PreviewRow,
): Promise<string | null> {
  const kind = OPERATION_KINDS[preview.kind as OperationKind];
  if (ctx.job.requestedBy) {
    const r = await revalidateUserAuthority(ctx.job.requestedBy, ctx.job.workspaceId, "previews.create");
    if (!r.ok) return r.reason;
  }
  const a = await revalidateUserAuthority(
    approverId,
    ctx.job.workspaceId,
    kind?.capability ?? "cleanup.approve",
  );
  return a.ok ? null : `approver_${a.reason}`;
}
