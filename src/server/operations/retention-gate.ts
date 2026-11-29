import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { db, schema } from "../db/client";
import { canonical } from "./canonical";

/**
 * Retention eligibility gate for destructive SharePoint cleanup (recycle purge and version trim).
 *
 * Cleanup is eligible only when the collected Purview evidence for the exact site:
 *   - exists and says "none_found",
 *   - reports complete coverage (both policy listings read, group connection and identity known,
 *     no adaptive scope, no incomplete distribution; see TenantOps.Exchange.psm1), and
 *   - is no older than the evidence window.
 * Everything else (missing, unknown, partial, stale, present) blocks the cleanup. The gate is
 * evaluated when the preview is created, again at approval, and again by the worker before each
 * destructive step. The preview binds the evidence digest; any change in evidence content
 * invalidates the approval even if the state is still "none_found".
 */

/** Upper bound for evidence age. The effective window is min(this, preview staleness). */
export const RETENTION_EVIDENCE_MAX_AGE_HOURS = 24;

export type RetentionBinding = {
  state: "none_found";
  digest: string;
  collectedAt: string;
  maxAgeHours: number;
};

export type RetentionGateResult =
  | { eligible: true; binding: RetentionBinding }
  | {
      eligible: false;
      reason:
        | "retention_evidence_missing"
        | "retention_or_hold_present"
        | "retention_eligibility_unknown"
        | "retention_coverage_incomplete"
        | "retention_coverage_unverified"
        | "retention_evidence_stale";
      state: string | null;
      collectedAt: string | null;
      detail: Record<string, unknown>;
    };

export function evidenceWindowHours(previewStaleHours: number): number {
  return Math.max(1, Math.min(RETENTION_EVIDENCE_MAX_AGE_HOURS, previewStaleHours));
}

export function evidenceDigest(row: { siteUrl: string; state: string; evidence: Record<string, unknown> }) {
  return createHash("sha256")
    .update(canonical({ siteUrl: row.siteUrl, state: row.state, evidence: row.evidence }))
    .digest("hex");
}

/**
 * Coverage values the gate accepts per workspace mode. The production collector reports
 * case-hold visibility and applied item-label coverage as "unverified", so live evidence never
 * passes in this release. Demo fixtures declare "verified_synthetic", accepted only in demo
 * workspaces; it is synthetic and says nothing about a real tenant.
 */
const ACCEPTED_COVERAGE: Record<"demo" | "live", ReadonlySet<string>> = {
  live: new Set(["verified"]),
  demo: new Set(["verified", "verified_synthetic"]),
};

export async function retentionGate(
  connectionId: string,
  siteUrl: string,
  opts: { previewStaleHours: number; mode: "demo" | "live"; now?: Date },
): Promise<RetentionGateResult> {
  const now = opts.now ?? new Date();
  const maxAgeHours = evidenceWindowHours(opts.previewStaleHours);
  const [ev] = await db()
    .select()
    .from(schema.retentionEvidence)
    .where(
      and(
        eq(schema.retentionEvidence.connectionId, connectionId),
        eq(schema.retentionEvidence.siteUrl, siteUrl),
      ),
    )
    .limit(1);
  if (!ev)
    return {
      eligible: false,
      reason: "retention_evidence_missing",
      state: null,
      collectedAt: null,
      detail: {},
    };
  const collectedAt = ev.collectedAt.toISOString();
  const detail = {
    policies: (ev.evidence.policies as unknown[] | undefined)?.slice(0, 20) ?? [],
    unknownReasons: (ev.evidence.unknownReasons as unknown[] | undefined)?.slice(0, 20) ?? [],
    reason: ev.evidence.reason ?? null,
    coverage: ev.evidence.coverage ?? null,
  };
  if (ev.state === "retention_or_hold_present")
    return { eligible: false, reason: "retention_or_hold_present", state: ev.state, collectedAt, detail };
  if (ev.state !== "none_found")
    return { eligible: false, reason: "retention_eligibility_unknown", state: ev.state, collectedAt, detail };
  const coverage = ev.evidence.coverage as
    { complete?: unknown; holdVisibility?: unknown; itemLabels?: unknown } | undefined;
  if (coverage?.complete !== true)
    return { eligible: false, reason: "retention_coverage_incomplete", state: ev.state, collectedAt, detail };
  const accepted = ACCEPTED_COVERAGE[opts.mode];
  if (!accepted.has(String(coverage.holdVisibility)) || !accepted.has(String(coverage.itemLabels)))
    return { eligible: false, reason: "retention_coverage_unverified", state: ev.state, collectedAt, detail };
  if (now.getTime() - ev.collectedAt.getTime() > maxAgeHours * 3_600_000)
    return {
      eligible: false,
      reason: "retention_evidence_stale",
      state: ev.state,
      collectedAt,
      detail: { ...detail, maxAgeHours },
    };
  return {
    eligible: true,
    binding: { state: "none_found", digest: evidenceDigest(ev), collectedAt, maxAgeHours },
  };
}

/**
 * Re-checks the gate against the evidence bound into a preview. Returns null when execution may
 * proceed, otherwise the blocking reason (including "retention_evidence_changed").
 */
export async function recheckRetention(
  connectionId: string,
  siteUrl: string,
  bound: unknown,
  opts: { previewStaleHours: number; mode: "demo" | "live"; now?: Date },
): Promise<{ reason: string; detail: Record<string, unknown> } | null> {
  const b = bound as Partial<RetentionBinding> | undefined;
  if (!b || b.state !== "none_found" || typeof b.digest !== "string")
    return { reason: "retention_binding_missing", detail: {} };
  const g = await retentionGate(connectionId, siteUrl, opts);
  if (!g.eligible)
    return { reason: g.reason, detail: { state: g.state, collectedAt: g.collectedAt, ...g.detail } };
  if (g.binding.digest !== b.digest)
    return { reason: "retention_evidence_changed", detail: { collectedAt: g.binding.collectedAt } };
  return null;
}
