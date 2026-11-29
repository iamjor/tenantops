import { GraphDeferredError, GraphError, parseCsv, type GraphClient } from "../graph";
import type { Collector, CollectorContext } from "./types";
import {
  normalizeReport,
  reportGuid,
  reportKey,
  reportRecords,
  reportUrl,
  type ReportIdentityResult,
} from "./report-identity";
import type { InventoryRecord } from "../../inventory/store";

/**
 * Microsoft Graph collectors. Each maps Graph objects to the minimal fields TenantOps needs.
 * Pagination resumes from a persisted @odata.nextLink checkpoint after a worker restart.
 */

const DAY = 86_400_000;

function graphOf(ctx: CollectorContext): GraphClient {
  if (!ctx.graph) throw new Error("Graph client unavailable");
  return ctx.graph;
}

async function paged(
  ctx: CollectorContext,
  path: string,
  map: (o: Record<string, unknown>) => InventoryRecord | null,
  opts: { headers?: Record<string, string>; maxItems?: number } = {},
) {
  const g = graphOf(ctx);
  const start =
    typeof ctx.checkpoint?.nextLink === "string" ? (ctx.checkpoint.nextLink as string) : undefined;
  let count = typeof ctx.checkpoint?.count === "number" ? (ctx.checkpoint.count as number) : 0;
  const max = opts.maxItems ?? 200_000;
  for await (const page of g.pages(path, { start, headers: opts.headers })) {
    const records = page.items.map(map).filter((r): r is InventoryRecord => r !== null);
    await ctx.emit(records);
    count += records.length;
    if (page.nextLink) await ctx.saveCheckpoint({ nextLink: page.nextLink, count });
    if (count >= max) {
      ctx.coverage.truncatedAt = count;
      return { status: "partial" as const };
    }
  }
  return { status: "complete" as const };
}

const s = (v: unknown) => (typeof v === "string" ? v : v == null ? null : String(v));
const n = (v: unknown) =>
  typeof v === "number" && Number.isFinite(v)
    ? v
    : typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))
      ? Number(v)
      : null;

// ------------------------------------------------------------------------------------------
// Overview and licensing
// ------------------------------------------------------------------------------------------

export const serviceHealth: Collector = (ctx) =>
  paged(ctx, "/admin/serviceAnnouncement/healthOverviews?$select=id,service,status", (o) => ({
    externalId: String(o.id),
    data: { service: s(o.service), status: s(o.status) },
  }));

export const serviceIssues: Collector = (ctx) =>
  paged(
    ctx,
    "/admin/serviceAnnouncement/issues?$filter=isResolved eq false&$select=id,title,service,status,classification,startDateTime,lastModifiedDateTime,impactDescription,feature,featureGroup",
    (o) => ({
      externalId: String(o.id),
      data: {
        title: s(o.title),
        service: s(o.service),
        status: s(o.status),
        classification: s(o.classification),
        startDateTime: s(o.startDateTime),
        lastModifiedDateTime: s(o.lastModifiedDateTime),
        impactDescription: s(o.impactDescription)?.slice(0, 1000) ?? null,
        feature: s(o.feature),
      },
    }),
  );

/**
 * Subscribed SKUs. "available" = enabled - consumed (can be negative: an anomaly that is shown,
 * not clamped). Suspended and warning units are kept separate; service plans are listed per SKU
 * and never summed across SKUs as purchased licenses.
 */
export const subscribedSkus: Collector = (ctx) =>
  paged(
    ctx,
    "/subscribedSkus?$select=skuId,skuPartNumber,capabilityStatus,appliesTo,consumedUnits,prepaidUnits,servicePlans",
    (o) => {
      const pre = (o.prepaidUnits ?? {}) as Record<string, unknown>;
      const enabled = n(pre.enabled) ?? 0;
      const consumed = n(o.consumedUnits) ?? 0;
      const plans = Array.isArray(o.servicePlans) ? (o.servicePlans as Record<string, unknown>[]) : [];
      return {
        externalId: String(o.skuId),
        data: {
          skuId: s(o.skuId),
          skuPartNumber: s(o.skuPartNumber),
          capabilityStatus: s(o.capabilityStatus),
          appliesTo: s(o.appliesTo),
          enabled,
          suspended: n(pre.suspended) ?? 0,
          warning: n(pre.warning) ?? 0,
          lockedOut: n(pre.lockedOut) ?? 0,
          consumedUnits: consumed,
          available: enabled - consumed,
          anomaly: consumed > enabled ? "consumed_exceeds_enabled" : null,
          servicePlans: plans.slice(0, 200).map((p) => ({
            servicePlanId: s(p.servicePlanId),
            servicePlanName: s(p.servicePlanName),
            provisioningStatus: s(p.provisioningStatus),
            appliesTo: s(p.appliesTo),
          })),
        },
      };
    },
  );

type LicenseState = {
  skuId?: string;
  assignedByGroup?: string | null;
  state?: string;
  error?: string;
  disabledPlans?: string[];
};

export function inactivityState(
  user: Record<string, unknown>,
  signInAvailable: boolean,
  thresholdDays: number,
  now: Date,
): string {
  if (user.accountEnabled === false) return "disabled";
  if (!signInAvailable) return "unknown";
  const act = user.signInActivity as Record<string, unknown> | undefined | null;
  if (!act) return "unknown";
  const last = s(act.lastSuccessfulSignInDateTime);
  if (!last) {
    // Never observed: distinguish brand-new accounts from long-standing ones without a recorded success.
    const created = s(user.createdDateTime);
    if (created && now.getTime() - Date.parse(created) < thresholdDays * DAY) return "new_account";
    return "never_observed";
  }
  return now.getTime() - Date.parse(last) >= thresholdDays * DAY ? "inactive" : "active";
}

export const users: Collector = async (ctx) => {
  const base =
    "id,displayName,userPrincipalName,mail,accountEnabled,userType,createdDateTime,onPremisesSyncEnabled,assignedLicenses,licenseAssignmentStates,usageLocation,externalUserState,externalUserStateChangeDateTime";
  let signIn = ctx.checkpoint?.signIn !== false;
  if (!ctx.checkpoint?.nextLink && signIn) {
    // Probe signInActivity (requires Entra ID P1/P2 and AuditLog.Read.All) before the full read.
    try {
      await graphOf(ctx).get(`/users?$select=id,signInActivity&$top=1`);
    } catch (e) {
      if (e instanceof GraphError && (e.status === 403 || e.status === 400)) {
        signIn = false;
        ctx.coverage.signInActivity = { available: false, code: e.code };
        await ctx.log("warn", "signInActivity unavailable; inactivity will be reported as unknown", {
          code: e.code,
        });
      } else throw e;
    }
  }
  if (signIn) ctx.coverage.signInActivity = { available: true };
  const select = signIn ? `${base},signInActivity` : base;
  const threshold = ctx.settings.inactiveDays;
  const result = await paged(ctx, `/users?$select=${select}&$top=${signIn ? 500 : 999}`, (o) => {
    const states = (
      Array.isArray(o.licenseAssignmentStates) ? o.licenseAssignmentStates : []
    ) as LicenseState[];
    const act = o.signInActivity as Record<string, unknown> | undefined;
    return {
      externalId: String(o.id),
      data: {
        id: s(o.id),
        displayName: s(o.displayName),
        userPrincipalName: s(o.userPrincipalName),
        mail: s(o.mail),
        accountEnabled: o.accountEnabled === true,
        userType: s(o.userType) ?? "Member",
        createdDateTime: s(o.createdDateTime),
        onPremisesSyncEnabled: o.onPremisesSyncEnabled === true,
        usageLocation: s(o.usageLocation),
        externalUserState: s(o.externalUserState),
        externalUserStateChangeDateTime: s(o.externalUserStateChangeDateTime),
        licenseCount: Array.isArray(o.assignedLicenses) ? o.assignedLicenses.length : 0,
        licenses: states.slice(0, 50).map((l) => ({
          skuId: l.skuId ?? null,
          source: l.assignedByGroup ? "group" : "direct",
          groupId: l.assignedByGroup ?? null,
          state: l.state ?? null,
          error: l.error && l.error !== "None" ? l.error : null,
          disabledPlans: (l.disabledPlans ?? []).slice(0, 50),
        })),
        signInActivity: signIn
          ? {
              lastSuccessfulSignInDateTime: s(act?.lastSuccessfulSignInDateTime),
              lastSignInDateTime: s(act?.lastSignInDateTime),
              lastNonInteractiveSignInDateTime: s(act?.lastNonInteractiveSignInDateTime),
            }
          : null,
        inactivityState: inactivityState(o, signIn, threshold, ctx.now),
      },
    };
  });
  await ctx.saveCheckpoint({ signIn });
  return result;
};

/** Microsoft Entra keeps deleted users recoverable for 30 days; the purge time itself is not exposed. */
export const ENTRA_RECOVERY_DAYS = 30;

export const deletedUsers: Collector = (ctx) =>
  paged(
    ctx,
    "/directory/deletedItems/microsoft.graph.user?$select=id,displayName,userPrincipalName,deletedDateTime,userType&$top=999",
    (o) => {
      const deleted = s(o.deletedDateTime);
      const est = deleted ? new Date(Date.parse(deleted) + ENTRA_RECOVERY_DAYS * DAY).toISOString() : null;
      return {
        externalId: String(o.id),
        data: {
          id: s(o.id),
          displayName: s(o.displayName),
          userPrincipalName: s(o.userPrincipalName),
          userType: s(o.userType),
          deletedDateTime: deleted,
          estimatedRecoveryEndsAt: est,
        },
      };
    },
  );

async function report(ctx: CollectorContext, path: string): Promise<Record<string, string>[]> {
  const body = await graphOf(ctx).get<string | Record<string, unknown>>(path);
  const text = typeof body === "string" ? body : "";
  return parseCsv(text, 200_000);
}

const intOf = (v: string | undefined) => {
  const x = Number(v);
  return Number.isFinite(x) ? x : null;
};

export const officeActivations: Collector = async (ctx) => {
  const n = normalizeReport(
    await report(ctx, "/reports/getOffice365ActivationsUserDetail"),
    "User Principal Name",
  );
  const c = n.col;
  // A concealed user principal name is a per-user placeholder; a blank one is not an identity.
  const r = reportRecords(
    n.rows,
    (row) => {
      const k = reportKey(c(row, "User Principal Name"));
      const product = (c(row, "Product Type") ?? "").trim();
      if ("reject" in k) return k;
      if (!product) return { reject: "blank" };
      // Same key format as earlier releases (lower-case principal name and product).
      return { key: `${k.key.replace(/^opaque:/, "").toLowerCase()}|${product}`, format: k.format };
    },
    (row) => ({
      userPrincipalName: c(row, "User Principal Name") || null,
      displayName: c(row, "Display Name") || null,
      productType: c(row, "Product Type") || null,
      lastActivatedDate: c(row, "Last Activated Date") || null,
      windows: intOf(c(row, "Windows")),
      mac: intOf(c(row, "Mac")),
      windows10Mobile: intOf(c(row, "Windows 10 Mobile")),
      ios: intOf(c(row, "iOS")),
      android: intOf(c(row, "Android")),
      sharedComputer: intOf(c(row, "Activated On Shared Computer")),
      reportRefreshDate: c(row, "Report Refresh Date") || null,
    }),
  );
  ctx.coverage.concealedNames =
    r.records.length > 0 &&
    r.records.every((x) => /^[0-9A-F]{32}$/i.test(String(x.data.userPrincipalName ?? "")));
  return emitReport(ctx, r);
};

/** Records report identity counts and returns partial when rows could not be represented. */
async function emitReport(ctx: CollectorContext, r: ReportIdentityResult) {
  Object.assign(ctx.coverage, r.counts);
  await ctx.emit(r.records);
  // Rows without a usable or unique key: kept for this snapshot only, outside entity inventory.
  if (ctx.snapshotId) {
    const { replaceReportRows } = await import("../../inventory/store");
    await replaceReportRows(
      ctx.snapshotId,
      ctx.connection.workspaceId,
      ctx.connection.id,
      ctx.source,
      r.anonymous,
    );
    ctx.coverage.reportRowsStored = r.anonymous.length;
  }
  return r.complete
    ? { status: "complete" as const }
    : { status: "partial" as const, reason: "report_identity_incomplete" };
}

// ------------------------------------------------------------------------------------------
// SharePoint (Graph)
// ------------------------------------------------------------------------------------------

export const sharepointSites: Collector = (ctx) =>
  paged(
    ctx,
    "/sites/getAllSites?$select=id,webUrl,displayName,createdDateTime,lastModifiedDateTime,isPersonalSite,siteCollection,sharepointIds&$top=999",
    (o) => {
      if (o.isPersonalSite === true) return null; // OneDrive is opt-in and excluded from cleanup scope
      const ids = (o.sharepointIds ?? {}) as Record<string, unknown>;
      return {
        externalId: String(o.webUrl ?? o.id),
        data: {
          id: s(o.id),
          webUrl: s(o.webUrl),
          displayName: s(o.displayName),
          createdDateTime: s(o.createdDateTime),
          lastModifiedDateTime: s(o.lastModifiedDateTime),
          // Site collection GUID. Microsoft maps usage report "Site Id" to sharepointIds.siteId
          // (Learn: "Use PowerShell to resolve site URLs in reports").
          siteCollectionId: reportGuid(typeof ids.siteId === "string" ? ids.siteId : null),
        },
      };
    },
  );

/**
 * Site usage report. Keyed by the site collection GUID ("Site Id"). "Site URL" is blank or a
 * placeholder when the report privacy setting conceals it; it is stored only when it is a real
 * https URL and is never used as identity, decoded or reconstructed.
 */
export const sharepointSiteUsage: Collector = async (ctx) => {
  const n = normalizeReport(
    await report(ctx, "/reports/getSharePointSiteUsageDetail(period='D7')"),
    "Site Id",
  );
  const c = n.col;
  const r = reportRecords(
    n.rows,
    (row) => reportKey(c(row, "Site Id")),
    (row) => {
      const url = reportUrl(c(row, "Site URL"));
      const k = reportKey(c(row, "Site Id"));
      return {
        // Only a GUID is a site collection id that can be joined to Graph sites.
        siteId: "key" in k && k.format === "guid" ? k.key : null,
        reportKeyFormat: "key" in k ? k.format : null,
        siteUrl: url,
        urlConcealed: url === null,
        isDeleted: (c(row, "Is Deleted") ?? "").toLowerCase() === "true",
        lastActivityDate: c(row, "Last Activity Date") || null,
        fileCount: intOf(c(row, "File Count")),
        activeFileCount: intOf(c(row, "Active File Count")),
        storageUsedBytes: intOf(c(row, "Storage Used (Byte)")),
        storageAllocatedBytes: intOf(c(row, "Storage Allocated (Byte)")),
        rootWebTemplate: c(row, "Root Web Template") || null,
        reportRefreshDate: c(row, "Report Refresh Date") || null,
      };
    },
  );
  ctx.coverage.idHeaderFound = n.hasId;
  const concealed = r.records.filter((x) => x.data.urlConcealed === true).length;
  ctx.coverage.concealedUrlRows = concealed;
  ctx.coverage.concealedUrls = r.records.length > 0 && concealed === r.records.length;
  return emitReport(ctx, r);
};

// ------------------------------------------------------------------------------------------
// Intune
// ------------------------------------------------------------------------------------------

export const managedDevices: Collector = (ctx) =>
  paged(
    ctx,
    "/deviceManagement/managedDevices?$select=id,deviceName,operatingSystem,osVersion,complianceState,lastSyncDateTime,managementState,managedDeviceOwnerType,userPrincipalName,userId,enrolledDateTime,model,manufacturer,azureADDeviceId,deviceEnrollmentType&$top=999",
    (o) => ({
      externalId: String(o.id),
      data: {
        id: s(o.id),
        deviceName: s(o.deviceName),
        operatingSystem: s(o.operatingSystem),
        osVersion: s(o.osVersion),
        // Intune values: unknown, compliant, noncompliant, conflict, error, inGracePeriod, configManager.
        complianceState: s(o.complianceState) ?? "unknown",
        lastSyncDateTime: s(o.lastSyncDateTime),
        managementState: s(o.managementState),
        ownerType: s(o.managedDeviceOwnerType),
        userPrincipalName: s(o.userPrincipalName),
        userId: s(o.userId),
        enrolledDateTime: s(o.enrolledDateTime),
        model: s(o.model),
        manufacturer: s(o.manufacturer),
        enrollmentType: s(o.deviceEnrollmentType),
      },
    }),
  );

/**
 * Per-policy compliance states, collected as an investigation of selected devices: those whose
 * last managed-device inventory reported noncompliant, error, conflict or inGracePeriod. It is
 * not a lookup for every managed device. Limits are explicit and reported in coverage.
 */
export const POLICY_STATE_LIMITS = {
  maxTargets: 300,
  concurrency: 3,
  /** Wall-clock budget per execution; remaining targets continue in a later execution. */
  runBudgetMs: 4 * 60_000,
  maxPagesPerDevice: 5,
  maxPolicies: 50,
  maxSettings: 30,
  /** Executions in which a target may fail transiently before it is recorded as unsuccessful. */
  transientAttemptsPerTarget: 3,
  /** Stop early when this many targets fail with 401/403 before any target succeeded. */
  authStopAfter: 3,
  parentScanLimit: 5000,
  /** Earliest continuation after transient failures without a server-requested wait. */
  transientRetryMs: 60_000,
} as const;

const POLICY_TARGET_STATES = ["noncompliant", "error", "conflict", "inGracePeriod"];

/** Safe, bounded failure category for one target. Never contains a message or URL. */
export function policyFailureCategory(e: GraphError): string {
  if (e.code === "malformed_response") return "malformed_response";
  if (e.status === 401) return "unauthorized";
  if (e.status === 403) return "forbidden";
  if (e.status === 404) return "not_found";
  if (e.status === 429) return "throttled";
  if (e.status === 503 || e.status === 504) return "service_unavailable";
  if (e.status >= 500) return "service_error";
  if (e.status === 0) return e.code === "network_error" ? "network" : "request_invalid";
  return "rejected";
}
const TRANSIENT = new Set(["throttled", "service_unavailable", "service_error", "network"]);

type PolicyCp = {
  v: 2;
  targets: string[];
  parentCount: number;
  eligible: number;
  parentScanTruncated: boolean;
  ok: string[];
  unsuccessful: Record<string, string>;
  transient: Record<string, number>;
  lastError: Record<string, string>;
  policiesTruncated: string[];
  settingsTruncated: string[];
};

export const devicePolicyStates: Collector = async (ctx) => {
  const { currentItems, itemsByIds, latestSnapshot } = await import("../../inventory/store");
  const L = POLICY_STATE_LIMITS;
  const g = graphOf(ctx);
  const prior = ctx.checkpoint?.v === 2 ? (ctx.checkpoint as unknown as PolicyCp) : null;
  let cp: PolicyCp;
  if (prior) cp = prior;
  else {
    // The target list comes from the managed-device inventory. Without a current, complete parent
    // inventory a zero-policy result would look healthy, so nothing is collected.
    const parent = await latestSnapshot(ctx.connection.id, "intune.managed_devices");
    if (!parent || parent.status !== "complete") {
      ctx.coverage.prerequisite = "intune.managed_devices";
      ctx.coverage.prerequisiteStatus = parent?.status ?? "missing";
      return {
        status: "partial",
        outcome: "skipped",
        reason: parent ? "prerequisite_incomplete" : "prerequisite_missing",
      };
    }
    const all = await currentItems(ctx.connection.id, "intune.managed_devices", L.parentScanLimit + 1);
    const parentScanTruncated = all.length > L.parentScanLimit;
    const eligible = all
      .slice(0, L.parentScanLimit)
      .filter((d) => POLICY_TARGET_STATES.includes(String(d.data.complianceState)))
      .map((d) => d.externalId)
      .sort();
    cp = {
      v: 2,
      targets: eligible.slice(0, L.maxTargets),
      parentCount: Math.min(all.length, L.parentScanLimit),
      eligible: eligible.length,
      parentScanTruncated,
      ok: [],
      unsuccessful: {},
      transient: {},
      lastError: {},
      policiesTruncated: [],
      settingsTruncated: [],
    };
    await ctx.saveCheckpoint(cp as unknown as Record<string, unknown>);
  }
  const ok = new Set(cp.ok);
  const policiesTruncated = new Set(cp.policiesTruncated);
  const settingsTruncated = new Set(cp.settingsTruncated);
  const save = () => {
    cp.ok = [...ok];
    cp.policiesTruncated = [...policiesTruncated];
    cp.settingsTruncated = [...settingsTruncated];
    return ctx.saveCheckpoint(cp as unknown as Record<string, unknown>);
  };
  const pendingIds = cp.targets.filter((id) => !ok.has(id) && !(id in cp.unsuccessful));
  const info = new Map(
    (await itemsByIds(ctx.connection.id, "intune.managed_devices", pendingIds)).map((d) => [d.externalId, d]),
  );
  const queue = [...pendingIds];
  const deadline = g.now() + L.runBudgetMs;
  // Shared by all workers: the first stop reason ends dispatching for this execution.
  const run: { stop: { reason: string; afterMs: number } | null } = { stop: null };
  let authFailures = 0;
  let lastAuthError: GraphError | null = null;
  let settled = 0;

  const collect = async (id: string) => {
    const policies: Record<string, unknown>[] = [];
    let lastNext: string | null = null;
    for await (const page of g.pages(
      `/deviceManagement/managedDevices/${encodeURIComponent(id)}/deviceCompliancePolicyStates`,
      { maxPages: L.maxPagesPerDevice, deadlineAt: deadline },
    )) {
      policies.push(...page.items);
      lastNext = page.nextLink;
    }
    if (lastNext || policies.length > L.maxPolicies) policiesTruncated.add(id);
    let settingsCapped = false;
    const states = policies.slice(0, L.maxPolicies).map((p) => {
      const open = (
        Array.isArray(p.settingStates) ? (p.settingStates as Record<string, unknown>[]) : []
      ).filter((x) => x.state !== "compliant");
      if (open.length > L.maxSettings) settingsCapped = true;
      return {
        policyId: s(p.id),
        displayName: s(p.displayName),
        state: s(p.state),
        platformType: s(p.platformType),
        settings: open.slice(0, L.maxSettings).map((x) => ({
          setting: s(x.setting),
          settingName: s(x.settingName),
          state: s(x.state),
          errorCode: n(x.errorCode),
        })),
      };
    });
    if (settingsCapped) settingsTruncated.add(id);
    const d = info.get(id);
    await ctx.emit([
      {
        externalId: id,
        data: {
          deviceId: id,
          deviceName: d?.data.deviceName ?? null,
          userPrincipalName: d?.data.userPrincipalName ?? null,
          policies: states,
        },
      },
    ]);
  };

  const worker = async () => {
    while (!run.stop) {
      ctx.signal.throwIfAborted();
      if (g.now() >= deadline) {
        run.stop = { reason: "run_budget", afterMs: 0 };
        return;
      }
      const id = queue.shift();
      if (!id) return;
      try {
        await collect(id);
        ok.add(id);
        delete cp.lastError[id];
      } catch (e) {
        if (e instanceof GraphDeferredError) {
          // Not retried before the server permits it; the target stays pending.
          // Another worker may have stopped meanwhile (awaits interleave); keep the longest wait.
          const earlier = (run.stop as { afterMs: number } | null)?.afterMs ?? 0;
          run.stop = { reason: "retry_after", afterMs: Math.max(earlier, e.waitMs) };
          return;
        }
        if (!(e instanceof GraphError)) throw e;
        const cat = policyFailureCategory(e);
        cp.lastError[id] = cat;
        if (TRANSIENT.has(cat)) {
          cp.transient[id] = (cp.transient[id] ?? 0) + 1;
          if (cp.transient[id] >= L.transientAttemptsPerTarget) cp.unsuccessful[id] = cat;
        } else {
          cp.unsuccessful[id] = cat;
          if (cat === "unauthorized" || cat === "forbidden") {
            authFailures++;
            lastAuthError = e;
            if (authFailures >= L.authStopAfter && ok.size === 0)
              run.stop = { reason: "authorization_failed", afterMs: 0 };
          }
        }
      }
      if (++settled % 10 === 0) await save();
    }
  };
  // A failing worker stops the others at their next target; rethrow only after all settled so
  // no request is still in flight when the source is reported.
  const settledWorkers = await Promise.allSettled(
    Array.from({ length: L.concurrency }, () =>
      worker().catch((e: unknown) => {
        run.stop ??= { reason: "error", afterMs: 0 };
        throw e;
      }),
    ),
  );
  const crashed = settledWorkers.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (crashed) throw crashed.reason;
  await save();

  const pending = cp.targets.filter((id) => !ok.has(id) && !(id in cp.unsuccessful));
  const categories: Record<string, number> = {};
  for (const c of Object.values(cp.unsuccessful)) categories[c] = (categories[c] ?? 0) + 1;
  const pendingCategories: Record<string, number> = {};
  for (const id of pending)
    if (cp.lastError[id])
      pendingCategories[cp.lastError[id]] = (pendingCategories[cp.lastError[id]] ?? 0) + 1;
  Object.assign(ctx.coverage, {
    scope: "selected_devices",
    managedDevices: cp.parentCount,
    eligible: cp.eligible,
    targets: cp.targets.length,
    succeeded: ok.size,
    pending: pending.length,
    unsuccessful: Object.keys(cp.unsuccessful).length,
    failureCategories: categories,
    pendingCategories,
    policiesTruncated: policiesTruncated.size,
    settingsTruncated: settingsTruncated.size,
    ...(cp.eligible > cp.targets.length ? { truncatedAt: cp.targets.length } : {}),
    ...(cp.parentScanTruncated ? { parentScanTruncated: true } : {}),
  });

  const halt = run.stop;
  // Authorization failed for every target tried: report it as a source failure so the existing
  // capability classification decides between consent, role and license, instead of guessing here.
  if (halt?.reason === "authorization_failed" && lastAuthError) throw lastAuthError;
  if (pending.length) {
    const reason = halt?.reason ?? "transient_failures";
    return {
      status: "partial",
      reason,
      continuation: {
        reason,
        afterMs: reason === "transient_failures" ? L.transientRetryMs : Math.max(halt?.afterMs ?? 0, 1000),
      },
    };
  }
  const capped =
    cp.eligible > cp.targets.length ||
    cp.parentScanTruncated ||
    policiesTruncated.size > 0 ||
    settingsTruncated.size > 0;
  if (Object.keys(cp.unsuccessful).length) return { status: "partial", reason: "unsuccessful_targets" };
  if (capped)
    return { status: "partial", reason: cp.eligible > cp.targets.length ? "target_limit" : "capped" };
  return { status: "complete" };
};

// ------------------------------------------------------------------------------------------
// Entra security
// ------------------------------------------------------------------------------------------

export const registration: Collector = (ctx) =>
  paged(ctx, "/reports/authenticationMethods/userRegistrationDetails?$top=999", (o) => ({
    externalId: String(o.id),
    data: {
      id: s(o.id),
      userPrincipalName: s(o.userPrincipalName),
      userDisplayName: s(o.userDisplayName),
      isAdmin: o.isAdmin === true,
      userType: s(o.userType),
      isMfaRegistered: o.isMfaRegistered === true,
      isMfaCapable: o.isMfaCapable === true,
      isPasswordlessCapable: o.isPasswordlessCapable === true,
      isSsprRegistered: o.isSsprRegistered === true,
      methodsRegistered: Array.isArray(o.methodsRegistered)
        ? (o.methodsRegistered as string[]).slice(0, 20)
        : [],
      lastUpdatedDateTime: s(o.lastUpdatedDateTime),
    },
  }));

export const conditionalAccess: Collector = (ctx) =>
  paged(ctx, "/identity/conditionalAccess/policies", (o) => {
    const cond = (o.conditions ?? {}) as Record<string, unknown>;
    const usersCond = (cond.users ?? {}) as Record<string, unknown>;
    const grant = (o.grantControls ?? {}) as Record<string, unknown>;
    const arr = (v: unknown) => (Array.isArray(v) ? v.length : 0);
    return {
      externalId: String(o.id),
      data: {
        id: s(o.id),
        displayName: s(o.displayName),
        state: s(o.state),
        builtInControls: Array.isArray(grant.builtInControls) ? grant.builtInControls : [],
        authenticationStrength: grant.authenticationStrength ? true : false,
        includesAllUsers:
          Array.isArray(usersCond.includeUsers) && (usersCond.includeUsers as string[]).includes("All"),
        includeUserCount: arr(usersCond.includeUsers),
        excludeUserCount: arr(usersCond.excludeUsers),
        includeGroupCount: arr(usersCond.includeGroups),
        excludeGroupCount: arr(usersCond.excludeGroups),
        modifiedDateTime: s(o.modifiedDateTime),
      },
    };
  });

export const securityDefaults: Collector = async (ctx) => {
  const o = await graphOf(ctx).get<Record<string, unknown>>(
    "/policies/identitySecurityDefaultsEnforcementPolicy",
  );
  await ctx.emit([{ externalId: "securityDefaults", data: { isEnabled: o.isEnabled === true } }]);
  return { status: "complete" };
};

export const signInFailures: Collector = (ctx) => {
  const since = new Date(ctx.now.getTime() - 7 * DAY).toISOString();
  return paged(
    ctx,
    `/auditLogs/signIns?$filter=status/errorCode ne 0 and createdDateTime ge ${since}&$top=500&$select=id,createdDateTime,userId,userPrincipalName,appId,appDisplayName,status,conditionalAccessStatus,clientAppUsed,isInteractive,ipAddress,riskLevelDuringSignIn,resourceDisplayName`,
    (o) => {
      const st = (o.status ?? {}) as Record<string, unknown>;
      return {
        externalId: String(o.id),
        data: {
          createdDateTime: s(o.createdDateTime),
          userId: s(o.userId),
          userPrincipalName: s(o.userPrincipalName),
          appId: s(o.appId),
          appDisplayName: s(o.appDisplayName),
          resourceDisplayName: s(o.resourceDisplayName),
          errorCode: n(st.errorCode),
          failureReason: s(st.failureReason)?.slice(0, 300) ?? null,
          conditionalAccessStatus: s(o.conditionalAccessStatus),
          clientAppUsed: s(o.clientAppUsed),
          isInteractive: o.isInteractive === true,
          ipAddress: s(o.ipAddress),
          riskLevelDuringSignIn: s(o.riskLevelDuringSignIn),
        },
      };
    },
    { maxItems: 10_000 },
  );
};

export const riskyUsers: Collector = (ctx) =>
  paged(ctx, "/identityProtection/riskyUsers?$filter=riskState eq 'atRisk'&$top=500", (o) => ({
    externalId: String(o.id),
    data: {
      id: s(o.id),
      userPrincipalName: s(o.userPrincipalName),
      userDisplayName: s(o.userDisplayName),
      riskLevel: s(o.riskLevel),
      riskState: s(o.riskState),
      riskDetail: s(o.riskDetail),
      riskLastUpdatedDateTime: s(o.riskLastUpdatedDateTime),
    },
  }));

export const privilegedRoles: Collector = async (ctx) => {
  const g = graphOf(ctx);
  const defs = new Map<string, string>();
  for await (const page of g.pages<Record<string, unknown>>(
    "/roleManagement/directory/roleDefinitions?$select=id,displayName,templateId,isBuiltIn",
  )) {
    for (const d of page.items) defs.set(String(d.id), String(d.displayName));
  }
  return paged(ctx, "/roleManagement/directory/roleAssignments?$expand=principal", (o) => {
    const p = (o.principal ?? {}) as Record<string, unknown>;
    return {
      externalId: String(o.id),
      data: {
        roleDefinitionId: s(o.roleDefinitionId),
        roleName: defs.get(String(o.roleDefinitionId)) ?? s(o.roleDefinitionId),
        principalId: s(o.principalId),
        principalType: s(p["@odata.type"])?.replace("#microsoft.graph.", "") ?? null,
        principalName: s(p.displayName),
        principalUpn: s(p.userPrincipalName),
        principalEnabled: typeof p.accountEnabled === "boolean" ? p.accountEnabled : null,
        directoryScopeId: s(o.directoryScopeId),
      },
    };
  });
};

// ------------------------------------------------------------------------------------------
// Groups and Teams
// ------------------------------------------------------------------------------------------

/**
 * Group enrichment limits. Owners and member counts are separate operations with separate status:
 * a failure of one never discards the other. Enrichment walks every group of the snapshot in id
 * order with a persisted cursor, so it is resumable and has no fixed group cap.
 */
export const GROUP_ENRICH_LIMITS = {
  concurrency: 3,
  batch: 60,
  runBudgetMs: 4 * 60_000,
  /** Owner pages per group (999 per page); more is reported as truncated, never as a count. */
  maxOwnerPages: 5,
  ownersStored: 20,
  /**
   * When the first attempts of an operation all fail with the same permanent category and none
   * succeeded, the operation is stopped for the rest of the run instead of repeating it for
   * thousands of groups. Remaining groups are "not_attempted", never ownerless or zero.
   */
  stopAfterUniformFailures: 5,
} as const;

/** A non-negative safe integer from a $count body (number or text/plain digits), else null. */
export function parseCount(raw: unknown): number | null {
  if (typeof raw === "number") return Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
  if (typeof raw !== "string") return null;
  const t = raw.replace(/^\uFEFF/, "").trim();
  if (!/^\d{1,15}$/.test(t)) return null;
  return Number(t);
}

/** Statuses that reject the request form itself (not authorization or throttling). */
const COUNT_FORM_REJECTED = new Set([400, 405, 406, 415]);

/**
 * Member count of one group. Primary: GET /groups/{id}/members/$count with ConsistencyLevel:
 * eventual and Accept: text/plain (the official Microsoft Graph SDKs send text/plain for $count;
 * the transport otherwise asks for JSON). Fallback, only when Microsoft rejects that request form
 * (400, 405, 406, 415): GET /groups/{id}/members?$count=true&$top=1&$select=id with
 * ConsistencyLevel: eventual, which returns @odata.count (documented advanced query). One extra
 * request at most; never a crawl of the member list. An unparseable count is null, never 0.
 */
export async function readMemberCount(
  g: GraphClient,
  groupId: string,
  deadline: number,
): Promise<{ count: number | null; method: "count_endpoint" | "list_count" }> {
  const id = encodeURIComponent(groupId);
  try {
    const raw = await g.get<unknown>(
      `/groups/${id}/members/$count`,
      { ConsistencyLevel: "eventual", Accept: "text/plain" },
      { deadlineAt: deadline },
    );
    return { count: parseCount(raw), method: "count_endpoint" };
  } catch (e) {
    if (!(e instanceof GraphError) || e instanceof GraphDeferredError || !COUNT_FORM_REJECTED.has(e.status))
      throw e;
  }
  const body = await g.get<Record<string, unknown>>(
    `/groups/${id}/members?$count=true&$top=1&$select=id`,
    { ConsistencyLevel: "eventual" },
    { deadlineAt: deadline },
  );
  const c = body && typeof body === "object" ? body["@odata.count"] : undefined;
  return { count: parseCount(c), method: "list_count" };
}

type GroupCp = {
  v: 2;
  phase: "list" | "enrich";
  nextLink: string | null;
  listed: number;
  listComplete: boolean;
  cursor: string | null;
  ops: Record<
    "owners" | "count",
    {
      ok: number;
      failed: number;
      truncated: number;
      cats: Record<string, number>;
      stopped: string | null;
      attempts: number;
    }
  >;
};

const PERMANENT = new Set([
  "unauthorized",
  "forbidden",
  "not_found",
  "request_invalid",
  "rejected",
  "invalid_count",
]);

function groupRecord(o: Record<string, unknown>): InventoryRecord {
  const types = Array.isArray(o.groupTypes) ? (o.groupTypes as string[]) : [];
  const unified = types.includes("Unified");
  const dynamic = types.includes("DynamicMembership");
  const kind = unified
    ? "microsoft365"
    : o.securityEnabled && o.mailEnabled
      ? "mail_enabled_security"
      : o.securityEnabled
        ? "security"
        : o.mailEnabled
          ? "distribution"
          : "other";
  return {
    externalId: String(o.id),
    data: {
      id: s(o.id),
      displayName: s(o.displayName),
      kind,
      membershipType: dynamic ? "dynamic" : "assigned",
      membershipRuleProcessingState: s(o.membershipRuleProcessingState),
      onPremisesSyncEnabled: o.onPremisesSyncEnabled === true,
      isAssignableToRole: o.isAssignableToRole === true,
      isTeam:
        Array.isArray(o.resourceProvisioningOptions) &&
        (o.resourceProvisioningOptions as string[]).includes("Team"),
      mail: s(o.mail),
      visibility: s(o.visibility),
      createdDateTime: s(o.createdDateTime),
      renewedDateTime: s(o.renewedDateTime),
      licenseCount: Array.isArray(o.assignedLicenses) ? o.assignedLicenses.length : 0,
      ownerCount: null,
      ownerStatus: "pending",
      memberCount: null,
      memberCountStatus: "pending",
    },
  };
}

export const groupsCollector: Collector = async (ctx) => {
  const { snapshotItemsAfter, snapshotFieldCounts } = await import("../../inventory/store");
  const g = graphOf(ctx);
  const L = GROUP_ENRICH_LIMITS;
  const op = () => ({ ok: 0, failed: 0, truncated: 0, cats: {}, stopped: null, attempts: 0 });
  const cp: GroupCp =
    ctx.checkpoint?.v === 2
      ? (ctx.checkpoint as unknown as GroupCp)
      : {
          v: 2,
          phase: "list",
          nextLink: null,
          listed: 0,
          listComplete: false,
          cursor: null,
          ops: { owners: op(), count: op() },
        };
  const save = () => ctx.saveCheckpoint(cp as unknown as Record<string, unknown>);
  const deadline = g.now() + L.runBudgetMs;
  let stop: { reason: string; afterMs: number } | null = null;

  // Phase 1: all groups (paged, resumable from the persisted next link).
  if (cp.phase === "list") {
    try {
      for await (const page of g.pages(
        "/groups?$select=id,displayName,groupTypes,securityEnabled,mailEnabled,membershipRule,membershipRuleProcessingState,onPremisesSyncEnabled,isAssignableToRole,resourceProvisioningOptions,createdDateTime,renewedDateTime,mail,visibility,assignedLicenses&$top=999",
        { start: cp.nextLink ?? undefined, deadlineAt: deadline },
      )) {
        const records = page.items.map(groupRecord);
        await ctx.emit(records);
        cp.listed += records.length;
        cp.nextLink = page.nextLink;
        await save();
        if (g.now() >= deadline && page.nextLink) {
          stop = { reason: "run_budget", afterMs: 0 };
          break;
        }
      }
      if (!stop) {
        cp.listComplete = true;
        cp.phase = "enrich";
        cp.nextLink = null;
        await save();
      }
    } catch (e) {
      if (!(e instanceof GraphDeferredError)) throw e;
      stop = { reason: "retry_after", afterMs: e.waitMs };
    }
  }

  // Phase 2: owners and member count per group, in id order, each operation on its own.
  const fail = (which: "owners" | "count", cat: string) => {
    const o = cp.ops[which];
    o.failed++;
    o.cats[cat] = (o.cats[cat] ?? 0) + 1;
    if (
      !o.stopped &&
      o.ok === 0 &&
      PERMANENT.has(cat) &&
      o.attempts >= L.stopAfterUniformFailures &&
      Object.keys(o.cats).length === 1
    )
      o.stopped = cat;
  };
  const enrich = async (grp: { externalId: string; data: Record<string, unknown> }) => {
    const id = encodeURIComponent(grp.externalId);
    const out: Record<string, unknown> = { ...grp.data };
    if (cp.ops.owners.stopped) out.ownerStatus = "not_attempted";
    else {
      cp.ops.owners.attempts++;
      try {
        const owners: Record<string, unknown>[] = [];
        let next: string | null = null;
        // Query parameters on this relationship are advanced queries (ConsistencyLevel + $count).
        for await (const page of g.pages(
          `/groups/${id}/owners?$select=id,displayName,userPrincipalName&$count=true&$top=999`,
          {
            headers: { ConsistencyLevel: "eventual" },
            maxPages: L.maxOwnerPages,
            deadlineAt: deadline,
          },
        )) {
          owners.push(...page.items);
          next = page.nextLink;
        }
        // Limited-information owners (no display name) are still owners.
        out.owners = owners
          .slice(0, L.ownersStored)
          .map((x) => ({ id: s(x.id), displayName: s(x.displayName) }));
        out.ownersLimitedInfo = owners.filter((x) => !x.displayName).length;
        if (next) {
          out.ownerStatus = "truncated";
          out.ownerCount = null;
          cp.ops.owners.truncated++;
        } else {
          out.ownerStatus = "ok";
          out.ownerCount = owners.length;
          cp.ops.owners.ok++;
        }
      } catch (e) {
        if (e instanceof GraphDeferredError) throw e;
        if (!(e instanceof GraphError)) throw e;
        const cat = policyFailureCategory(e);
        out.ownerStatus = cat;
        out.ownerCount = null;
        fail("owners", cat);
      }
    }
    if (cp.ops.count.stopped) out.memberCountStatus = "not_attempted";
    else {
      cp.ops.count.attempts++;
      try {
        const r = await readMemberCount(g, grp.externalId, deadline);
        if (r.count === null) {
          out.memberCountStatus = "invalid_count";
          out.memberCount = null;
          fail("count", "invalid_count");
        } else {
          out.memberCountStatus = "ok";
          out.memberCount = r.count;
          out.memberCountMethod = r.method;
          cp.ops.count.ok++;
        }
      } catch (e) {
        if (e instanceof GraphDeferredError) throw e;
        if (!(e instanceof GraphError)) throw e;
        const cat = policyFailureCategory(e);
        out.memberCountStatus = cat;
        out.memberCount = null;
        fail("count", cat);
      }
    }
    await ctx.emit([{ externalId: grp.externalId, data: out }]);
  };

  if (!stop && cp.phase === "enrich") {
    if (!ctx.snapshotId) throw new Error("snapshot id required");
    for (;;) {
      if (g.now() >= deadline) {
        stop = { reason: "run_budget", afterMs: 0 };
        break;
      }
      ctx.signal.throwIfAborted();
      const batch = await snapshotItemsAfter(
        ctx.snapshotId,
        ctx.connection.id,
        "groups.groups",
        cp.cursor,
        L.batch,
      );
      if (!batch.length) break;
      const queue = [...batch];
      try {
        await Promise.all(
          Array.from({ length: L.concurrency }, async () => {
            for (let grp = queue.shift(); grp; grp = queue.shift()) await enrich(grp);
          }),
        );
      } catch (e) {
        if (!(e instanceof GraphDeferredError)) throw e;
        // The batch is redone after the wait (idempotent upserts); the cursor did not move.
        stop = { reason: "retry_after", afterMs: e.waitMs };
        break;
      }
      cp.cursor = batch[batch.length - 1]!.externalId;
      await save();
    }
  }

  // Coverage from the stored per-group status: exact across resumes and redone batches.
  const own = ctx.snapshotId
    ? await snapshotFieldCounts(ctx.snapshotId, ctx.connection.id, "groups.groups", "ownerStatus")
    : {};
  const cnt = ctx.snapshotId
    ? await snapshotFieldCounts(ctx.snapshotId, ctx.connection.id, "groups.groups", "memberCountStatus")
    : {};
  const failuresOf = (m: Record<string, number>) =>
    Object.fromEntries(
      Object.entries(m).filter(([k]) => !["ok", "truncated", "pending", "not_attempted", ""].includes(k)),
    );
  const sum = (m: Record<string, number>) => Object.values(m).reduce((x, y) => x + y, 0);
  const ownerFailures = failuresOf(own);
  const countFailures = failuresOf(cnt);
  Object.assign(ctx.coverage, {
    groupsListed: cp.listed,
    ownersRead: own.ok ?? 0,
    ownersTruncated: own.truncated ?? 0,
    // Attempted reads that failed, separate from groups skipped after an operation stop.
    ownersUnreadable: sum(ownerFailures),
    ownersNotAttempted: own.not_attempted ?? 0,
    ownerFailureCategories: ownerFailures,
    ...(cp.ops.owners.stopped ? { ownersStoppedCategory: cp.ops.owners.stopped } : {}),
    memberCountsRead: cnt.ok ?? 0,
    memberCountsUnreadable: sum(countFailures),
    memberCountsNotAttempted: cnt.not_attempted ?? 0,
    memberCountFailureCategories: countFailures,
    ...(cp.ops.count.stopped ? { memberCountsStoppedCategory: cp.ops.count.stopped } : {}),
  });
  if (stop)
    return {
      status: "partial",
      reason: stop.reason,
      continuation: { reason: stop.reason, afterMs: Math.max(stop.afterMs, 1000) },
    };
  const enriched = (own.ok ?? 0) === cp.listed && (cnt.ok ?? 0) === cp.listed;
  return enriched && cp.listComplete
    ? { status: "complete" }
    : { status: "partial", reason: "enrichment_incomplete" };
};

export const teamsActivity: Collector = async (ctx) => {
  const n = normalizeReport(
    await report(ctx, "/reports/getTeamsTeamActivityDetail(period='D30')"),
    "Team Id",
  );
  const c = n.col;
  const r = reportRecords(
    n.rows,
    (row) => reportKey(c(row, "Team Id")),
    (row) => {
      const k = reportKey(c(row, "Team Id"));
      return {
        // Only a GUID can be a group/team id; an opaque report key is never joined to groups.
        teamId: "key" in k && k.format === "guid" ? k.key : null,
        reportKeyFormat: "key" in k ? k.format : null,
        teamName: c(row, "Team Name") || null,
        teamType: c(row, "Team Type") || null,
        lastActivityDate: c(row, "Last Activity Date") || null,
        isDeleted: (c(row, "Is Deleted") ?? "").toLowerCase() === "true",
        activeUsers: intOf(c(row, "Active Users")),
        activeChannels: intOf(c(row, "Active Channels")),
        guests: intOf(c(row, "Guests")),
        reportRefreshDate: c(row, "Report Refresh Date") || null,
      };
    },
  );
  ctx.coverage.idHeaderFound = n.hasId;
  return emitReport(ctx, r);
};

// ------------------------------------------------------------------------------------------
// App registrations and enterprise apps (metadata only; never secret values or keys)
// ------------------------------------------------------------------------------------------

type Cred = {
  keyId?: string;
  displayName?: string;
  endDateTime?: string;
  startDateTime?: string;
  type?: string;
  usage?: string;
  hint?: string;
};

export function credentialSummary(pw: unknown, keys: unknown) {
  const map = (arr: unknown, kind: "secret" | "certificate") =>
    (Array.isArray(arr) ? (arr as Cred[]) : []).slice(0, 50).map((c) => ({
      kind,
      keyId: c.keyId ?? null,
      displayName: c.displayName ?? null,
      endDateTime: c.endDateTime ?? null,
      startDateTime: c.startDateTime ?? null,
      usage: c.usage ?? null,
    }));
  const creds = [...map(pw, "secret"), ...map(keys, "certificate")];
  const ends = creds
    .map((c) => c.endDateTime)
    .filter((d): d is string => Boolean(d))
    .sort();
  return {
    credentials: creds,
    nextExpiry: ends.find((d) => Date.parse(d) >= Date.now()) ?? null,
    lastExpired: [...ends].reverse().find((d) => Date.parse(d) < Date.now()) ?? null,
  };
}

export const applications: Collector = async (ctx) => {
  const g = graphOf(ctx);
  const res = await paged(
    ctx,
    "/applications?$select=id,appId,displayName,signInAudience,passwordCredentials,keyCredentials,createdDateTime&$top=999",
    (o) => ({
      externalId: String(o.id),
      data: {
        id: s(o.id),
        appId: s(o.appId),
        displayName: s(o.displayName),
        signInAudience: s(o.signInAudience),
        createdDateTime: s(o.createdDateTime),
        ...credentialSummary(o.passwordCredentials, o.keyCredentials),
        ownerCount: null,
      },
    }),
  );
  const { currentItems } = await import("../../inventory/store");
  const apps = await currentItems(ctx.connection.id, "apps.applications", 5000);
  const queue = [...apps];
  const work = async () => {
    for (;;) {
      const a = queue.shift();
      if (!a) return;
      try {
        const owners = await g.get<{ value?: unknown[] }>(
          `/applications/${encodeURIComponent(a.externalId)}/owners?$select=id&$top=100`,
        );
        await ctx.emit([
          { externalId: a.externalId, data: { ...a.data, ownerCount: (owners.value ?? []).length } },
        ]);
      } catch (e) {
        if (!(e instanceof GraphError)) throw e;
      }
    }
  };
  await Promise.all([work(), work(), work()]);
  return res;
};

export const servicePrincipals: Collector = (ctx) =>
  paged(
    ctx,
    "/servicePrincipals?$select=id,appId,displayName,accountEnabled,servicePrincipalType,passwordCredentials,keyCredentials,preferredTokenSigningKeyEndDateTime,preferredSingleSignOnMode,appOwnerOrganizationId&$top=999",
    (o) => ({
      externalId: String(o.id),
      data: {
        id: s(o.id),
        appId: s(o.appId),
        displayName: s(o.displayName),
        accountEnabled: o.accountEnabled === true,
        servicePrincipalType: s(o.servicePrincipalType),
        preferredSingleSignOnMode: s(o.preferredSingleSignOnMode),
        // SAML signing certificate expiry is separate from app credential expiry.
        samlSigningCertificateEnd: s(o.preferredTokenSigningKeyEndDateTime),
        ownedByThisTenant: ctx.connection.tenantId
          ? s(o.appOwnerOrganizationId) === ctx.connection.tenantId
          : null,
        ...credentialSummary(o.passwordCredentials, o.keyCredentials),
      },
    }),
  );

// ------------------------------------------------------------------------------------------
// Defender
// ------------------------------------------------------------------------------------------

export const defenderAlerts: Collector = (ctx) => {
  const since = new Date(ctx.now.getTime() - 30 * DAY).toISOString();
  return paged(
    ctx,
    `/security/alerts_v2?$filter=status ne 'resolved' and (severity eq 'high' or severity eq 'medium') and createdDateTime ge ${since}&$top=200`,
    (o) => {
      const evidence = Array.isArray(o.evidence) ? (o.evidence as Record<string, unknown>[]) : [];
      const types: Record<string, number> = {};
      for (const e of evidence) {
        const t = String(e["@odata.type"] ?? "unknown").replace("#microsoft.graph.security.", "");
        types[t] = (types[t] ?? 0) + 1;
      }
      return {
        externalId: String(o.id),
        data: {
          id: s(o.id),
          title: s(o.title),
          severity: s(o.severity),
          status: s(o.status),
          category: s(o.category),
          serviceSource: s(o.serviceSource),
          detectionSource: s(o.detectionSource),
          classification: s(o.classification),
          determination: s(o.determination),
          createdDateTime: s(o.createdDateTime),
          lastUpdateDateTime: s(o.lastUpdateDateTime),
          incidentId: s(o.incidentId),
          alertWebUrl: s(o.alertWebUrl),
          evidenceTypes: types,
        },
      };
    },
    { maxItems: 2000 },
  );
};

export const defenderIncidents: Collector = (ctx) =>
  paged(
    ctx,
    "/security/incidents?$filter=status ne 'resolved'&$top=50",
    (o) => ({
      externalId: String(o.id),
      data: {
        id: s(o.id),
        displayName: s(o.displayName),
        severity: s(o.severity),
        status: s(o.status),
        classification: s(o.classification),
        determination: s(o.determination),
        createdDateTime: s(o.createdDateTime),
        lastUpdateDateTime: s(o.lastUpdateDateTime),
        incidentWebUrl: s(o.incidentWebUrl),
      },
    }),
    { maxItems: 1000 },
  );
