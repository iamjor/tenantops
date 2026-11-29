import "server-only";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { db, schema } from "../db/client";
import { currentItems, freshness } from "../inventory/store";
import { capabilityMatrix } from "../microsoft/capabilities";
import { SOURCES, type Module } from "../microsoft/catalog";
import type { Actor, WorkspaceAccess } from "../rbac/access";
import { effectiveSettings } from "../workspace/service";

/** Server-side summaries for the dashboard. Unavailable sources are reported, never zeroed. */
export async function dashboardData(actor: Actor, access: WorkspaceAccess) {
  const ws = access.workspace.id;
  const [conn] = await db()
    .select()
    .from(schema.tenantConnections)
    .where(eq(schema.tenantConnections.workspaceId, ws))
    .limit(1);
  if (!conn) return null;
  const fresh = await freshness(conn.id);
  const caps = new Map((await capabilityMatrix(actor, ws)).map((c) => [c.capability, c.state]));
  const has = (src: string) => Boolean(fresh.get(src)?.lastSuccessAt);
  const settings = effectiveSettings(access.workspace.settings);

  const services = has("m365.service_health") ? await currentItems(conn.id, "m365.service_health") : null;
  const issues = has("m365.service_issues") ? await currentItems(conn.id, "m365.service_issues") : null;
  const skus = has("m365.subscribed_skus")
    ? (await currentItems(conn.id, "m365.subscribed_skus"))
        .map((s) => s.data)
        .filter((s) => Number(s.enabled ?? 0) > 0 || Number(s.suspended ?? 0) > 0)
    : null;
  const storage = has("sharepoint.storage")
    ? (await currentItems(conn.id, "sharepoint.storage"))
        .map((s) => s.data)
        .filter((s) => typeof s.usedPercent === "number")
        .sort((a, b) => Number(b.usedPercent) - Number(a.usedPercent))
        .slice(0, 5)
    : null;
  const devices = has("intune.managed_devices")
    ? (await currentItems(conn.id, "intune.managed_devices")).map((d) => String(d.data.complianceState))
    : null;
  const apps =
    has("apps.applications") || has("apps.service_principals")
      ? [
          ...(await currentItems(conn.id, "apps.applications")),
          ...(await currentItems(conn.id, "apps.service_principals")),
        ]
          .map((a) => a.data)
          .filter(
            (a) =>
              a.nextExpiry &&
              Date.parse(String(a.nextExpiry)) - Date.now() < settings.credentialExpiryWarnDays * 86_400_000,
          )
          .sort((a, b) => Date.parse(String(a.nextExpiry)) - Date.parse(String(b.nextExpiry)))
          .slice(0, 5)
      : null;

  const findingWhere = [
    eq(schema.findings.workspaceId, ws),
    inArray(schema.findings.status, ["open", "acknowledged"]),
    inArray(schema.findings.severity, ["critical", "high"]),
  ];
  if (!access.capabilities.has("tenant.security.read"))
    findingWhere.push(eq(schema.findings.securitySensitive, false));
  const urgent = await db()
    .select()
    .from(schema.findings)
    .where(and(...findingWhere))
    .orderBy(desc(schema.findings.lastSeenAt))
    .limit(6);
  const jobs = await db()
    .select({
      id: schema.jobs.id,
      type: schema.jobs.type,
      state: schema.jobs.state,
      createdAt: schema.jobs.createdAt,
    })
    .from(schema.jobs)
    .where(eq(schema.jobs.workspaceId, ws))
    .orderBy(desc(schema.jobs.createdAt))
    .limit(6);

  const modules: Module[] = [
    "overview",
    "licensing",
    "sharepoint",
    "intune",
    "entra",
    "groups",
    "exchange",
    "apps",
    "defender",
  ];
  const coverage = modules.map((m) => {
    const srcs = SOURCES.filter(
      (s) =>
        s.module === m &&
        s.scope === "tenant" &&
        (!s.securitySensitive || access.capabilities.has("tenant.security.read")),
    );
    return {
      module: m,
      sources: srcs.map((s) => ({
        key: s.key,
        lastSuccessAt: fresh.get(s.key)?.lastSuccessAt?.toISOString() ?? null,
        lastStatus: fresh.get(s.key)?.lastStatus ?? null,
        capability: caps.get(s.key) ?? "unknown",
      })),
    };
  });
  const [{ n: snapshots } = { n: 0 }] = await db()
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.inventorySnapshots)
    .where(eq(schema.inventorySnapshots.connectionId, conn.id));
  const configured =
    access.workspace.mode === "demo"
      ? Boolean(conn.tenantId)
      : Boolean(conn.tenantId && conn.readClientId && conn.readCertRef);
  return {
    configured,
    hasData: snapshots > 0,
    services,
    issues,
    skus,
    storage,
    devices,
    apps,
    urgent,
    jobs,
    coverage,
    warnPercent: settings.storageWarnPercent,
  };
}
