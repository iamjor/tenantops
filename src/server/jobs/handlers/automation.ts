import { and, eq } from "drizzle-orm";
import { db, schema } from "../../db/client";
import { audit } from "../../audit/audit";
import { decrypt } from "../../crypto/keyring";
import { DomainError } from "../../errors";
import { registerHandler, type JobContext, type JobOutcome } from "../framework";
import { isCancelRequested } from "../queue";
import { revalidateUserAuthority, workspaceAccess, type Actor } from "../../rbac/access";
import { guardedRequest, OutboundError, originRule } from "../../automation/outbound";
import { CONTRACT, contractResponse, reportResult, tasksResult } from "../../automation/contract";
import { invokeTool } from "../../ai/tools";
import { Pseudonymizer } from "../../ai/sanitize";
import { createTask } from "../../tasks/service";
import { effectiveSettings } from "../../workspace/service";
import type { SessionRow } from "../../auth/sessions";

/**
 * automation.run: dispatches one allowlisted n8n workflow binding (docs/guides/automations.md).
 *
 * Outcome rules:
 * - Completed only with a contract response: { contract, runId, status: "completed", result }.
 * - "Workflow got started", an unreached Respond node (generic 200), a timeout, a cut connection
 *   or local cancellation after sending: uncertain. Never retried automatically.
 * - 401/403 (credential or IP allowlist) and 404 (not published or wrong path): not executed.
 * - Retry only when nothing was sent and the binding is marked idempotent; at most once.
 * The framework re-validates the requester's current authority before this handler runs.
 */

const MAX_RESPONSE_BYTES = 64 * 1024;
const MAX_OUTPUT_CHARS = 32 * 1024;

type RunState = "completed" | "failed" | "uncertain" | "refused" | "cancelled";

function automationActor(user: typeof schema.users.$inferSelect, runId: string): Actor {
  // Reads and task creation use the initiator's own capabilities through the normal services.
  return {
    kind: "assistant",
    user,
    session: { id: `automation:${runId}` } as SessionRow,
    chatId: `automation:${runId}`,
  };
}

registerHandler({
  type: "automation.run",
  capability: "automations.run",
  mutating: false,
  // Revoked or disabled requester: the framework stops the job before dispatch; record why.
  async onStopped(job, reason) {
    const runId = String(job.input.runId ?? "");
    await db()
      .update(schema.automationRuns)
      .set({ state: "refused", errorCode: `authority_${reason}`.slice(0, 100), finishedAt: new Date() })
      .where(and(eq(schema.automationRuns.id, runId), eq(schema.automationRuns.state, "queued")));
    // A worker that died mid-request leaves the run dispatching: the request may have arrived.
    await db()
      .update(schema.automationRuns)
      .set({ state: "uncertain", errorCode: `interrupted_${reason}`.slice(0, 100), finishedAt: new Date() })
      .where(and(eq(schema.automationRuns.id, runId), eq(schema.automationRuns.state, "dispatching")));
  },
  async run(ctx: JobContext): Promise<JobOutcome> {
    const runId = String(ctx.job.input.runId ?? "");
    const [run] = await db()
      .select()
      .from(schema.automationRuns)
      .where(eq(schema.automationRuns.id, runId))
      .limit(1);
    if (!run || run.workspaceId !== ctx.job.workspaceId)
      return { state: "failed", error: { code: "run_missing" } };
    const finish = async (
      state: RunState,
      patch: {
        httpStatus?: number | null;
        errorCode?: string | null;
        output?: Record<string, unknown> | null;
      } = {},
    ): Promise<JobOutcome> => {
      await db()
        .update(schema.automationRuns)
        .set({ state, finishedAt: new Date(), ...patch })
        .where(eq(schema.automationRuns.id, run.id));
      await audit({
        actorType: "system",
        actorUserId: run.initiatorId,
        workspaceId: run.workspaceId,
        action: "automation.run_finished",
        targetType: "automation_run",
        targetId: run.id,
        result: state === "completed" ? "success" : state === "refused" ? "denied" : "failure",
        detail: {
          state,
          httpStatus: patch.httpStatus ?? null,
          errorCode: patch.errorCode ?? null,
          correlationId: run.correlationId,
          trigger: run.trigger,
        },
      });
      await ctx.event(state === "completed" ? "info" : "warn", `Automation run ${state}.`, {
        errorCode: patch.errorCode ?? null,
      });
      if (state === "completed") return { state: "succeeded", result: { runId: run.id } };
      if (state === "uncertain")
        return {
          state: "unknown_external_outcome",
          scopeHold: false,
          result: { runId: run.id, errorCode: patch.errorCode },
        };
      if (state === "cancelled") return { state: "cancelled", result: { runId: run.id } };
      return { state: "failed", error: { runId: run.id, code: patch.errorCode ?? state } };
    };
    if (run.state !== "queued")
      return finish(run.state === "cancelled" ? "cancelled" : "failed", { errorCode: "not_queued" });

    const [binding] = await db()
      .select()
      .from(schema.automationBindings)
      .where(
        and(
          eq(schema.automationBindings.id, run.bindingId),
          eq(schema.automationBindings.workspaceId, run.workspaceId),
        ),
      )
      .limit(1);
    if (!binding) return finish("refused", { errorCode: "binding_missing" });
    if (binding.status === "disabled" || (binding.status === "paused" && run.trigger !== "test"))
      return finish("refused", { errorCode: "binding_not_active" });
    const [conn] = await db()
      .select()
      .from(schema.automationConnections)
      .where(eq(schema.automationConnections.id, binding.connectionId))
      .limit(1);
    if (!conn || !conn.enabled) return finish("refused", { errorCode: "connection_disabled" });
    if (!conn.authSecretEnc) return finish("refused", { errorCode: "connection_secret_missing" });
    let rule;
    try {
      rule = originRule(conn.baseUrl);
    } catch {
      return finish("refused", { errorCode: "origin_not_allowed" });
    }
    const [user] = await db()
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, run.initiatorId))
      .limit(1);
    if (!user || user.status !== "active") return finish("refused", { errorCode: "initiator_inactive" });
    const actor = automationActor(user, run.id);
    let access;
    try {
      access = await workspaceAccess(actor, run.workspaceId);
    } catch {
      return finish("refused", { errorCode: "initiator_access_revoked" });
    }
    // Same check the framework ran at execution start, repeated right before dispatch.
    const authority = await revalidateUserAuthority(user.id, run.workspaceId, "automations.run");
    if (!authority.ok) return finish("refused", { errorCode: `authority_${authority.reason}`.slice(0, 100) });

    // Optional sanitized context, read with the initiator's own capabilities.
    let context: unknown = null;
    if (binding.contextSource !== "none") {
      if (!access.capabilities.has("tenant.read"))
        return finish("refused", { errorCode: "context_capability_missing" });
      const pseudo = new Pseudonymizer(
        crypto.randomUUID(),
        effectiveSettings(access.workspace.settings).aiDataPolicy,
      );
      const r = await invokeTool(
        { actor, workspaceId: run.workspaceId, pseudo },
        binding.contextSource === "findings" ? "list_findings" : "list_license_summary",
        binding.contextSource === "findings" ? { limit: 25 } : {},
      );
      if (!r.ok) return finish("failed", { errorCode: `context_${r.error}` });
      context = r.result;
    }

    let secret: string;
    try {
      secret = decrypt(conn.authSecretEnc, `automation-connection:${conn.id}`);
    } catch {
      return finish("refused", { errorCode: "connection_secret_unreadable" });
    }
    const body = JSON.stringify({
      contract: CONTRACT,
      runId: run.id,
      correlationId: run.correlationId,
      binding: { name: binding.name, kind: binding.kind },
      trigger: run.trigger,
      test: run.trigger === "test",
      input: run.input,
      context,
    });
    const url = `${rule.origin}/${conn.webhookPrefix}/${binding.webhookPath}`;
    await db()
      .update(schema.automationRuns)
      .set({ state: "dispatching", startedAt: new Date() })
      .where(eq(schema.automationRuns.id, run.id));
    await ctx.event("info", "Dispatching to the allowlisted n8n webhook.", {
      correlationId: run.correlationId,
    });

    const ac = new AbortController();
    const poll = setInterval(() => {
      void isCancelRequested(ctx.job.id).then((c) => c && ac.abort());
    }, 1000);
    let attempts = 0;
    try {
      for (;;) {
        attempts++;
        await db()
          .update(schema.automationRuns)
          .set({ attempts })
          .where(eq(schema.automationRuns.id, run.id));
        let res;
        try {
          res = await guardedRequest({
            url,
            method: "POST",
            headers: {
              "content-type": "application/json",
              [conn.authHeaderName]: secret,
              "x-tenantops-run-id": run.id,
              "x-tenantops-correlation-id": run.correlationId,
              "idempotency-key": run.idempotencyKey,
            },
            body,
            timeoutMs: binding.timeoutSeconds * 1000,
            maxBytes: MAX_RESPONSE_BYTES,
            allowPrivate: rule.allowPrivate,
            signal: AbortSignal.any([ac.signal, ctx.signal]),
          });
        } catch (e) {
          if (!(e instanceof OutboundError)) throw e;
          if (!e.sent && e.code === "connect_failed" && binding.idempotent && attempts < 2) {
            await ctx.event(
              "warn",
              "Connection failed before anything was sent; retrying once (idempotent binding).",
            );
            await new Promise((r) => setTimeout(r, 2000));
            continue;
          }
          if (!e.sent) return finish("failed", { errorCode: `not_delivered_${e.code}` });
          if (e.code === "cancelled")
            return finish("uncertain", { errorCode: "cancelled_locally_n8n_may_continue" });
          return finish("uncertain", { errorCode: e.code });
        }
        if (res.status === 401 || res.status === 403)
          return finish("refused", { httpStatus: res.status, errorCode: "n8n_rejected_request" });
        if (res.status === 404) return finish("failed", { httpStatus: 404, errorCode: "webhook_not_found" });
        if (res.status >= 500)
          return finish("failed", { httpStatus: res.status, errorCode: "workflow_error_reported" });
        if (res.status < 200 || res.status >= 300)
          return finish("uncertain", { httpStatus: res.status, errorCode: "unexpected_status" });
        let parsed: unknown;
        try {
          parsed = JSON.parse(res.body);
        } catch {
          return finish("uncertain", { httpStatus: res.status, errorCode: "no_completion_evidence" });
        }
        const c = contractResponse.safeParse(parsed);
        if (!c.success)
          return finish("uncertain", { httpStatus: res.status, errorCode: "no_completion_evidence" });
        if (c.data.runId !== run.id)
          return finish("uncertain", { httpStatus: res.status, errorCode: "contract_run_mismatch" });
        if (c.data.status === "failed")
          return finish("failed", {
            httpStatus: res.status,
            errorCode: `workflow_failed:${c.data.error?.code ?? "unspecified"}`.slice(0, 100),
          });
        return completeWithResult(binding.kind, c.data.result, res.status, actor, run.workspaceId, finish);
      }
    } finally {
      clearInterval(poll);
    }
  },
});

async function completeWithResult(
  kind: string,
  result: unknown,
  httpStatus: number,
  actor: Actor,
  workspaceId: string,
  finish: (
    s: RunState,
    p: { httpStatus?: number | null; errorCode?: string | null; output?: Record<string, unknown> | null },
  ) => Promise<JobOutcome>,
): Promise<JobOutcome> {
  if (kind === "tasks") {
    const t = tasksResult.safeParse(result);
    if (!t.success) return finish("failed", { httpStatus, errorCode: "result_invalid" });
    const created: string[] = [];
    try {
      for (const task of t.data.tasks) {
        const r = await createTask(actor, workspaceId, {
          title: task.title,
          notes: task.notes ?? null,
          priority: task.priority ?? "normal",
          visibility: "private",
        });
        created.push(r.task.id);
      }
    } catch (e) {
      return finish("failed", {
        httpStatus,
        errorCode: e instanceof DomainError ? `tasks_${String(e.details?.reason ?? e.code)}` : "tasks_failed",
        output: { createdTaskIds: created },
      });
    }
    return finish("completed", {
      httpStatus,
      output: { summary: t.data.summary ?? null, createdTaskIds: created },
    });
  }
  const r = reportResult.safeParse(result);
  if (!r.success) return finish("failed", { httpStatus, errorCode: "result_invalid" });
  const out = JSON.stringify(r.data);
  return finish("completed", {
    httpStatus,
    output:
      out.length > MAX_OUTPUT_CHARS ? { summary: r.data.summary.slice(0, 4000), truncated: true } : r.data,
  });
}
