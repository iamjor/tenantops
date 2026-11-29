import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { db, schema } from "../db/client";
import { safeCoverage, stepDiagnostics } from "../jobs/step-details";
import type { Freshness } from "./store";

/**
 * Optional storage detail for the Graph site list (sharepoint.sites).
 *
 * Basic site discovery comes from Microsoft Graph (Sites.Read.All). Storage figures come from one
 * of two separate sources, each with its own collection time:
 *  - "admin": Get-PnPTenantSite through the SharePoint admin site (sharepoint.storage; needs
 *    SharePoint Sites.FullControl.All), joined by site URL.
 *  - "report": the SharePoint site usage report (sharepoint.site_usage; Reports.Read.All), joined
 *    by site collection GUID. Microsoft documents this mapping (report "Site Id" =
 *    sharepointIds.siteId) in "Use PowerShell to resolve site URLs in reports".
 * One row shows the figures of one source only; values from different sources or times are never
 * added or mixed. Without a reliable join the detail is null (shown as unknown, never as 0).
 * Storage detail never enables an action: cleanup still needs library, recycle bin and retention
 * inventory for the explicit site, preview, approval and strong reauthentication.
 */
export type SiteStorageDetail = {
  source: "admin" | "report";
  usedBytes: number | null;
  /** Admin: site quota. Report: "Storage Allocated (Byte)". */
  limitBytes: number | null;
  usedPercent: number | null;
  template: string | null;
  /** Admin: when TenantOps last collected the site. Report: Microsoft's report refresh date. */
  asOf: string | null;
  /** Report only: "File Count" (an estimate for scan sizing, as of the report date). */
  fileCount?: number | null;
};

const MB = 1_048_576;
const numOrNull = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
const strOrNull = (v: unknown) => (typeof v === "string" && v.trim() ? v : null);
const pct = (used: number | null, limit: number | null) =>
  used !== null && limit !== null && limit > 0 ? Math.round((used / limit) * 1000) / 10 : null;
export const siteKey = (url: unknown) =>
  typeof url === "string" ? url.trim().replace(/\/+$/, "").toLowerCase() : "";

export function adminDetail(
  d: Record<string, unknown>,
  collectedAt: Date | string | null,
): SiteStorageDetail | null {
  const usedMb = numOrNull(d.storageUsedMB);
  const quotaMb = numOrNull(d.storageQuotaMB);
  if (usedMb === null && quotaMb === null) return null;
  const usedBytes = usedMb === null ? null : Math.round(usedMb * MB);
  const limitBytes = quotaMb === null ? null : Math.round(quotaMb * MB);
  return {
    source: "admin",
    usedBytes,
    limitBytes,
    usedPercent: pct(usedBytes, limitBytes),
    template: strOrNull(d.template),
    asOf: collectedAt ? new Date(collectedAt).toISOString() : null,
  };
}

export function reportDetail(d: Record<string, unknown>): SiteStorageDetail | null {
  const usedBytes = numOrNull(d.storageUsedBytes);
  const limitBytes = numOrNull(d.storageAllocatedBytes);
  if (usedBytes === null && limitBytes === null && numOrNull(d.fileCount) === null) return null;
  return {
    source: "report",
    usedBytes,
    limitBytes,
    usedPercent: pct(usedBytes, limitBytes),
    template: strOrNull(d.rootWebTemplate),
    asOf: strOrNull(d.reportRefreshDate),
    fileCount: numOrNull(d.fileCount),
  };
}

/** Adds `storage` (one source, or null) to each Graph site row of one connection. */
export async function enrichSites<T extends { data: Record<string, unknown> }>(
  connectionId: string,
  rows: T[],
): Promise<T[]> {
  if (!rows.length) return rows;
  const keys = [...new Set(rows.map((r) => siteKey(r.data.webUrl)).filter(Boolean))];
  const guids = [
    ...new Set(rows.map((r) => r.data.siteCollectionId).filter((g): g is string => typeof g === "string")),
  ];
  const current = (source: string) =>
    and(
      eq(schema.inventoryItems.connectionId, connectionId),
      eq(schema.inventoryItems.source, source),
      isNull(schema.inventoryItems.missingSince),
    );
  const admin = keys.length
    ? await db()
        .select({
          externalId: schema.inventoryItems.externalId,
          data: schema.inventoryItems.data,
          lastSeenAt: schema.inventoryItems.lastSeenAt,
        })
        .from(schema.inventoryItems)
        .where(
          and(
            current("sharepoint.storage"),
            inArray(sql`lower(rtrim(${schema.inventoryItems.externalId}, '/'))`, keys),
          ),
        )
    : [];
  const report = guids.length
    ? await db()
        .select({ externalId: schema.inventoryItems.externalId, data: schema.inventoryItems.data })
        .from(schema.inventoryItems)
        .where(and(current("sharepoint.site_usage"), inArray(schema.inventoryItems.externalId, guids)))
    : [];
  // A URL that matches more than one admin record is ambiguous and is not joined.
  const adminBy = new Map<string, (typeof admin)[number] | null>();
  for (const a of admin) {
    const k = siteKey(a.externalId);
    adminBy.set(k, adminBy.has(k) ? null : a);
  }
  const reportBy = new Map(report.map((r) => [r.externalId, r]));
  return rows.map((r) => {
    const a = adminBy.get(siteKey(r.data.webUrl));
    const rep =
      typeof r.data.siteCollectionId === "string" ? reportBy.get(r.data.siteCollectionId) : undefined;
    const storage = (a ? adminDetail(a.data, a.lastSeenAt) : null) ?? (rep ? reportDetail(rep.data) : null);
    // Scan sizing estimate from the usage report, kept apart from the storage figures above.
    const usageFiles = rep ? reportDetail(rep.data) : null;
    const usageReport =
      usageFiles?.fileCount != null ? { fileCount: usageFiles.fileCount, asOf: usageFiles.asOf } : null;
    return { ...r, data: { ...r.data, storage, usageReport } };
  });
}

/** Optional detail sources shown next to a list, each with its own status. */
export const RELATED_SOURCES: Record<string, string[]> = {
  "sharepoint.sites": ["sharepoint.site_usage", "sharepoint.storage"],
};

/** Freshness for the browser: bounded coverage and failure fields only (no raw error objects). */
export function safeFreshness(f: Freshness) {
  return {
    source: f.source,
    lastSuccessAt: f.lastSuccessAt,
    lastAttemptAt: f.lastAttemptAt,
    lastStatus: f.lastStatus,
    coverage: safeCoverage(f.coverage) ?? {},
    error: f.error ? (stepDiagnostics(f.error)?.failure ?? { kind: "unexpected" }) : null,
  };
}

/** Export columns derived from the storage detail (not searchable or sortable on the server). */
export const SITE_EXPORT_FIELDS: Array<{ key: string; get: (d: Record<string, unknown>) => unknown }> = [
  { key: "siteCollectionId", get: (d) => d.siteCollectionId ?? null },
  { key: "storageSource", get: (d) => (d.storage as SiteStorageDetail | null)?.source ?? "unavailable" },
  { key: "storageUsedBytes", get: (d) => (d.storage as SiteStorageDetail | null)?.usedBytes ?? null },
  { key: "storageLimitBytes", get: (d) => (d.storage as SiteStorageDetail | null)?.limitBytes ?? null },
  { key: "storageUsedPercent", get: (d) => (d.storage as SiteStorageDetail | null)?.usedPercent ?? null },
  { key: "template", get: (d) => (d.storage as SiteStorageDetail | null)?.template ?? null },
  { key: "storageAsOf", get: (d) => (d.storage as SiteStorageDetail | null)?.asOf ?? null },
];
