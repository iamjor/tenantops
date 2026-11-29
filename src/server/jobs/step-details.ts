/**
 * Safe projection of job step details for the UI, the job API and live updates.
 *
 * Step details are written by handlers and may contain anything a handler chose to store. Only
 * allowlisted, typed fields leave the server: numbers, booleans and values from closed sets.
 * Free text (provider messages, error bodies), URLs, paths, tokens and arbitrary nested objects
 * are dropped. Lists are reduced to counts.
 */

/** Numeric progress counters shown inline on a step (unchanged from earlier releases). */
export const STEP_COUNTERS = [
  "filesProcessed",
  "versionsProcessed",
  "versionsDeleted",
  "versionsFailed",
  "storageReleasedInBytes",
  "items",
  "polls",
] as const;

const OUTCOMES = ["complete", "partial", "skipped", "deferred", "failed"] as const;
export type StepOutcome = (typeof OUTCOMES)[number];

const REASONS = new Set([
  "prerequisite_missing",
  "prerequisite_incomplete",
  "run_budget",
  "retry_after",
  "transient_failures",
  "authorization_failed",
  "unsuccessful_targets",
  "target_limit",
  "capped",
  "continuation_limit_reached",
  "cancel_requested",
  "report_identity_incomplete",
  "experimental_not_enabled",
  "enrichment_incomplete",
  "optional_provider_not_configured",
  "scope_invalid",
  "incomplete",
]);

const FAILURE_CATEGORIES = new Set([
  "unauthorized",
  "forbidden",
  "not_found",
  "throttled",
  "service_unavailable",
  "service_error",
  "network",
  "request_invalid",
  "rejected",
  "invalid_count",
  "malformed_response",
]);

const CAPABILITY_STATES = new Set([
  "not_configured",
  "available",
  "missing_consent",
  "insufficient_role_or_scope",
  "not_licensed",
  "unsupported",
  "temporarily_unavailable",
  "unknown",
  "stale",
]);

const FAILURE_KINDS = new Set(["graph", "powershell", "unexpected"]);
const PS_OUTCOMES = new Set([
  "ok",
  "partial",
  "validation",
  "auth",
  "throttled",
  "remote",
  "uncertain",
  "unexpected",
  "timeout",
  "cancelled",
  "output_limit",
]);
const SCOPES = new Set(["selected_devices", "selected_sites"]);

/**
 * PowerShell failure categories from Get-TenantOpsSafeError (scripts/powershell/lib/
 * TenantOps.Common.psm1) plus the runner-side "no_result". "unknown" means the evidence was not
 * sufficient to say more; no category names a specific missing permission.
 */
const PS_CATEGORIES = new Set([
  "configuration",
  "certificate",
  "token_acquisition",
  "service_authorization",
  "cmdlet_unavailable",
  "module_unavailable",
  "platform_unsupported",
  "throttled",
  "timeout",
  "service_error",
  "no_result",
  "unknown",
]);
const PS_STAGES = new Set(["input", "certificate", "connect", "read"]);

/** Numeric coverage fields that may be shown. */
const COVERAGE_NUMBERS = [
  "managedDevices",
  "eligible",
  "targets",
  "succeeded",
  "pending",
  "unsuccessful",
  "policiesTruncated",
  "settingsTruncated",
  "truncatedAt",
  "ownerLookupFailures",
  "rowsRead",
  "recordsEmitted",
  "unidentifiedRows",
  "duplicateRows",
  "ambiguousRows",
  "concealedUrlRows",
  "sites",
  "sitesListed",
  "sitesUnsuccessful",
  "rejectedSites",
  "drives",
  "drivesComplete",
  "drivesUnsuccessful",
  "drivesTruncatedSites",
  "filesDiscovered",
  "versionsTruncated",
  "sitesEmpty",
  "sitesInaccessible",
  "sitesUnsupported",
  "sitesFailed",
  "itemsRead",
  "recycleTruncatedSites",
  "budgetFiles",
  "budgetVersionPages",
  "groupsListed",
  "ownersRead",
  "ownersTruncated",
  "ownersUnreadable",
  "memberCountsRead",
  "memberCountsUnreadable",
  "ownersNotAttempted",
  "memberCountsNotAttempted",
  "missingHeaderRows",
  "blankIdRows",
  "placeholderIdRows",
  "invalidIdRows",
  "guidIdRows",
  "opaqueIdRows",
  "placeholderNilGuidRows",
  "placeholderZeroRows",
  "placeholderTokenRows",
  "reportRowsStored",
] as const;
const SHAPES = new Set(["guid_shape", "digits", "hex", "alphanumeric", "other", "empty"]);
const LENGTHS = new Set(["0", "1-8", "9-36", "37-64", "65+"]);
const DISTINCT = new Set(["none", "1", "2-10", "11-100", "101+"]);

/** Counts keyed by a closed set; anything else is dropped. */
function closedCounts(v: unknown, keys: Set<string>): Record<string, number> | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const out: Record<string, number> = {};
  for (const [k, c] of Object.entries(v as Record<string, unknown>))
    if (keys.has(k) && typeof c === "number" && Number.isFinite(c) && c > 0) out[k] = Math.round(c);
  return Object.keys(out).length ? out : undefined;
}
const COVERAGE_FLAGS = [
  "parentScanTruncated",
  "truncated",
  "concealedNames",
  "concealedUrls",
  "filesCapped",
  "idHeaderFound",
] as const;

const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.round(v) : undefined;
const CODE = /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/;

function categoryCounts(v: unknown): Record<string, number> | undefined {
  if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
  const out: Record<string, number> = {};
  for (const [k, c] of Object.entries(v as Record<string, unknown>).slice(0, 20)) {
    const n = num(c);
    if (n === undefined || n <= 0) continue;
    const key = FAILURE_CATEGORIES.has(k) ? k : "other";
    out[key] = (out[key] ?? 0) + n;
  }
  return Object.keys(out).length ? out : undefined;
}

export type SafeCoverage = Partial<Record<(typeof COVERAGE_NUMBERS)[number], number>> &
  Partial<Record<(typeof COVERAGE_FLAGS)[number], boolean>> & {
    scope?: string;
    prerequisite?: string;
    prerequisiteStatus?: string;
    failedSites?: number;
    stageCoverage?: string;
    rejectedShapes?: Record<string, number>;
    rejectedLengths?: Record<string, number>;
    rejectedDistinct?: string;
    ownerFailureCategories?: Record<string, number>;
    memberCountFailureCategories?: Record<string, number>;
    ownersStoppedCategory?: string;
    memberCountsStoppedCategory?: string;
    failureCategories?: Record<string, number>;
    pendingCategories?: Record<string, number>;
  };

/** Allowlisted coverage. Site lists become counts; unknown keys are dropped. */
export function safeCoverage(c: unknown): SafeCoverage | undefined {
  if (!c || typeof c !== "object" || Array.isArray(c)) return undefined;
  const v = c as Record<string, unknown>;
  const out: SafeCoverage = {};
  for (const k of COVERAGE_NUMBERS) {
    const n = num(v[k]);
    if (n !== undefined) out[k] = n;
  }
  for (const k of COVERAGE_FLAGS) if (typeof v[k] === "boolean") out[k] = v[k] as boolean;
  if (typeof v.scope === "string" && SCOPES.has(v.scope)) out.scope = v.scope;
  if (v.prerequisite === "intune.managed_devices") out.prerequisite = v.prerequisite;
  if (
    typeof v.prerequisiteStatus === "string" &&
    /^(missing|running|partial|failed|cancelled)$/.test(v.prerequisiteStatus)
  )
    out.prerequisiteStatus = v.prerequisiteStatus;
  if (Array.isArray(v.failedSites)) out.failedSites = v.failedSites.length;
  if (v.stageCoverage === "not_reported") out.stageCoverage = v.stageCoverage;
  const shapes = closedCounts(v.rejectedShapes, SHAPES);
  if (shapes) out.rejectedShapes = shapes;
  const lengths = closedCounts(v.rejectedLengths, LENGTHS);
  if (lengths) out.rejectedLengths = lengths;
  if (
    typeof v.rejectedDistinct === "string" &&
    DISTINCT.has(v.rejectedDistinct) &&
    v.rejectedDistinct !== "none"
  )
    out.rejectedDistinct = v.rejectedDistinct;
  const oc = categoryCounts(v.ownerFailureCategories);
  if (oc) out.ownerFailureCategories = oc;
  const mc = categoryCounts(v.memberCountFailureCategories);
  if (mc) out.memberCountFailureCategories = mc;
  for (const k of ["ownersStoppedCategory", "memberCountsStoppedCategory"] as const)
    if (typeof v[k] === "string")
      out[k] = FAILURE_CATEGORIES.has(v[k] as string) ? (v[k] as string) : "other";
  const fc = categoryCounts(v.failureCategories);
  if (fc) out.failureCategories = fc;
  const pc = categoryCounts(v.pendingCategories);
  if (pc) out.pendingCategories = pc;
  return Object.keys(out).length ? out : undefined;
}

export type StepDiagnostics = {
  outcome?: StepOutcome;
  items?: number;
  reason?: string;
  coverage?: SafeCoverage;
  failure?: {
    kind?: string;
    httpStatus?: number;
    code?: string;
    capabilityState?: string;
    outcome?: string;
    category?: string;
    stage?: string;
    aadsts?: string;
    exitCode?: number;
  };
  retry?: { throttled?: number; maxWaitSeconds?: number };
  continuation?: { reason?: string; notBefore?: string };
};

/** Diagnostics for one step, or undefined when there is nothing useful to show. */
export function stepDiagnostics(detail: unknown): StepDiagnostics | undefined {
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return undefined;
  const d = detail as Record<string, unknown>;
  const out: StepDiagnostics = {};
  if (typeof d.status === "string" && (OUTCOMES as readonly string[]).includes(d.status))
    out.outcome = d.status as StepOutcome;
  const items = num(d.items);
  if (items !== undefined && out.outcome) out.items = items;
  if (typeof d.reason === "string") out.reason = REASONS.has(d.reason) ? d.reason : "incomplete";
  const cov = safeCoverage(d.coverage);
  if (cov) out.coverage = cov;
  if (typeof d.kind === "string" && FAILURE_KINDS.has(d.kind)) {
    const f: NonNullable<StepDiagnostics["failure"]> = { kind: d.kind };
    const hs = num(d.httpStatus);
    if (hs !== undefined && hs < 600) f.httpStatus = hs;
    if (typeof d.code === "string" && CODE.test(d.code)) f.code = d.code;
    if (typeof d.capabilityState === "string" && CAPABILITY_STATES.has(d.capabilityState))
      f.capabilityState = d.capabilityState;
    if (typeof d.outcome === "string" && PS_OUTCOMES.has(d.outcome)) f.outcome = d.outcome;
    if (d.kind === "powershell") {
      if (typeof d.category === "string") f.category = PS_CATEGORIES.has(d.category) ? d.category : "unknown";
      if (typeof d.stage === "string" && PS_STAGES.has(d.stage)) f.stage = d.stage;
      if (typeof d.aadsts === "string" && /^\d{5,7}$/.test(d.aadsts)) f.aadsts = d.aadsts;
      if (
        typeof d.exitCode === "number" &&
        Number.isInteger(d.exitCode) &&
        d.exitCode >= -1 &&
        d.exitCode < 256
      )
        f.exitCode = d.exitCode;
    }
    out.failure = f;
  }
  if (d.retry && typeof d.retry === "object") {
    const r = d.retry as Record<string, unknown>;
    const throttled = num(r.throttled);
    const maxWaitSeconds = num(r.maxWaitSeconds);
    if (throttled) out.retry = { throttled, ...(maxWaitSeconds !== undefined ? { maxWaitSeconds } : {}) };
  }
  if (d.continuation && typeof d.continuation === "object") {
    const c = d.continuation as Record<string, unknown>;
    const cont: NonNullable<StepDiagnostics["continuation"]> = {};
    if (typeof c.reason === "string") cont.reason = REASONS.has(c.reason) ? c.reason : "incomplete";
    if (typeof c.notBefore === "string" && !Number.isNaN(Date.parse(c.notBefore)) && c.notBefore.length <= 40)
      cont.notBefore = new Date(c.notBefore).toISOString();
    if (Object.keys(cont).length) out.continuation = cont;
  }
  return Object.keys(out).length ? out : undefined;
}

/**
 * Presentation state. "partial" and "deferred" are derived only from stored evidence
 * (detail.status), never from an item count, so historical failures stay "failed".
 */
export function displayStepState(state: string, detail: unknown): string {
  const status =
    detail && typeof detail === "object" ? (detail as Record<string, unknown>).status : undefined;
  if (state === "failed" && status === "partial") return "partial";
  if (state === "pending" && status === "deferred") return "deferred";
  return state;
}

/** Only numeric counters from the raw detail. */
export function stepCounters(detail: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!detail || typeof detail !== "object") return out;
  for (const k of STEP_COUNTERS) {
    const v = (detail as Record<string, unknown>)[k];
    if (typeof v === "number" && Number.isFinite(v)) out[k] = v;
  }
  return out;
}
