"use client";
import * as React from "react";
import { AlertTriangle, ExternalLink } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { useI18n } from "@/components/providers";
import { useFormat } from "@/components/format";
import { SeverityBadge, YesNo } from "@/components/status";
import type { MessageKey } from "@/lib/i18n";

type D = Record<string, unknown>;
export type ColumnDef = {
  key: string;
  label: MessageKey;
  sortKey?: string;
  filter?: { key: string; options: Array<{ value: string; label: string }> };
  Cell: React.FC<{ d: D }>;
  text?: (d: D) => string;
};

const s = (v: unknown) => (v == null || v === "" ? "-" : String(v));
const T: React.FC<{ v: unknown }> = ({ v }) => <span className="break-words">{s(v)}</span>;
const Dt: React.FC<{ v: unknown }> = ({ v }) => {
  const f = useFormat();
  return <span className="whitespace-nowrap">{f.dt(v)}</span>;
};
const Num: React.FC<{ v: unknown }> = ({ v }) => {
  const f = useFormat();
  return <span className="tabular-nums">{f.num(v)}</span>;
};
const Bytes: React.FC<{ v: unknown }> = ({ v }) => {
  const f = useFormat();
  return <span className="whitespace-nowrap tabular-nums">{f.bytes(v)}</span>;
};
const Key: React.FC<{ prefix: string; v: unknown }> = ({ prefix, v }) => {
  const { tx } = useI18n();
  if (v == null || v === "") return <span className="text-muted-foreground">{tx("val.unknown")}</span>;
  const k = `${prefix}.${String(v)}`;
  const r = tx(k);
  return <span>{r === k ? String(v) : r}</span>;
};
const Pct: React.FC<{ v: unknown; warn?: number }> = ({ v, warn = 90 }) => {
  const f = useFormat();
  const { t } = useI18n();
  if (typeof v !== "number") return <span className="text-muted-foreground">{t("val.unknown")}</span>;
  return (
    <span className="inline-flex items-center gap-2">
      <span className="tabular-nums">{f.num(v, { maximumFractionDigits: 1 })}%</span>
      {v >= warn ? (
        <Badge tone={v >= 98 ? "danger" : "warning"}>
          <AlertTriangle aria-hidden />
          <span className="sr-only">{t("col.warning")}</span>
        </Badge>
      ) : null}
    </span>
  );
};
/** Storage detail joined to a Graph site on the server (src/server/inventory/sites.ts). */
type SiteStorage = {
  source: "admin" | "report";
  usedBytes: number | null;
  limitBytes: number | null;
  usedPercent: number | null;
  template: string | null;
  asOf: string | null;
} | null;
const storageOf = (d: D) => (d.storage ?? null) as SiteStorage;
const Unavailable: React.FC = () => {
  const { t } = useI18n();
  return <span className="text-muted-foreground">{t("sp.detailUnavailable")}</span>;
};
const StorageSource: React.FC<{ d: D }> = ({ d }) => {
  const { t } = useI18n();
  const f = useFormat();
  const st = storageOf(d);
  if (!st) return <Unavailable />;
  return (
    <span className="text-xs">
      {t(st.source === "admin" ? "sp.src.admin" : "sp.src.report")}
      {st.asOf ? (
        <span className="block whitespace-nowrap text-muted-foreground">{f.dt(st.asOf)}</span>
      ) : null}
    </span>
  );
};
const ConcealedUrl: React.FC<{ d: D }> = ({ d }) => {
  const { t } = useI18n();
  if (d.urlConcealed === true || !d.siteUrl)
    return (
      <Badge tone="neutral">
        <span>{t("sp.urlConcealed")}</span>
      </Badge>
    );
  return <span className="break-all text-xs">{s(d.siteUrl)}</span>;
};

/** Unknown stays unknown: a missing value is never shown as 0. */
const MaybeBytes: React.FC<{ v: unknown }> = ({ v }) =>
  typeof v === "number" ? <Bytes v={v} /> : <Key prefix="val" v={null} />;
const VersionStatus: React.FC<{ d: D }> = ({ d }) => {
  const { t, tx } = useI18n();
  if (d.versionsStatus === "ok")
    return (
      <span className="tabular-nums">
        <Num v={d.versionCount} />
        {d.versionsTruncated ? <Badge tone="warning">{t("deep.truncated")}</Badge> : null}
      </span>
    );
  if (d.versionsStatus === "failed")
    return <Badge tone="danger">{tx(`jobs.cat.${String(d.failureCategory ?? "other")}`)}</Badge>;
  return <span className="text-muted-foreground">{t("deep.pending")}</span>;
};

/** Status of an enrichment read that did not produce a value (unknown, not zero). */
const OpStatus: React.FC<{ v: unknown }> = ({ v }) => {
  const { t, tx } = useI18n();
  if (v == null || v === "pending") return <span className="text-muted-foreground">{t("val.unknown")}</span>;
  if (v === "truncated") return <span className="text-muted-foreground">{t("grp.status.truncated")}</span>;
  if (v === "not_attempted")
    return <span className="text-muted-foreground">{t("grp.status.not_attempted")}</span>;
  return <span className="text-muted-foreground">{tx(`jobs.cat.${String(v)}`)}</span>;
};

const ROW_REASON_FILTER = {
  key: "reason",
  options: [
    { value: "nil_guid", label: "rows.reason.nil_guid" },
    { value: "zero_digits", label: "rows.reason.zero_digits" },
    { value: "listed_token", label: "rows.reason.listed_token" },
    { value: "blank", label: "rows.reason.blank" },
    { value: "invalid", label: "rows.reason.invalid" },
    { value: "ambiguous", label: "rows.reason.ambiguous" },
    { value: "missing_header", label: "rows.reason.missing_header" },
  ],
};

const DaysLeft: React.FC<{ iso: unknown }> = ({ iso }) => {
  const { t } = useI18n();
  const [now] = React.useState(() => Date.now());
  if (typeof iso !== "string") return <span className="text-muted-foreground">{t("val.unknown")}</span>;
  const days = Math.floor((Date.parse(iso) - now) / 86_400_000);
  const tone = days < 0 ? "danger" : days <= 3 ? "danger" : days <= 7 ? "warning" : "neutral";
  return <Badge tone={tone}>{days < 0 ? t("apps.expired") : `${days}`}</Badge>;
};

const userType = {
  key: "userType",
  options: [
    { value: "Member", label: "val.member" },
    { value: "Guest", label: "val.guest" },
  ],
};
const yesNo = (key: string) => ({
  key,
  options: [
    { value: "true", label: "val.yes" },
    { value: "false", label: "val.no" },
  ],
});

const LicenseSources: React.FC<{ d: D }> = ({ d }) => {
  const { t } = useI18n();
  const l = (d.licenses as Array<{ source: string; error: string | null }>) ?? [];
  if (!l.length) return <span className="text-muted-foreground">-</span>;
  const direct = l.filter((x) => x.source === "direct").length;
  const group = l.filter((x) => x.source === "group").length;
  return (
    <span className="flex flex-wrap gap-1">
      {direct ? (
        <Badge>
          {t("val.direct")} {direct}
        </Badge>
      ) : null}
      {group ? (
        <Badge tone="info">
          {t("val.group")} {group}
        </Badge>
      ) : null}
      {l.some((x) => x.error) ? <Badge tone="danger">!</Badge> : null}
    </span>
  );
};

export const COLUMNS: Record<string, ColumnDef[]> = {
  "m365.users": [
    {
      key: "displayName",
      label: "col.displayName",
      sortKey: "displayName",
      Cell: ({ d }) => <T v={d.displayName} />,
      text: (d) => s(d.displayName),
    },
    {
      key: "upn",
      label: "col.upn",
      sortKey: "userPrincipalName",
      Cell: ({ d }) => <T v={d.userPrincipalName} />,
    },
    {
      key: "type",
      label: "col.userType",
      filter: userType,
      Cell: ({ d }) => <Key prefix="val" v={String(d.userType).toLowerCase()} />,
    },
    {
      key: "enabled",
      label: "col.accountEnabled",
      filter: yesNo("accountEnabled"),
      Cell: ({ d }) => <YesNo v={d.accountEnabled} yes="val.allowed" no="val.blocked" />,
    },
    {
      key: "inactivity",
      label: "col.inactivity",
      filter: {
        key: "inactivityState",
        options: ["active", "inactive", "never_observed", "new_account", "unknown", "disabled"].map((v) => ({
          value: v,
          label: `inact.${v}`,
        })),
      },
      Cell: ({ d }) => <Key prefix="inact" v={d.inactivityState} />,
    },
    {
      key: "lastSignIn",
      label: "col.lastSignIn",
      sortKey: "lastSuccessfulSignIn",
      Cell: ({ d }) => <Dt v={(d.signInActivity as D | null)?.lastSuccessfulSignInDateTime} />,
    },
    {
      key: "licenses",
      label: "col.licenses",
      sortKey: "licenseCount",
      Cell: ({ d }) => <Num v={d.licenseCount} />,
    },
    { key: "licSource", label: "col.licenseSource", Cell: LicenseSources },
    {
      key: "source",
      label: "col.source",
      filter: yesNo("onPremisesSyncEnabled"),
      Cell: ({ d }) => <span>{d.onPremisesSyncEnabled ? <Badge tone="info">{"AD"}</Badge> : "Cloud"}</span>,
    },
  ],
  "m365.deleted_users": [
    {
      key: "displayName",
      label: "col.displayName",
      sortKey: "displayName",
      Cell: ({ d }) => <T v={d.displayName} />,
      text: (d) => s(d.displayName),
    },
    {
      key: "upn",
      label: "col.upn",
      sortKey: "userPrincipalName",
      Cell: ({ d }) => <T v={d.userPrincipalName} />,
    },
    {
      key: "deleted",
      label: "col.deleted",
      sortKey: "deletedDateTime",
      Cell: ({ d }) => <Dt v={d.deletedDateTime} />,
    },
    { key: "ends", label: "col.recoveryEnds", Cell: ({ d }) => <Dt v={d.estimatedRecoveryEndsAt} /> },
    { key: "left", label: "col.daysLeft", Cell: ({ d }) => <DaysLeft iso={d.estimatedRecoveryEndsAt} /> },
  ],
  "m365.subscribed_skus": [
    {
      key: "sku",
      label: "col.sku",
      sortKey: "skuPartNumber",
      Cell: ({ d }) => <T v={d.skuPartNumber} />,
      text: (d) => s(d.skuPartNumber),
    },
    {
      key: "status",
      label: "col.status",
      Cell: ({ d }) => (
        <Badge tone={d.capabilityStatus === "Enabled" ? "success" : "warning"}>{s(d.capabilityStatus)}</Badge>
      ),
    },
    { key: "enabled", label: "col.enabled", Cell: ({ d }) => <Num v={d.enabled} /> },
    {
      key: "consumed",
      label: "col.consumed",
      sortKey: "consumedUnits",
      Cell: ({ d }) => <Num v={d.consumedUnits} />,
    },
    {
      key: "available",
      label: "col.available",
      sortKey: "available",
      Cell: ({ d }) => (
        <span className={Number(d.available) <= 0 ? "font-semibold text-danger" : undefined}>
          <Num v={d.available} />
        </span>
      ),
    },
    { key: "warning", label: "col.warning", Cell: ({ d }) => <Num v={d.warning} /> },
    { key: "suspended", label: "col.suspended", Cell: ({ d }) => <Num v={d.suspended} /> },
  ],
  "m365.service_health": [
    {
      key: "service",
      label: "col.service",
      sortKey: "service",
      Cell: ({ d }) => <T v={d.service} />,
      text: (d) => s(d.service),
    },
    {
      key: "status",
      label: "col.status",
      Cell: ({ d }) => (
        <Badge tone={d.status === "serviceOperational" ? "success" : "warning"}>{s(d.status)}</Badge>
      ),
    },
  ],
  "m365.service_issues": [
    { key: "title", label: "col.title", Cell: ({ d }) => <T v={d.title} />, text: (d) => s(d.title) },
    { key: "service", label: "col.service", sortKey: "service", Cell: ({ d }) => <T v={d.service} /> },
    {
      key: "class",
      label: "col.classification",
      Cell: ({ d }) => (
        <Badge tone={d.classification === "incident" ? "danger" : "info"}>{s(d.classification)}</Badge>
      ),
    },
    { key: "status", label: "col.status", Cell: ({ d }) => <T v={d.status} /> },
    {
      key: "start",
      label: "col.started",
      sortKey: "startDateTime",
      Cell: ({ d }) => <Dt v={d.startDateTime} />,
    },
  ],
  "m365.office_activations": [
    {
      key: "upn",
      label: "col.upn",
      sortKey: "userPrincipalName",
      Cell: ({ d }) => <T v={d.userPrincipalName} />,
      text: (d) => s(d.userPrincipalName),
    },
    { key: "product", label: "col.product", Cell: ({ d }) => <T v={d.productType} /> },
    { key: "win", label: "col.windows", sortKey: "windows", Cell: ({ d }) => <Num v={d.windows} /> },
    { key: "mac", label: "col.mac", sortKey: "mac", Cell: ({ d }) => <Num v={d.mac} /> },
    { key: "last", label: "col.lastActivity", Cell: ({ d }) => <T v={d.lastActivatedDate} /> },
  ],
  "sharepoint.storage": [
    {
      key: "title",
      label: "col.title",
      sortKey: "title",
      Cell: ({ d }) => <T v={d.title} />,
      text: (d) => s(d.title),
    },
    { key: "url", label: "col.url", Cell: ({ d }) => <span className="break-all text-xs">{s(d.url)}</span> },
    { key: "template", label: "col.template", Cell: ({ d }) => <T v={d.template} /> },
    {
      key: "used",
      label: "col.used",
      sortKey: "storageUsedMB",
      Cell: ({ d }) => <Bytes v={typeof d.storageUsedMB === "number" ? d.storageUsedMB * 1048576 : null} />,
    },
    {
      key: "quota",
      label: "col.quota",
      Cell: ({ d }) => <Bytes v={typeof d.storageQuotaMB === "number" ? d.storageQuotaMB * 1048576 : null} />,
    },
    {
      key: "pct",
      label: "col.usedPercent",
      sortKey: "usedPercent",
      Cell: ({ d }) => <Pct v={d.usedPercent} />,
    },
  ],
  "sharepoint.sites": [
    {
      key: "title",
      label: "col.title",
      sortKey: "displayName",
      Cell: ({ d }) => <T v={d.displayName} />,
      text: (d) => s(d.displayName ?? d.webUrl),
    },
    {
      key: "url",
      label: "col.url",
      sortKey: "webUrl",
      Cell: ({ d }) => <span className="block min-w-48 break-all text-xs">{s(d.webUrl)}</span>,
    },
    {
      key: "template",
      label: "col.template",
      Cell: ({ d }) => (storageOf(d)?.template ? <T v={storageOf(d)!.template} /> : <Unavailable />),
    },
    {
      key: "used",
      label: "col.used",
      Cell: ({ d }) =>
        storageOf(d)?.usedBytes != null ? <Bytes v={storageOf(d)!.usedBytes} /> : <Unavailable />,
    },
    {
      key: "quota",
      label: "col.quota",
      Cell: ({ d }) =>
        storageOf(d)?.limitBytes != null ? <Bytes v={storageOf(d)!.limitBytes} /> : <Unavailable />,
    },
    {
      key: "pct",
      label: "col.usedPercent",
      Cell: ({ d }) =>
        storageOf(d)?.usedPercent != null ? <Pct v={storageOf(d)!.usedPercent} /> : <Unavailable />,
    },
    { key: "storageSource", label: "col.storageSource", Cell: StorageSource },
    {
      key: "modified",
      label: "col.lastModified",
      sortKey: "lastModifiedDateTime",
      Cell: ({ d }) => <Dt v={d.lastModifiedDateTime} />,
    },
  ],
  "sharepoint.site_usage": [
    {
      key: "siteId",
      label: "col.siteId",
      sortKey: "siteId",
      Cell: ({ d }) => <span className="break-all font-mono text-xs">{s(d.siteId)}</span>,
      text: (d) => s(d.siteId),
    },
    {
      key: "url",
      label: "col.url",
      sortKey: "siteUrl",
      filter: {
        key: "urlConcealed",
        options: [
          { value: "true", label: "sp.urlConcealed" },
          { value: "false", label: "sp.urlVisible" },
        ],
      },
      Cell: ConcealedUrl,
    },
    { key: "template", label: "col.template", Cell: ({ d }) => <T v={d.rootWebTemplate} /> },
    {
      key: "used",
      label: "col.used",
      sortKey: "storageUsedBytes",
      Cell: ({ d }) => <Bytes v={d.storageUsedBytes} />,
    },
    {
      key: "allocated",
      label: "col.quota",
      sortKey: "storageAllocatedBytes",
      Cell: ({ d }) => <Bytes v={d.storageAllocatedBytes} />,
    },
    { key: "files", label: "col.items", Cell: ({ d }) => <Num v={d.fileCount} /> },
    { key: "last", label: "col.lastActivity", Cell: ({ d }) => <T v={d.lastActivityDate} /> },
    { key: "refresh", label: "col.reportDate", Cell: ({ d }) => <T v={d.reportRefreshDate} /> },
  ],
  "sharepoint.file_versions": [
    {
      key: "name",
      label: "col.displayName",
      sortKey: "name",
      Cell: ({ d }) => <span className="block min-w-40 break-words">{s(d.name)}</span>,
      text: (d) => s(d.name),
    },
    {
      key: "site",
      label: "sp.site",
      sortKey: "siteUrl",
      Cell: ({ d }) => <span className="block min-w-40 break-all text-xs">{s(d.siteName ?? d.siteUrl)}</span>,
    },
    {
      key: "library",
      label: "col.library",
      sortKey: "driveName",
      Cell: ({ d }) => (
        <span className="text-xs">
          {s(d.driveName)}
          <span className="block break-all text-muted-foreground">{s(d.path)}</span>
        </span>
      ),
    },
    {
      key: "versions",
      label: "col.versions",
      sortKey: "versionCount",
      filter: {
        key: "versionsStatus",
        options: [
          { value: "ok", label: "deep.status.ok" },
          { value: "pending", label: "deep.pending" },
          { value: "failed", label: "deep.status.failed" },
        ],
      },
      Cell: VersionStatus,
    },
    {
      key: "current",
      label: "col.currentVersion",
      Cell: ({ d }) => (d.currentVersionId ? <T v={d.currentVersionId} /> : <Key prefix="val" v={null} />),
    },
    { key: "size", label: "col.currentSize", sortKey: "size", Cell: ({ d }) => <MaybeBytes v={d.size} /> },
    {
      key: "returned",
      label: "col.versionBytesReturned",
      sortKey: "versionBytesReturned",
      Cell: ({ d }) => <MaybeBytes v={d.versionsStatus === "ok" ? d.versionBytesReturned : null} />,
    },
    {
      key: "historical",
      label: "col.historicalBytes",
      sortKey: "historicalBytes",
      Cell: ({ d }) => <MaybeBytes v={d.historicalBytes} />,
    },
    {
      key: "modified",
      label: "col.lastModified",
      sortKey: "lastModifiedDateTime",
      Cell: ({ d }) => <Dt v={d.lastModifiedDateTime} />,
    },
  ],
  "sharepoint.libraries_graph": [
    {
      key: "name",
      label: "col.displayName",
      sortKey: "name",
      Cell: ({ d }) => <span className="block min-w-40 break-words">{s(d.name)}</span>,
      text: (d) => s(d.name),
    },
    {
      key: "site",
      label: "sp.site",
      sortKey: "siteUrl",
      Cell: ({ d }) => <span className="block min-w-40 break-all text-xs">{s(d.siteName ?? d.siteUrl)}</span>,
    },
    {
      key: "used",
      label: "col.driveQuotaUsed",
      sortKey: "quotaUsedBytes",
      Cell: ({ d }) => <MaybeBytes v={d.quotaUsedBytes} />,
    },
    {
      key: "total",
      label: "col.driveQuotaTotal",
      sortKey: "quotaTotalBytes",
      Cell: ({ d }) => <MaybeBytes v={d.quotaTotalBytes} />,
    },
    {
      key: "deleted",
      label: "col.driveQuotaDeleted",
      sortKey: "quotaDeletedBytes",
      Cell: ({ d }) => <MaybeBytes v={d.quotaDeletedBytes} />,
    },
    {
      key: "modified",
      label: "col.lastModified",
      sortKey: "lastModifiedDateTime",
      Cell: ({ d }) => <Dt v={d.lastModifiedDateTime} />,
    },
  ],
  "sharepoint.recycle_bin_beta": [
    {
      key: "name",
      label: "col.displayName",
      sortKey: "name",
      Cell: ({ d }) => <span className="block min-w-40 break-words">{s(d.name)}</span>,
      text: (d) => s(d.name),
    },
    {
      key: "site",
      label: "sp.site",
      sortKey: "siteUrl",
      Cell: ({ d }) => <span className="block min-w-40 break-all text-xs">{s(d.siteName ?? d.siteUrl)}</span>,
    },
    {
      key: "from",
      label: "col.deletedFrom",
      Cell: ({ d }) => <span className="break-all text-xs">{s(d.deletedFromLocation)}</span>,
    },
    { key: "size", label: "col.size", sortKey: "size", Cell: ({ d }) => <MaybeBytes v={d.size} /> },
    {
      key: "deleted",
      label: "col.deleted",
      sortKey: "deletedDateTime",
      Cell: ({ d }) => <Dt v={d.deletedDateTime} />,
    },
    {
      key: "stage",
      label: "col.stage",
      Cell: () => {
        const { t } = useI18n();
        return <span className="text-muted-foreground">{t("deep.stageNotReported")}</span>;
      },
    },
  ],
  "groups.teams_activity": [
    {
      key: "name",
      label: "col.teamName",
      sortKey: "teamName",
      Cell: ({ d }) => <T v={d.teamName} />,
      text: (d) => s(d.teamName),
    },
    {
      key: "id",
      label: "col.reportKey",
      Cell: ({ d }) => (
        <span className="text-xs">
          {d.reportKeyFormat === "opaque" ? <Badge tone="neutral">{"opaque"}</Badge> : <T v={d.teamId} />}
        </span>
      ),
    },
    { key: "type", label: "col.teamType", Cell: ({ d }) => <T v={d.teamType} /> },
    {
      key: "users",
      label: "col.activeUsers",
      sortKey: "activeUsers",
      Cell: ({ d }) => <Num v={d.activeUsers} />,
    },
    {
      key: "last",
      label: "col.lastActivity",
      sortKey: "lastActivityDate",
      Cell: ({ d }) => <T v={d.lastActivityDate} />,
    },
    { key: "refresh", label: "col.reportDate", Cell: ({ d }) => <T v={d.reportRefreshDate} /> },
  ],
  "report_rows:groups.teams_activity": [
    {
      key: "row",
      label: "col.snapshotRow",
      Cell: ({ d }) => <Num v={d.rowNo} />,
      text: (d) => `#${s(d.rowNo)}`,
    },
    {
      key: "reason",
      label: "col.rowReason",
      filter: ROW_REASON_FILTER,
      Cell: ({ d }) => <Key prefix="rows.reason" v={d.reason} />,
    },
    { key: "name", label: "col.teamName", Cell: ({ d }) => <T v={d.teamName} /> },
    { key: "type", label: "col.teamType", Cell: ({ d }) => <T v={d.teamType} /> },
    { key: "users", label: "col.activeUsers", Cell: ({ d }) => <Num v={d.activeUsers} /> },
    { key: "last", label: "col.lastActivity", Cell: ({ d }) => <T v={d.lastActivityDate} /> },
    { key: "refresh", label: "col.reportDate", Cell: ({ d }) => <T v={d.reportRefreshDate} /> },
  ],
  "report_rows:sharepoint.site_usage": [
    {
      key: "row",
      label: "col.snapshotRow",
      Cell: ({ d }) => <Num v={d.rowNo} />,
      text: (d) => `#${s(d.rowNo)}`,
    },
    {
      key: "reason",
      label: "col.rowReason",
      filter: ROW_REASON_FILTER,
      Cell: ({ d }) => <Key prefix="rows.reason" v={d.reason} />,
    },
    { key: "url", label: "col.url", Cell: ConcealedUrl },
    { key: "template", label: "col.template", Cell: ({ d }) => <T v={d.rootWebTemplate} /> },
    { key: "used", label: "col.used", Cell: ({ d }) => <Bytes v={d.storageUsedBytes} /> },
    { key: "allocated", label: "col.quota", Cell: ({ d }) => <Bytes v={d.storageAllocatedBytes} /> },
    { key: "files", label: "col.items", Cell: ({ d }) => <Num v={d.fileCount} /> },
    { key: "last", label: "col.lastActivity", Cell: ({ d }) => <T v={d.lastActivityDate} /> },
    { key: "refresh", label: "col.reportDate", Cell: ({ d }) => <T v={d.reportRefreshDate} /> },
  ],
  "sharepoint.libraries": [
    {
      key: "title",
      label: "col.title",
      sortKey: "title",
      Cell: ({ d }) => (
        <span>
          {s(d.title)} {d.isPreservationHoldLibrary ? <Badge tone="info">PHL</Badge> : null}
        </span>
      ),
      text: (d) => s(d.title),
    },
    {
      key: "site",
      label: "sp.site",
      sortKey: "siteUrl",
      Cell: ({ d }) => <span className="break-all text-xs">{s(d.siteUrl)}</span>,
    },
    { key: "items", label: "col.items", sortKey: "itemCount", Cell: ({ d }) => <Num v={d.itemCount} /> },
    { key: "versioning", label: "col.versioning", Cell: ({ d }) => <YesNo v={d.versioningEnabled} /> },
    { key: "limit", label: "col.versionLimit", Cell: ({ d }) => <Num v={d.majorVersionLimit} /> },
  ],
  "sharepoint.recycle_bin": [
    {
      key: "name",
      label: "col.displayName",
      sortKey: "leafName",
      Cell: ({ d }) => (
        <span>
          {s(d.leafName)} {d.fromPreservationHold ? <Badge tone="info">PHL</Badge> : null}
        </span>
      ),
      text: (d) => s(d.leafName),
    },
    {
      key: "stage",
      label: "col.stage",
      filter: {
        key: "stage",
        options: [
          { value: "first", label: "val.first" },
          { value: "second", label: "val.second" },
        ],
      },
      Cell: ({ d }) => <Key prefix="val" v={d.stage} />,
    },
    { key: "size", label: "col.size", sortKey: "size", Cell: ({ d }) => <Bytes v={d.size} /> },
    { key: "deleted", label: "col.deleted", sortKey: "deletedUtc", Cell: ({ d }) => <Dt v={d.deletedUtc} /> },
    { key: "by", label: "col.deletedBy", Cell: ({ d }) => <T v={d.deletedByName} /> },
    {
      key: "loc",
      label: "col.location",
      Cell: ({ d }) => <span className="break-all text-xs">{s(d.dirName)}</span>,
    },
  ],
  "intune.managed_devices": [
    {
      key: "name",
      label: "col.device",
      sortKey: "deviceName",
      Cell: ({ d }) => <T v={d.deviceName} />,
      text: (d) => s(d.deviceName),
    },
    {
      key: "os",
      label: "col.os",
      sortKey: "operatingSystem",
      filter: {
        key: "operatingSystem",
        options: ["Windows", "macOS", "iOS", "Android"].map((v) => ({ value: v, label: v })),
      },
      Cell: ({ d }) => (
        <span>
          {s(d.operatingSystem)} <span className="text-xs text-muted-foreground">{s(d.osVersion)}</span>
        </span>
      ),
    },
    {
      key: "compliance",
      label: "col.compliance",
      filter: {
        key: "complianceState",
        options: ["compliant", "noncompliant", "inGracePeriod", "error", "conflict", "unknown"].map((v) => ({
          value: v,
          label: v,
        })),
      },
      Cell: ({ d }) => (
        <Badge
          tone={
            d.complianceState === "compliant"
              ? "success"
              : d.complianceState === "unknown"
                ? "neutral"
                : d.complianceState === "inGracePeriod"
                  ? "warning"
                  : "danger"
          }
        >
          {s(d.complianceState)}
        </Badge>
      ),
    },
    {
      key: "sync",
      label: "col.lastSyncCol",
      sortKey: "lastSyncDateTime",
      Cell: ({ d }) => <Dt v={d.lastSyncDateTime} />,
    },
    {
      key: "owner",
      label: "col.owner",
      sortKey: "userPrincipalName",
      Cell: ({ d }) => <T v={d.userPrincipalName} />,
    },
    { key: "own", label: "col.ownership", Cell: ({ d }) => <T v={d.ownerType} /> },
  ],
  "entra.registration": [
    {
      key: "upn",
      label: "col.upn",
      sortKey: "userPrincipalName",
      Cell: ({ d }) => <T v={d.userPrincipalName} />,
      text: (d) => s(d.userPrincipalName),
    },
    {
      key: "reg",
      label: "col.mfaRegistered",
      filter: yesNo("isMfaRegistered"),
      Cell: ({ d }) => <YesNo v={d.isMfaRegistered} />,
    },
    { key: "cap", label: "col.mfaCapable", Cell: ({ d }) => <YesNo v={d.isMfaCapable} /> },
    { key: "admin", label: "col.admin", filter: yesNo("isAdmin"), Cell: ({ d }) => <YesNo v={d.isAdmin} /> },
    {
      key: "methods",
      label: "col.methods",
      Cell: ({ d }) => (
        <span className="text-xs">{((d.methodsRegistered as string[]) ?? []).join(", ") || "-"}</span>
      ),
    },
  ],
  "entra.signin_failures": [
    {
      key: "upn",
      label: "col.upn",
      sortKey: "userPrincipalName",
      Cell: ({ d }) => <T v={d.userPrincipalName} />,
      text: (d) => s(d.userPrincipalName),
    },
    { key: "app", label: "col.app", sortKey: "appDisplayName", Cell: ({ d }) => <T v={d.appDisplayName} /> },
    {
      key: "code",
      label: "col.errorCode",
      sortKey: "errorCode",
      Cell: ({ d }) => <code className="text-xs">{s(d.errorCode)}</code>,
    },
    {
      key: "reason",
      label: "col.reason",
      Cell: ({ d }) => <span className="text-xs">{s(d.failureReason)}</span>,
    },
    {
      key: "time",
      label: "col.time",
      sortKey: "createdDateTime",
      Cell: ({ d }) => <Dt v={d.createdDateTime} />,
    },
  ],
  "entra.risky_users": [
    {
      key: "upn",
      label: "col.upn",
      sortKey: "userPrincipalName",
      Cell: ({ d }) => <T v={d.userPrincipalName} />,
      text: (d) => s(d.userPrincipalName),
    },
    {
      key: "risk",
      label: "col.risk",
      Cell: ({ d }) => (
        <SeverityBadge
          severity={d.riskLevel === "high" ? "high" : d.riskLevel === "medium" ? "medium" : "low"}
        />
      ),
    },
    {
      key: "upd",
      label: "col.time",
      sortKey: "riskLastUpdatedDateTime",
      Cell: ({ d }) => <Dt v={d.riskLastUpdatedDateTime} />,
    },
  ],
  "entra.privileged_roles": [
    {
      key: "role",
      label: "col.role",
      sortKey: "roleName",
      Cell: ({ d }) => <T v={d.roleName} />,
      text: (d) => s(d.roleName),
    },
    {
      key: "principal",
      label: "col.principal",
      sortKey: "principalName",
      Cell: ({ d }) => (
        <span>
          {s(d.principalName)} <span className="text-xs text-muted-foreground">{s(d.principalUpn)}</span>
        </span>
      ),
    },
    { key: "type", label: "col.kind", Cell: ({ d }) => <T v={d.principalType} /> },
    {
      key: "enabled",
      label: "col.accountEnabled",
      Cell: ({ d }) => <YesNo v={d.principalEnabled} yes="val.allowed" no="val.blocked" />,
    },
  ],
  "entra.conditional_access": [
    {
      key: "name",
      label: "col.displayName",
      sortKey: "displayName",
      Cell: ({ d }) => <T v={d.displayName} />,
      text: (d) => s(d.displayName),
    },
    {
      key: "state",
      label: "col.state",
      Cell: ({ d }) => <Badge tone={d.state === "enabled" ? "success" : "neutral"}>{s(d.state)}</Badge>,
    },
    {
      key: "controls",
      label: "col.policy",
      Cell: ({ d }) => (
        <span className="text-xs">{((d.builtInControls as string[]) ?? []).join(", ") || "-"}</span>
      ),
    },
  ],
  "groups.groups": [
    {
      key: "name",
      label: "col.displayName",
      sortKey: "displayName",
      Cell: ({ d }) => (
        <span>
          {s(d.displayName)} {d.isTeam ? <Badge tone="info">Teams</Badge> : null}
        </span>
      ),
      text: (d) => s(d.displayName),
    },
    {
      key: "kind",
      label: "col.kind",
      filter: {
        key: "kind",
        options: ["security", "microsoft365", "mail_enabled_security", "distribution"].map((v) => ({
          value: v,
          label: v,
        })),
      },
      Cell: ({ d }) => <T v={d.kind} />,
    },
    {
      key: "mem",
      label: "col.membership",
      filter: {
        key: "membershipType",
        options: [
          { value: "assigned", label: "assigned" },
          { value: "dynamic", label: "dynamic" },
        ],
      },
      Cell: ({ d }) => (
        <span>
          {s(d.membershipType)}
          {d.onPremisesSyncEnabled ? " (AD)" : ""}
        </span>
      ),
    },
    {
      key: "owners",
      label: "col.owners",
      sortKey: "ownerCount",
      // A number only when the owner read completed; otherwise the operation status, never 0.
      Cell: ({ d }) =>
        typeof d.ownerCount === "number" ? (
          d.ownerCount === 0 ? (
            <Badge tone="warning">0</Badge>
          ) : (
            <Num v={d.ownerCount} />
          )
        ) : (
          <OpStatus v={d.ownerStatus} />
        ),
    },
    {
      key: "members",
      label: "col.members",
      sortKey: "memberCount",
      Cell: ({ d }) =>
        typeof d.memberCount === "number" ? <Num v={d.memberCount} /> : <OpStatus v={d.memberCountStatus} />,
    },
  ],
  "exchange.shared_mailboxes": [
    {
      key: "name",
      label: "col.displayName",
      sortKey: "displayName",
      Cell: ({ d }) => <T v={d.displayName} />,
      text: (d) => s(d.displayName),
    },
    {
      key: "mail",
      label: "col.email",
      sortKey: "primarySmtpAddress",
      Cell: ({ d }) => <T v={d.primarySmtpAddress} />,
    },
    { key: "size", label: "col.mailboxSize", Cell: ({ d }) => <Bytes v={d.usedBytes} /> },
    {
      key: "quota",
      label: "col.mailboxQuota",
      Cell: function Q({ d }) {
        const { t } = useI18n();
        return d.quotaUnlimited ? <span>{t("val.unlimited")}</span> : <Bytes v={d.quotaBytes} />;
      },
    },
    {
      key: "pct",
      label: "col.usedPercent",
      sortKey: "usedPercent",
      Cell: ({ d }) => <Pct v={d.usedPercent} />,
    },
    { key: "items", label: "col.items", sortKey: "itemCount", Cell: ({ d }) => <Num v={d.itemCount} /> },
    { key: "archive", label: "col.archive", Cell: ({ d }) => <T v={d.archiveStatus} /> },
  ],
  "apps.applications": [
    {
      key: "name",
      label: "col.displayName",
      sortKey: "displayName",
      Cell: ({ d }) => <T v={d.displayName} />,
      text: (d) => s(d.displayName),
    },
    {
      key: "aud",
      label: "col.audience",
      Cell: ({ d }) => <span className="text-xs">{s(d.signInAudience)}</span>,
    },
    {
      key: "next",
      label: "col.nextExpiry",
      sortKey: "nextExpiry",
      Cell: ({ d }) =>
        d.nextExpiry ? (
          <span className="inline-flex items-center gap-2">
            <Dt v={d.nextExpiry} />
            <DaysLeft iso={d.nextExpiry} />
          </span>
        ) : d.lastExpired ? (
          <DaysLeft iso={d.lastExpired} />
        ) : (
          <span>-</span>
        ),
    },
    {
      key: "creds",
      label: "col.credentials",
      Cell: ({ d }) => <Num v={((d.credentials as unknown[]) ?? []).length} />,
    },
    {
      key: "owners",
      label: "col.owners",
      sortKey: "ownerCount",
      Cell: ({ d }) => (d.ownerCount === 0 ? <Badge tone="warning">0</Badge> : <Num v={d.ownerCount} />),
    },
  ],
  "apps.service_principals": [
    {
      key: "name",
      label: "col.displayName",
      sortKey: "displayName",
      Cell: ({ d }) => <T v={d.displayName} />,
      text: (d) => s(d.displayName),
    },
    { key: "type", label: "col.spType", Cell: ({ d }) => <T v={d.servicePrincipalType} /> },
    {
      key: "enabled",
      label: "col.accountEnabled",
      Cell: ({ d }) => <YesNo v={d.accountEnabled} yes="val.allowed" no="val.blocked" />,
    },
    {
      key: "next",
      label: "col.nextExpiry",
      sortKey: "nextExpiry",
      Cell: ({ d }) => (d.nextExpiry ? <DaysLeft iso={d.nextExpiry} /> : <span>-</span>),
    },
    {
      key: "saml",
      label: "col.saml",
      Cell: ({ d }) =>
        d.samlSigningCertificateEnd ? (
          <span className="inline-flex items-center gap-2">
            <Dt v={d.samlSigningCertificateEnd} />
            <DaysLeft iso={d.samlSigningCertificateEnd} />
          </span>
        ) : (
          <span>-</span>
        ),
    },
  ],
  "defender.alerts": [
    { key: "title", label: "col.title", Cell: ({ d }) => <T v={d.title} />, text: (d) => s(d.title) },
    {
      key: "sev",
      label: "col.severity",
      filter: {
        key: "severity",
        options: [
          { value: "high", label: "sev.high" },
          { value: "medium", label: "sev.medium" },
        ],
      },
      Cell: ({ d }) => <SeverityBadge severity={String(d.severity)} />,
    },
    { key: "status", label: "col.status", Cell: ({ d }) => <T v={d.status} /> },
    {
      key: "src",
      label: "col.serviceSource",
      Cell: ({ d }) => <span className="text-xs">{s(d.serviceSource)}</span>,
    },
    {
      key: "created",
      label: "col.created",
      sortKey: "createdDateTime",
      Cell: ({ d }) => <Dt v={d.createdDateTime} />,
    },
    {
      key: "link",
      label: "alerts.open",
      Cell: function L({ d }) {
        const { t } = useI18n();
        return typeof d.alertWebUrl === "string" &&
          d.alertWebUrl.startsWith("https://security.microsoft.com/") ? (
          <a
            href={d.alertWebUrl}
            target="_blank"
            rel="noreferrer noopener"
            className="inline-flex items-center gap-1 text-xs"
          >
            {t("alerts.open")}
            <ExternalLink className="size-3" aria-hidden />
          </a>
        ) : (
          <span>-</span>
        );
      },
    },
  ],
  "defender.incidents": [
    {
      key: "name",
      label: "col.title",
      Cell: ({ d }) => <T v={d.displayName} />,
      text: (d) => s(d.displayName),
    },
    { key: "sev", label: "col.severity", Cell: ({ d }) => <SeverityBadge severity={String(d.severity)} /> },
    { key: "status", label: "col.status", Cell: ({ d }) => <T v={d.status} /> },
    {
      key: "created",
      label: "col.created",
      sortKey: "createdDateTime",
      Cell: ({ d }) => <Dt v={d.createdDateTime} />,
    },
  ],
};
