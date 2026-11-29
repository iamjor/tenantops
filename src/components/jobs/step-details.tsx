"use client";
import * as React from "react";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/components/providers";
import { useFormat } from "@/components/format";

/** Mirrors the server's safe projection (src/server/jobs/step-details.ts). */
export type StepDiagnostics = {
  outcome?: "complete" | "partial" | "skipped" | "deferred" | "failed";
  items?: number;
  reason?: string;
  coverage?: {
    scope?: string;
    managedDevices?: number;
    eligible?: number;
    targets?: number;
    succeeded?: number;
    pending?: number;
    unsuccessful?: number;
    policiesTruncated?: number;
    settingsTruncated?: number;
    truncatedAt?: number;
    parentScanTruncated?: boolean;
    truncated?: boolean;
    prerequisite?: string;
    prerequisiteStatus?: string;
    failedSites?: number;
    rowsRead?: number;
    recordsEmitted?: number;
    unidentifiedRows?: number;
    duplicateRows?: number;
    ambiguousRows?: number;
    concealedUrlRows?: number;
    sites?: number;
    sitesListed?: number;
    sitesUnsuccessful?: number;
    drives?: number;
    drivesComplete?: number;
    drivesUnsuccessful?: number;
    drivesTruncatedSites?: number;
    filesDiscovered?: number;
    filesCapped?: boolean;
    versionsTruncated?: number;
    sitesEmpty?: number;
    sitesInaccessible?: number;
    sitesUnsupported?: number;
    sitesFailed?: number;
    itemsRead?: number;
    stageCoverage?: string;
    budgetFiles?: number;
    budgetVersionPages?: number;
    groupsListed?: number;
    ownersRead?: number;
    ownersTruncated?: number;
    ownersUnreadable?: number;
    memberCountsRead?: number;
    memberCountsUnreadable?: number;
    ownersNotAttempted?: number;
    memberCountsNotAttempted?: number;
    ownerFailureCategories?: Record<string, number>;
    memberCountFailureCategories?: Record<string, number>;
    ownersStoppedCategory?: string;
    memberCountsStoppedCategory?: string;
    missingHeaderRows?: number;
    blankIdRows?: number;
    placeholderIdRows?: number;
    invalidIdRows?: number;
    guidIdRows?: number;
    opaqueIdRows?: number;
    idHeaderFound?: boolean;
    placeholderNilGuidRows?: number;
    placeholderZeroRows?: number;
    placeholderTokenRows?: number;
    reportRowsStored?: number;
    rejectedShapes?: Record<string, number>;
    rejectedLengths?: Record<string, number>;
    rejectedDistinct?: string;
    failureCategories?: Record<string, number>;
    pendingCategories?: Record<string, number>;
  };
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

/**
 * Expandable step details: a readable summary first, then bounded technical fields and a
 * copy-safe diagnostic block. Native details/summary keeps it keyboard and screen-reader
 * accessible. Renders nothing when there is nothing useful to show.
 */
export function StepDetails({
  stepKey,
  attempts,
  correlationId,
  diagnostics,
}: {
  stepKey: string;
  attempts: number;
  correlationId: string;
  diagnostics: StepDiagnostics | null | undefined;
}) {
  const { t, tx, announce } = useI18n();
  const fmt = useFormat();
  const d = diagnostics;
  if (!d || !(d.outcome || d.failure || d.coverage || d.continuation)) return null;
  const c = d.coverage ?? {};
  const cats = (m?: Record<string, number>) =>
    m && Object.keys(m).length
      ? Object.entries(m)
          .map(([k, n]) => `${tx(`jobs.cat.${k}`)}: ${fmt.num(n)}`)
          .join(", ")
      : null;
  const rows: [string, React.ReactNode][] = [];
  if (d.outcome) rows.push([t("jobs.diag.outcome"), tx(`jobs.outcome.${d.outcome}`)]);
  if (d.items !== undefined) rows.push([t("jobs.diag.items"), fmt.num(d.items)]);
  if (d.reason) rows.push([t("jobs.diag.reason"), tx(`jobs.reason.${d.reason}`)]);
  if (c.scope === "selected_devices" && c.eligible !== undefined)
    rows.push([
      t("jobs.diag.scope"),
      t("jobs.diag.scopeValue", { eligible: fmt.num(c.eligible), total: fmt.num(c.managedDevices ?? 0) }),
    ]);
  const deep = c.scope === "selected_sites";
  if (deep && c.drives !== undefined) {
    rows.push([
      t("jobs.diag.deepSites"),
      t("jobs.diag.deepSitesValue", {
        listed: fmt.num(c.sitesListed ?? 0),
        sites: fmt.num(c.sites ?? 0),
        unsuccessful: fmt.num(c.sitesUnsuccessful ?? 0),
      }),
    ]);
    rows.push([
      t("jobs.diag.deepDrives"),
      t("jobs.diag.deepDrivesValue", {
        complete: fmt.num(c.drivesComplete ?? 0),
        drives: fmt.num(c.drives),
        unsuccessful: fmt.num(c.drivesUnsuccessful ?? 0),
        truncated: fmt.num(c.drivesTruncatedSites ?? 0),
      }),
    ]);
    rows.push([
      t("jobs.diag.deepFiles"),
      t("jobs.diag.deepFilesValue", {
        files: fmt.num(c.filesDiscovered ?? 0),
        versions: fmt.num(c.succeeded ?? 0),
        truncated: fmt.num(c.versionsTruncated ?? 0),
      }),
    ]);
  }
  if (deep && c.stageCoverage) {
    rows.push([
      t("jobs.diag.recycleSites"),
      t("jobs.diag.recycleSitesValue", {
        listed: fmt.num(c.sitesListed ?? 0),
        empty: fmt.num(c.sitesEmpty ?? 0),
        inaccessible: fmt.num(c.sitesInaccessible ?? 0),
        unsupported: fmt.num(c.sitesUnsupported ?? 0),
        failed: fmt.num(c.sitesFailed ?? 0),
      }),
    ]);
    rows.push([t("jobs.diag.stageCoverage"), t("jobs.diag.stageNotReported")]);
  }
  if (c.targets !== undefined && !deep)
    rows.push([
      t("jobs.diag.targets"),
      t("jobs.diag.targetsValue", {
        succeeded: fmt.num(c.succeeded ?? 0),
        pending: fmt.num(c.pending ?? 0),
        unsuccessful: fmt.num(c.unsuccessful ?? 0),
        targets: fmt.num(c.targets),
      }),
    ]);
  const caps: string[] = [];
  if (c.filesCapped) caps.push(t("jobs.diag.filesCapped"));
  else if (c.truncatedAt !== undefined) caps.push(t("jobs.diag.truncatedAt", { n: fmt.num(c.truncatedAt) }));
  if (c.parentScanTruncated || c.truncated) caps.push(t("jobs.diag.truncated"));
  if (c.policiesTruncated || c.settingsTruncated)
    caps.push(
      t("jobs.diag.capped", {
        policies: fmt.num(c.policiesTruncated ?? 0),
        settings: fmt.num(c.settingsTruncated ?? 0),
      }),
    );
  if (caps.length) rows.push([t("jobs.diag.truncation"), caps.join("; ")]);
  if (c.prerequisite)
    rows.push([
      t("jobs.diag.prerequisite"),
      `${c.prerequisite}: ${tx(`jobs.prereq.${c.prerequisiteStatus ?? "missing"}`)}`,
    ]);
  if (c.failedSites) rows.push([t("jobs.diag.failedSites"), fmt.num(c.failedSites)]);
  if (c.rowsRead !== undefined)
    rows.push([
      t("jobs.diag.reportRows"),
      t("jobs.diag.reportRowsValue", {
        read: fmt.num(c.rowsRead),
        stored: fmt.num(c.recordsEmitted ?? 0),
        unidentified: fmt.num(c.unidentifiedRows ?? 0),
        duplicate: fmt.num(c.duplicateRows ?? 0),
        ambiguous: fmt.num(c.ambiguousRows ?? 0),
      }),
    ]);
  if (c.concealedUrlRows) rows.push([t("jobs.diag.concealedUrls"), fmt.num(c.concealedUrlRows)]);
  if (c.guidIdRows !== undefined || c.missingHeaderRows !== undefined)
    rows.push([
      t("jobs.diag.reportIds"),
      t("jobs.diag.reportIdsValue", {
        guid: fmt.num(c.guidIdRows ?? 0),
        opaque: fmt.num(c.opaqueIdRows ?? 0),
        header: fmt.num(c.missingHeaderRows ?? 0),
        blank: fmt.num(c.blankIdRows ?? 0),
        placeholder: fmt.num(c.placeholderIdRows ?? 0),
        invalid: fmt.num(c.invalidIdRows ?? 0),
      }),
    ]);
  if (c.placeholderIdRows)
    rows.push([
      t("jobs.diag.placeholders"),
      t("jobs.diag.placeholdersValue", {
        nil: fmt.num(c.placeholderNilGuidRows ?? 0),
        zero: fmt.num(c.placeholderZeroRows ?? 0),
        token: fmt.num(c.placeholderTokenRows ?? 0),
      }),
    ]);
  const bucket = (m: Record<string, number> | undefined, prefix: string) =>
    m && Object.keys(m).length
      ? Object.entries(m)
          .map(([k, n]) => `${tx(`${prefix}.${k}`)}: ${fmt.num(n)}`)
          .join(", ")
      : null;
  const shapes = bucket(c.rejectedShapes, "jobs.shape");
  if (shapes) rows.push([t("jobs.diag.rejectedShapes"), shapes]);
  const lengths = bucket(c.rejectedLengths, "jobs.len");
  if (lengths) rows.push([t("jobs.diag.rejectedLengths"), lengths]);
  if (c.rejectedDistinct)
    rows.push([t("jobs.diag.rejectedDistinct"), tx(`jobs.distinct.${c.rejectedDistinct}`)]);
  if (c.reportRowsStored) rows.push([t("jobs.diag.reportRowsStored"), fmt.num(c.reportRowsStored)]);
  if (c.idHeaderFound === false) rows.push([t("jobs.diag.reportIdHeader"), t("jobs.diag.idHeaderMissing")]);
  if (c.groupsListed !== undefined) {
    rows.push([
      t("jobs.diag.groups"),
      t("jobs.diag.groupsValue", {
        listed: fmt.num(c.groupsListed),
        owners: fmt.num(c.ownersRead ?? 0),
        ownersTruncated: fmt.num(c.ownersTruncated ?? 0),
        ownersFailed: fmt.num(c.ownersUnreadable ?? 0),
        counts: fmt.num(c.memberCountsRead ?? 0),
        countsFailed: fmt.num(c.memberCountsUnreadable ?? 0),
        ownersSkipped: fmt.num(c.ownersNotAttempted ?? 0),
        countsSkipped: fmt.num(c.memberCountsNotAttempted ?? 0),
      }),
    ]);
    const oc = cats(c.ownerFailureCategories);
    if (oc) rows.push([t("jobs.diag.ownerFailures"), oc]);
    const mc = cats(c.memberCountFailureCategories);
    if (mc) rows.push([t("jobs.diag.countFailures"), mc]);
    if (c.ownersStoppedCategory)
      rows.push([
        t("jobs.diag.opOwners"),
        t("jobs.diag.opStopped", {
          op: t("jobs.diag.opOwners"),
          cat: tx(`jobs.cat.${c.ownersStoppedCategory}`),
        }),
      ]);
    if (c.memberCountsStoppedCategory)
      rows.push([
        t("jobs.diag.opCounts"),
        t("jobs.diag.opStopped", {
          op: t("jobs.diag.opCounts"),
          cat: tx(`jobs.cat.${c.memberCountsStoppedCategory}`),
        }),
      ]);
  }
  if (c.budgetFiles !== undefined)
    rows.push([
      t("jobs.diag.budget"),
      t("jobs.diag.budgetValue", {
        files: fmt.num(c.budgetFiles),
        pages: fmt.num(c.budgetVersionPages ?? 0),
      }),
    ]);
  const failedCats = cats(c.failureCategories);
  if (failedCats) rows.push([t("jobs.diag.failures"), failedCats]);
  const pendingCats = cats(c.pendingCategories);
  if (pendingCats) rows.push([t("jobs.diag.pendingFailures"), pendingCats]);
  if (d.failure?.httpStatus !== undefined)
    rows.push([t("jobs.diag.httpStatus"), String(d.failure.httpStatus)]);
  if (d.failure?.code) rows.push([t("jobs.diag.code"), <code key="c">{d.failure.code}</code>]);
  if (d.failure?.outcome) rows.push([t("jobs.diag.scriptOutcome"), d.failure.outcome]);
  if (d.failure?.category) rows.push([t("jobs.diag.category"), tx(`jobs.pscat.${d.failure.category}`)]);
  if (d.failure?.stage) rows.push([t("jobs.diag.stage"), tx(`jobs.stage.${d.failure.stage}`)]);
  if (d.failure?.aadsts) rows.push([t("jobs.diag.aadsts"), <code key="a">AADSTS{d.failure.aadsts}</code>]);
  if (d.failure?.exitCode !== undefined) rows.push([t("jobs.diag.exitCode"), String(d.failure.exitCode)]);
  if (d.failure?.capabilityState)
    rows.push([t("jobs.diag.capability"), tx(`cap.${d.failure.capabilityState}`)]);
  if (d.retry?.throttled)
    rows.push([
      t("jobs.diag.retry"),
      t("jobs.diag.retryValue", {
        n: fmt.num(d.retry.throttled),
        s: fmt.num(d.retry.maxWaitSeconds ?? 0),
      }),
    ]);
  if (d.continuation?.notBefore) rows.push([t("jobs.diag.continuation"), fmt.dt(d.continuation.notBefore)]);
  // Steps written before the execution counter fix recorded 0 for their first execution.
  rows.push([t("jobs.diag.executions"), attempts > 0 ? fmt.num(attempts) : t("jobs.diag.notRecorded")]);
  const block = JSON.stringify({ step: stepKey, correlationId, executions: attempts, ...d }, null, 2);
  const summary = d.outcome ? `jobs.diag.summary.${d.outcome}` : "jobs.diag.summary.failed";
  return (
    <details className="group mt-2 text-xs">
      <summary className="inline-flex cursor-pointer items-center gap-1 rounded text-primary underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
        {t("jobs.viewDetails")}
      </summary>
      <div className="mt-2 space-y-2 rounded-md bg-surface-muted p-3">
        <p className="text-sm">{tx(summary, { items: fmt.num(d.items ?? 0) })}</p>
        <dl className="grid gap-x-4 gap-y-1 sm:grid-cols-[auto_1fr]">
          {rows.map(([k, v]) => (
            <React.Fragment key={k}>
              <dt className="text-muted-foreground">{k}</dt>
              <dd className="min-w-0 wrap-anywhere">{v}</dd>
            </React.Fragment>
          ))}
        </dl>
        <div>
          <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
            <span className="text-muted-foreground">{t("jobs.diag.block")}</span>
            <Button
              size="sm"
              variant="ghost"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(block);
                  announce(t("jobs.diag.copied"));
                } catch {
                  announce(t("jobs.diag.copyFailed"));
                }
              }}
            >
              {t("jobs.diag.copy")}
            </Button>
          </div>
          <pre className="max-h-64 overflow-auto rounded border border-border bg-surface p-2" tabIndex={0}>
            {block}
          </pre>
        </div>
      </div>
    </details>
  );
}
