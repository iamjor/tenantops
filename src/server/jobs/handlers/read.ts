import { createHash } from "node:crypto";
import { registerHandler, type JobContext } from "../framework";
import { LeaseLostError } from "../queue";
import { COLLECTORS, SOURCE_ORDER } from "../../microsoft/collectors/registry";
import {
  beginSnapshot,
  closeRunningSnapshots,
  finishSnapshot,
  resumableSnapshot,
  snapshotItemCount,
  upsertItems,
} from "../../inventory/store";
import { safeCoverage } from "../step-details";
import { GraphError } from "../../microsoft/graph";
import { ScriptFailure } from "../../microsoft/collectors/ps-collectors";
import { tenantClients } from "../../microsoft/clients";
import { classifyGraphError, probeCapabilities } from "../../microsoft/capabilities";
import { evaluateFindings } from "../../findings/evaluate";
import { effectiveSettings } from "../../workspace/service";
import { sourceDef } from "../../microsoft/catalog";
import { db, schema } from "../../db/client";

function requireConnection(ctx: JobContext) {
  if (!ctx.connection) throw new Error("connection_required");
  return ctx.connection;
}

/** Earliest continuation; keeps a deferred job from spinning. */
const MIN_CONTINUATION_MS = 5_000;

/**
 * Read-only inventory refresh for the requested sources. Each source gets its own snapshot.
 * Failures are recorded per source with safe diagnostics and never produce empty "healthy" data.
 *
 * Resume and continuation: the checkpoint holds the source in progress, its snapshot id and the
 * collector checkpoint. After a worker interruption or a deferred continuation (a collector that
 * reports remaining work, for example after Retry-After) the same snapshot is reused, so records
 * collected earlier stay attributed to it and a complete finish never marks them missing. A
 * continuation is a non-terminal "queued" outcome with a run-after time and uses the job's
 * existing attempt budget; when no attempt is left the source ends partial.
 */
registerHandler({
  type: "inventory.refresh",
  capability: "scans.run",
  mutating: false,
  // The framework stopped the job without running it (authority revoked or attempts exhausted).
  async onStopped(job) {
    await closeRunningSnapshots(job.id, "failed");
  },
  async run(ctx) {
    const connection = requireConnection(ctx);
    const requested = (ctx.job.input.sources as string[]) ?? [];
    const sources = [...requested].sort(
      (a, b) => (SOURCE_ORDER.indexOf(a) + 1 || 99) - (SOURCE_ORDER.indexOf(b) + 1 || 99),
    );
    const siteUrls = (ctx.job.input.siteUrls as string[] | undefined) ?? undefined;
    const siteIds = (ctx.job.input.siteIds as string[] | undefined) ?? undefined;
    const experimentalAck = ctx.job.input.experimentalAck === true;
    const settings = effectiveSettings(ctx.workspace.settings);
    // Throttle waits of the source in progress (reset per source and execution).
    const throttle = { count: 0, maxWaitMs: 0 };
    const clients = await tenantClients(connection, ctx.workspace.mode, "read", {
      signal: ctx.signal,
      correlationId: ctx.job.correlationId,
      onThrottle: (i) => {
        throttle.count++;
        throttle.maxWaitMs = Math.max(throttle.maxWaitMs, i.waitMs);
        void ctx.event("warn", "Microsoft Graph throttled the request; waiting.", {
          status: i.status,
          waitMs: i.waitMs,
        });
      },
    });
    if (clients.missing.length) {
      await ctx.event("error", "Connection is not configured for read collection.", {
        missing: clients.missing,
      });
      return { state: "failed", error: { reason: "connection_not_configured", missing: clients.missing } };
    }
    const granted = clients.transport ? await clients.transport.grantedRoles().catch(() => null) : null;
    const done = new Set<string>((ctx.checkpoint.done as string[]) ?? []);
    const completed = new Set<string>((ctx.checkpoint.completed as string[]) ?? []);
    const failed: Record<string, unknown> = (ctx.checkpoint.failed as Record<string, unknown>) ?? {};
    const partial: Record<string, Record<string, unknown>> = (ctx.checkpoint.partial as Record<
      string,
      Record<string, unknown>
    >) ?? {};
    const progress = () => ({ done: [...done], completed: [...completed], failed, partial });
    let seq = 0;
    for (const source of sources) {
      seq++;
      const collector = COLLECTORS[source];
      if (!collector) continue;
      if (done.has(source)) continue;
      if (await ctx.cancelRequested()) {
        await closeRunningSnapshots(ctx.job.id, "cancelled");
        return { state: "cancelled", result: { completed: [...completed], failed, partial } };
      }
      await ctx.step(seq, source, source, { state: "running", incrementAttempt: true });
      // Resume into this job's own running snapshot for the source, or start a new one. A
      // collector checkpoint is only valid together with the snapshot it was written for.
      const resumed =
        ctx.checkpoint.source === source
          ? await resumableSnapshot(ctx.checkpoint.snapshotId, ctx.job.id, connection.id, source)
          : null;
      const snapshotId =
        resumed ?? (await beginSnapshot(ctx.workspace.id, connection.id, source, ctx.job.id));
      const sourceCp = resumed ? (ctx.checkpoint.sourceCp as Record<string, unknown> | undefined) : undefined;
      await ctx.saveCheckpoint({ ...progress(), source, snapshotId, ...(sourceCp ? { sourceCp } : {}) });
      throttle.count = 0;
      throttle.maxWaitMs = 0;
      const coverage: Record<string, unknown> = { mode: ctx.workspace.mode };
      const retry = () =>
        throttle.count
          ? { retry: { throttled: throttle.count, maxWaitSeconds: Math.ceil(throttle.maxWaitMs / 1000) } }
          : {};
      try {
        const result = await collector({
          source,
          connection,
          settings,
          graph: clients.graph,
          ps: clients.ps,
          psConnection: clients.psConnection,
          psAdminStorage: clients.psAdminStorageConnection ?? null,
          signal: ctx.signal,
          correlationId: ctx.job.correlationId,
          siteUrls,
          siteIds,
          experimentalAck,
          driveIds: (ctx.job.input.driveIds as string[] | undefined) ?? undefined,
          scanBudget: (ctx.job.input.scanBudget as Record<string, unknown> | undefined) ?? undefined,
          snapshotId,
          checkpoint: sourceCp,
          saveCheckpoint: (cp) => ctx.saveCheckpoint({ ...ctx.checkpoint, source, snapshotId, sourceCp: cp }),
          emit: async (items) => {
            await upsertItems(snapshotId, ctx.workspace.id, connection.id, source, items);
          },
          coverage,
          log: (level, message, data) => ctx.event(level, `${source}: ${message}`, data),
          now: new Date(),
        });
        // Distinct records in this snapshot across every execution: no double counting on resume.
        const items = await snapshotItemCount(snapshotId, connection.id, source);
        if (result.continuation) {
          if (ctx.job.attempts < ctx.job.maxAttempts && !(await ctx.cancelRequested())) {
            const afterMs = Math.max(MIN_CONTINUATION_MS, result.continuation.afterMs);
            const notBefore = new Date(Date.now() + afterMs).toISOString();
            await ctx.step(seq, source, source, {
              state: "pending",
              detail: {
                status: "deferred",
                items,
                coverage,
                reason: result.continuation.reason,
                continuation: { reason: result.continuation.reason, notBefore },
                ...retry(),
              },
            });
            await ctx.event(
              "warn",
              `${source}: ${items} items so far; collection continues after ${notBefore} (${result.continuation.reason}).`,
            );
            // Keep source, snapshot and collector checkpoint for the next execution.
            await ctx.saveCheckpoint({ ...ctx.checkpoint, ...progress() });
            return { state: "queued", runAfterMs: afterMs };
          }
        }
        const reason = result.continuation
          ? (await ctx.cancelRequested())
            ? "cancel_requested"
            : "continuation_limit_reached"
          : result.reason;
        await finishSnapshot(snapshotId, {
          status: result.status,
          itemCount: items,
          coverage,
          scopePrefixes: result.scopePrefixes,
        });
        const outcome =
          result.status === "complete" ? "complete" : result.outcome === "skipped" ? "skipped" : "partial";
        if (outcome === "complete") completed.add(source);
        else
          partial[source] = {
            outcome,
            items,
            reason: reason ?? "incomplete",
            coverage: safeCoverage(coverage) ?? {},
          };
        await ctx.step(seq, source, source, {
          // Step states have no "partial"; the stored status is the evidence the UI presents.
          state: outcome === "complete" ? "succeeded" : outcome === "skipped" ? "skipped" : "failed",
          detail: { items, status: outcome, coverage, ...(reason ? { reason } : {}), ...retry() },
        });
        await ctx.event("info", `${source}: ${items} items (${outcome}${reason ? `, ${reason}` : ""}).`);
      } catch (e) {
        // A worker that lost its lease must not write the snapshot or step; the new owner resumes.
        if (ctx.signal.aborted || e instanceof LeaseLostError) throw e;
        let detail: Record<string, unknown>;
        if (e instanceof GraphError) {
          const c = classifyGraphError(e, sourceDef(source).tokenRoles, granted);
          detail = { kind: "graph", httpStatus: e.status, code: e.code, capabilityState: c.state };
          await db()
            .insert(schema.capabilityChecks)
            .values({
              workspaceId: ctx.workspace.id,
              connectionId: connection.id,
              capability: source,
              state: c.state,
              evidence: c.evidence,
              checkedAt: new Date(),
            })
            .onConflictDoUpdate({
              target: [schema.capabilityChecks.connectionId, schema.capabilityChecks.capability],
              set: { state: c.state, evidence: c.evidence, checkedAt: new Date() },
            });
        } else if (e instanceof ScriptFailure)
          detail = { kind: "powershell", outcome: e.outcome, ...e.detail };
        else detail = { kind: "unexpected", errorType: e instanceof Error ? e.name : "unknown" };
        failed[source] = detail;
        const items = await snapshotItemCount(snapshotId, connection.id, source);
        await finishSnapshot(snapshotId, { status: "failed", itemCount: items, coverage, error: detail });
        await ctx.step(seq, source, source, {
          state: "failed",
          detail: { ...detail, status: "failed", items, coverage, ...retry() },
        });
        await ctx.event("warn", `${source}: collection failed; previous data kept.`, detail);
      }
      done.add(source);
      await ctx.saveCheckpoint(progress());
    }
    // Only sources whose snapshot completed can resolve or update findings.
    const evaluated = await evaluateFindings(
      ctx.workspace.id,
      connection.id,
      ctx.workspace.settings,
      completed,
    );
    const ok = completed.size;
    const total = sources.filter((s) => COLLECTORS[s]).length;
    const partialWithData = Object.values(partial).filter(
      (p) => p.outcome === "partial" && Number(p.items) > 0,
    ).length;
    return {
      state: ok === total ? "succeeded" : ok > 0 || partialWithData > 0 ? "partially_succeeded" : "failed",
      result: {
        completed: [...completed],
        failed,
        partial,
        findings: evaluated,
        demo: ctx.workspace.mode === "demo",
      },
    };
  },
});

registerHandler({
  type: "capability.probe",
  capability: "scans.run",
  mutating: false,
  async run(ctx) {
    const connection = requireConnection(ctx);
    const states = await probeCapabilities(connection, ctx.workspace.mode, ctx.signal);
    await ctx.event("info", "Capability discovery finished.", { count: Object.keys(states).length });
    return { state: "succeeded", result: { states } };
  },
});

export function reportUrlFor(location: string, siteUrl: string, jobId: string): string {
  const h = createHash("sha256").update(siteUrl).digest("hex").slice(0, 12);
  return `${location.replace(/\/$/, "")}/TenantOps-${h}-${jobId.slice(0, 8)}.csv`;
}

export const STANDARD_POLICIES = [
  { mode: "automatic" },
  { mode: "delete_before_days", days: 365 },
  { mode: "count_limit", majorVersionLimit: 100, majorWithMinorVersionsLimit: 0 },
];

/**
 * Version storage report: submit (Microsoft writes a CSV into the configured library) -> poll until
 * completed (can take days; polled, no promised completion time) -> download and analyze.
 * Not read-only: Microsoft creates a CSV file in the configured library (remote write with the
 * write app, explicit operator consent at request time). Nothing is deleted; the report file is
 * left in place for the operator to manage.
 */
registerHandler({
  type: "sp.version_report",
  capability: "scans.run",
  mutating: false,
  async run(ctx) {
    const connection = requireConnection(ctx);
    const siteUrl = String(ctx.job.input.siteUrl);
    const libraryId = (ctx.job.input.libraryId as string | undefined) ?? null;
    const location =
      ctx.workspace.mode === "demo"
        ? "https://contoso.sharepoint.com/sites/IT/Reports"
        : connection.versionReportLocation;
    if (!location) return { state: "failed", error: { reason: "report_location_not_configured" } };
    // Microsoft writes the report CSV into the chosen library: a remote write, so the write app is
    // used (live: requires the write credential and writes enabled), never the read connector.
    const clients = await tenantClients(connection, ctx.workspace.mode, "write", { signal: ctx.signal });
    if (!clients.ps)
      return { state: "failed", error: { reason: "connection_not_configured", missing: clients.missing } };
    const reportUrl =
      (ctx.checkpoint.reportUrl as string) ??
      (ctx.job.input.reportUrl as string | undefined) ??
      reportUrlFor(location, siteUrl, ctx.job.id);
    const base = {
      connection: clients.psConnection,
      siteUrl,
      libraryId,
      reportUrl,
      reportLocation: location,
    };
    const pollMs = ctx.workspace.mode === "demo" ? 2_000 : 15 * 60_000;
    let phase = (ctx.checkpoint.phase as string) ?? (ctx.job.input.reportUrl ? "poll" : "submit");
    if (phase === "submit") {
      await ctx.step(1, "submit", "Submit report job", { state: "running", incrementAttempt: true });
      const r = await clients.ps.run("sp-version-report-submit", base, {
        signal: ctx.signal,
        correlationId: ctx.job.correlationId,
      });
      if (r.outcome !== "ok") {
        await ctx.step(1, "submit", "Submit report job", { state: "failed", detail: { outcome: r.outcome } });
        return {
          state: r.outcome === "uncertain" || r.outcome === "timeout" ? "unknown_external_outcome" : "failed",
          error: { reason: "submit_failed", outcome: r.outcome },
        };
      }
      await ctx.step(1, "submit", "Submit report job", {
        state: "succeeded",
        externalRef: reportUrl,
        detail: (r.result?.data as Record<string, unknown>) ?? {},
      });
      await ctx.event(
        "info",
        "Version report requested. Microsoft writes the CSV into the configured report library; generation can take days.",
        { reportLocation: location },
      );
      phase = "poll";
      await ctx.saveCheckpoint({ phase, reportUrl, polls: 0 });
      return { state: "submitted_external", runAfterMs: pollMs };
    }
    if (phase === "poll") {
      if (await ctx.cancelRequested())
        return {
          state: "cancelled",
          result: { note: "Report job may continue in Microsoft 365; the CSV file is not removed." },
        };
      const r = await clients.ps.run("sp-version-report-status", base, { signal: ctx.signal });
      const status = (r.result?.data as { status?: { status?: string } })?.status?.status ?? "unknown";
      const polls = Number(ctx.checkpoint.polls ?? 0) + 1;
      await ctx.step(2, "status", "Report generation", {
        state: status === "completed" ? "succeeded" : status === "failed" ? "failed" : "submitted_external",
        detail: { status, polls },
      });
      if (status === "failed") return { state: "failed", error: { reason: "report_failed" } };
      if (status !== "completed") {
        await ctx.saveCheckpoint({ ...ctx.checkpoint, phase, reportUrl, polls });
        return { state: "submitted_external", runAfterMs: pollMs };
      }
      phase = "analyze";
      await ctx.saveCheckpoint({ ...ctx.checkpoint, phase, reportUrl, polls });
    }
    // Analyze
    const policies = (ctx.job.input.policies as Record<string, unknown>[] | undefined) ?? STANDARD_POLICIES;
    const analyses: Record<string, unknown>[] = [];
    for (const policy of policies.slice(0, 5)) {
      const r = await clients.ps.run(
        "sp-version-report-analyze",
        { ...base, policy },
        { signal: ctx.signal, timeoutMs: 3_600_000 },
      );
      if (r.outcome !== "ok") {
        await ctx.event("warn", "Report analysis failed for one policy.", { policy, outcome: r.outcome });
        continue;
      }
      analyses.push(((r.result?.data as Record<string, unknown>)?.analysis as Record<string, unknown>) ?? {});
    }
    await ctx.step(3, "analyze", "Analyze report", {
      state: analyses.length ? "succeeded" : "failed",
      detail: { analyses: analyses.length },
    });
    if (!analyses.length) return { state: "failed", error: { reason: "analysis_failed" } };
    const snapshotId = await beginSnapshot(
      ctx.workspace.id,
      connection.id,
      "sharepoint.version_analysis",
      ctx.job.id,
    );
    const externalId = `${siteUrl}|${libraryId ?? ""}`;
    await upsertItems(snapshotId, ctx.workspace.id, connection.id, "sharepoint.version_analysis", [
      {
        externalId,
        data: {
          siteUrl,
          libraryId,
          reportUrl,
          analyzedAt: new Date().toISOString(),
          analyses,
          isEstimate: true,
        },
      },
    ]);
    await finishSnapshot(snapshotId, { status: "complete", itemCount: 1, scopePrefixes: [externalId] });
    return { state: "succeeded", result: { siteUrl, reportUrl, analyses: analyses.length } };
  },
});
