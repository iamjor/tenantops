import { and, desc, eq, inArray, isNull, like, ne, sql, type SQL } from "drizzle-orm";
import { db, schema } from "../db/client";
import { DomainError, notFound } from "../errors";
import { requireWorkspaceCap, type Actor } from "../rbac/access";
import { SOURCES, sourceDef } from "../microsoft/catalog";
import { enrichSites, RELATED_SOURCES, safeFreshness } from "./sites";

export type InventoryRecord = { externalId: string; data: Record<string, unknown> };
export type SnapshotRow = typeof schema.inventorySnapshots.$inferSelect;

const UPSERT_BATCH = 200;

export async function beginSnapshot(
  workspaceId: string,
  connectionId: string,
  source: string,
  jobId: string | null,
): Promise<string> {
  const [s] = await db()
    .insert(schema.inventorySnapshots)
    .values({ workspaceId, connectionId, source, status: "running", jobId })
    .returning({ id: schema.inventorySnapshots.id });
  return s!.id;
}

export async function upsertItems(
  snapshotId: string,
  workspaceId: string,
  connectionId: string,
  source: string,
  items: InventoryRecord[],
): Promise<void> {
  for (let i = 0; i < items.length; i += UPSERT_BATCH) {
    const batch = items.slice(i, i + UPSERT_BATCH);
    // Duplicate ids within a page would violate ON CONFLICT semantics; keep the last occurrence.
    const unique = [...new Map(batch.map((b) => [b.externalId, b])).values()];
    await db()
      .insert(schema.inventoryItems)
      .values(
        unique.map((it) => ({
          workspaceId,
          connectionId,
          source,
          externalId: it.externalId.slice(0, 400),
          data: it.data,
          lastSnapshotId: snapshotId,
        })),
      )
      .onConflictDoUpdate({
        target: [
          schema.inventoryItems.connectionId,
          schema.inventoryItems.source,
          schema.inventoryItems.externalId,
        ],
        set: {
          data: sql`excluded.data`,
          lastSeenAt: sql`now()`,
          lastSnapshotId: snapshotId,
          missingSince: null,
        },
      });
  }
}

/**
 * Completes a snapshot. Only a complete snapshot marks unseen items as missing (never deleted),
 * optionally restricted to a scope prefix for site-scoped sources. Partial or failed snapshots
 * leave existing items and findings untouched so a source failure never looks like "no issues".
 */
export async function finishSnapshot(
  snapshotId: string,
  outcome: {
    status: "complete" | "partial" | "failed" | "cancelled";
    itemCount: number;
    coverage?: Record<string, unknown>;
    error?: Record<string, unknown>;
    scopePrefixes?: string[];
  },
): Promise<void> {
  const [snap] = await db()
    .update(schema.inventorySnapshots)
    .set({
      status: outcome.status,
      completedAt: new Date(),
      itemCount: outcome.itemCount,
      coverage: outcome.coverage ?? {},
      error: outcome.error ?? null,
    })
    .where(eq(schema.inventorySnapshots.id, snapshotId))
    .returning();
  if (!snap || outcome.status !== "complete") return;
  const scopeWhere: SQL[] = [];
  if (outcome.scopePrefixes?.length) {
    scopeWhere.push(
      sql`(${sql.join(
        outcome.scopePrefixes.map(
          (p) => sql`${schema.inventoryItems.externalId} LIKE ${p.replace(/[%_\\]/g, (m) => `\\${m}`) + "%"}`,
        ),
        sql` OR `,
      )})`,
    );
  }
  await db()
    .update(schema.inventoryItems)
    .set({ missingSince: new Date() })
    .where(
      and(
        eq(schema.inventoryItems.connectionId, snap.connectionId),
        eq(schema.inventoryItems.source, snap.source),
        ne(schema.inventoryItems.lastSnapshotId, snapshotId),
        isNull(schema.inventoryItems.missingSince),
        ...scopeWhere,
      ),
    );
}

export type Freshness = {
  source: string;
  lastSuccessAt: Date | null;
  lastAttemptAt: Date | null;
  lastStatus: SnapshotRow["status"] | null;
  coverage: Record<string, unknown>;
  error: Record<string, unknown> | null;
};

export async function freshness(connectionId: string, sources?: string[]): Promise<Map<string, Freshness>> {
  const keys = sources ?? SOURCES.map((s) => s.key);
  const rows = await db().execute<{
    source: string;
    last_success: Date | null;
    last_attempt: Date | null;
    last_status: SnapshotRow["status"] | null;
    coverage: Record<string, unknown> | null;
    error: Record<string, unknown> | null;
  }>(sql`
    SELECT s.source,
      (SELECT max(completed_at) FROM inventory_snapshots x WHERE x.connection_id = ${connectionId} AND x.source = s.source AND x.status = 'complete') AS last_success,
      s.started_at AS last_attempt, s.status AS last_status, s.coverage, s.error
    FROM (
      SELECT DISTINCT ON (source) source, started_at, status, coverage, error
      FROM inventory_snapshots WHERE connection_id = ${connectionId}
      ORDER BY source, started_at DESC
    ) s`);
  const map = new Map<string, Freshness>();
  for (const k of keys)
    map.set(k, {
      source: k,
      lastSuccessAt: null,
      lastAttemptAt: null,
      lastStatus: null,
      coverage: {},
      error: null,
    });
  for (const r of rows) {
    if (!map.has(r.source)) continue;
    map.set(r.source, {
      source: r.source,
      lastSuccessAt: r.last_success ? new Date(r.last_success) : null,
      lastAttemptAt: r.last_attempt ? new Date(r.last_attempt) : null,
      lastStatus: r.last_status,
      coverage: r.coverage ?? {},
      error: r.error,
    });
  }
  return map;
}

// ------------------------------------------------------------------------------------------
// Authorized queries with whitelisted fields
// ------------------------------------------------------------------------------------------

export type FieldDef = { key: string; path: string[]; type: "text" | "number" | "date" | "bool" };

/** Fields that can be searched, filtered and sorted, per source. Anything else is rejected. */
export const QUERY_FIELDS: Record<string, FieldDef[]> = {
  "m365.users": [
    { key: "displayName", path: ["displayName"], type: "text" },
    { key: "userPrincipalName", path: ["userPrincipalName"], type: "text" },
    { key: "userType", path: ["userType"], type: "text" },
    { key: "accountEnabled", path: ["accountEnabled"], type: "bool" },
    { key: "lastSuccessfulSignIn", path: ["signInActivity", "lastSuccessfulSignInDateTime"], type: "date" },
    { key: "createdDateTime", path: ["createdDateTime"], type: "date" },
    { key: "licenseCount", path: ["licenseCount"], type: "number" },
    { key: "onPremisesSyncEnabled", path: ["onPremisesSyncEnabled"], type: "bool" },
    { key: "inactivityState", path: ["inactivityState"], type: "text" },
  ],
  "m365.deleted_users": [
    { key: "displayName", path: ["displayName"], type: "text" },
    { key: "userPrincipalName", path: ["userPrincipalName"], type: "text" },
    { key: "deletedDateTime", path: ["deletedDateTime"], type: "date" },
  ],
  "m365.subscribed_skus": [
    { key: "skuPartNumber", path: ["skuPartNumber"], type: "text" },
    { key: "capabilityStatus", path: ["capabilityStatus"], type: "text" },
    { key: "consumedUnits", path: ["consumedUnits"], type: "number" },
    { key: "available", path: ["available"], type: "number" },
  ],
  "m365.service_health": [
    { key: "service", path: ["service"], type: "text" },
    { key: "status", path: ["status"], type: "text" },
  ],
  "m365.service_issues": [
    { key: "title", path: ["title"], type: "text" },
    { key: "service", path: ["service"], type: "text" },
    { key: "classification", path: ["classification"], type: "text" },
    { key: "status", path: ["status"], type: "text" },
    { key: "startDateTime", path: ["startDateTime"], type: "date" },
  ],
  "m365.office_activations": [
    { key: "userPrincipalName", path: ["userPrincipalName"], type: "text" },
    { key: "productType", path: ["productType"], type: "text" },
    { key: "windows", path: ["windows"], type: "number" },
    { key: "mac", path: ["mac"], type: "number" },
  ],
  "sharepoint.sites": [
    { key: "displayName", path: ["displayName"], type: "text" },
    { key: "webUrl", path: ["webUrl"], type: "text" },
    { key: "lastModifiedDateTime", path: ["lastModifiedDateTime"], type: "date" },
  ],
  "sharepoint.storage": [
    { key: "title", path: ["title"], type: "text" },
    { key: "url", path: ["url"], type: "text" },
    { key: "template", path: ["template"], type: "text" },
    { key: "storageUsedMB", path: ["storageUsedMB"], type: "number" },
    { key: "storageQuotaMB", path: ["storageQuotaMB"], type: "number" },
    { key: "usedPercent", path: ["usedPercent"], type: "number" },
  ],
  "sharepoint.site_usage": [
    { key: "siteId", path: ["siteId"], type: "text" },
    { key: "siteUrl", path: ["siteUrl"], type: "text" },
    { key: "urlConcealed", path: ["urlConcealed"], type: "bool" },
    { key: "rootWebTemplate", path: ["rootWebTemplate"], type: "text" },
    { key: "storageAllocatedBytes", path: ["storageAllocatedBytes"], type: "number" },
    { key: "reportRefreshDate", path: ["reportRefreshDate"], type: "text" },
    { key: "storageUsedBytes", path: ["storageUsedBytes"], type: "number" },
    { key: "lastActivityDate", path: ["lastActivityDate"], type: "text" },
  ],
  "sharepoint.file_versions": [
    { key: "name", path: ["name"], type: "text" },
    { key: "siteUrl", path: ["siteUrl"], type: "text" },
    { key: "driveName", path: ["driveName"], type: "text" },
    { key: "path", path: ["path"], type: "text" },
    { key: "versionsStatus", path: ["versionsStatus"], type: "text" },
    { key: "currentVersionId", path: ["currentVersionId"], type: "text" },
    { key: "versionCount", path: ["versionCount"], type: "number" },
    { key: "size", path: ["size"], type: "number" },
    { key: "versionBytesReturned", path: ["versionBytesReturned"], type: "number" },
    { key: "historicalBytes", path: ["historicalBytes"], type: "number" },
    { key: "lastModifiedDateTime", path: ["lastModifiedDateTime"], type: "date" },
  ],
  "sharepoint.libraries_graph": [
    { key: "name", path: ["name"], type: "text" },
    { key: "siteUrl", path: ["siteUrl"], type: "text" },
    { key: "quotaUsedBytes", path: ["quotaUsedBytes"], type: "number" },
    { key: "quotaTotalBytes", path: ["quotaTotalBytes"], type: "number" },
    { key: "quotaDeletedBytes", path: ["quotaDeletedBytes"], type: "number" },
    { key: "quotaState", path: ["quotaState"], type: "text" },
    { key: "lastModifiedDateTime", path: ["lastModifiedDateTime"], type: "date" },
  ],
  "sharepoint.recycle_bin_beta": [
    { key: "name", path: ["name"], type: "text" },
    { key: "siteUrl", path: ["siteUrl"], type: "text" },
    { key: "deletedFromLocation", path: ["deletedFromLocation"], type: "text" },
    { key: "size", path: ["size"], type: "number" },
    { key: "deletedDateTime", path: ["deletedDateTime"], type: "date" },
  ],
  "groups.teams_activity": [
    { key: "teamName", path: ["teamName"], type: "text" },
    { key: "teamType", path: ["teamType"], type: "text" },
    { key: "activeUsers", path: ["activeUsers"], type: "number" },
    { key: "lastActivityDate", path: ["lastActivityDate"], type: "text" },
    { key: "reportRefreshDate", path: ["reportRefreshDate"], type: "text" },
  ],
  "sharepoint.libraries": [
    { key: "title", path: ["title"], type: "text" },
    { key: "siteUrl", path: ["siteUrl"], type: "text" },
    { key: "itemCount", path: ["itemCount"], type: "number" },
  ],
  "sharepoint.recycle_bin": [
    { key: "leafName", path: ["leafName"], type: "text" },
    { key: "siteUrl", path: ["siteUrl"], type: "text" },
    { key: "stage", path: ["stage"], type: "text" },
    { key: "size", path: ["size"], type: "number" },
    { key: "deletedUtc", path: ["deletedUtc"], type: "date" },
  ],
  "intune.managed_devices": [
    { key: "deviceName", path: ["deviceName"], type: "text" },
    { key: "operatingSystem", path: ["operatingSystem"], type: "text" },
    { key: "complianceState", path: ["complianceState"], type: "text" },
    { key: "userPrincipalName", path: ["userPrincipalName"], type: "text" },
    { key: "lastSyncDateTime", path: ["lastSyncDateTime"], type: "date" },
    { key: "managementState", path: ["managementState"], type: "text" },
  ],
  "entra.registration": [
    { key: "userPrincipalName", path: ["userPrincipalName"], type: "text" },
    { key: "isMfaRegistered", path: ["isMfaRegistered"], type: "bool" },
    { key: "isMfaCapable", path: ["isMfaCapable"], type: "bool" },
    { key: "isAdmin", path: ["isAdmin"], type: "bool" },
    { key: "userType", path: ["userType"], type: "text" },
  ],
  "entra.signin_failures": [
    { key: "userPrincipalName", path: ["userPrincipalName"], type: "text" },
    { key: "appDisplayName", path: ["appDisplayName"], type: "text" },
    { key: "errorCode", path: ["errorCode"], type: "number" },
    { key: "createdDateTime", path: ["createdDateTime"], type: "date" },
  ],
  "entra.risky_users": [
    { key: "userPrincipalName", path: ["userPrincipalName"], type: "text" },
    { key: "riskLevel", path: ["riskLevel"], type: "text" },
    { key: "riskLastUpdatedDateTime", path: ["riskLastUpdatedDateTime"], type: "date" },
  ],
  "entra.privileged_roles": [
    { key: "roleName", path: ["roleName"], type: "text" },
    { key: "principalName", path: ["principalName"], type: "text" },
  ],
  "entra.conditional_access": [
    { key: "displayName", path: ["displayName"], type: "text" },
    { key: "state", path: ["state"], type: "text" },
  ],
  "groups.groups": [
    { key: "displayName", path: ["displayName"], type: "text" },
    { key: "kind", path: ["kind"], type: "text" },
    { key: "membershipType", path: ["membershipType"], type: "text" },
    { key: "ownerCount", path: ["ownerCount"], type: "number" },
    { key: "memberCount", path: ["memberCount"], type: "number" },
    { key: "isTeam", path: ["isTeam"], type: "bool" },
  ],
  "exchange.shared_mailboxes": [
    { key: "displayName", path: ["displayName"], type: "text" },
    { key: "primarySmtpAddress", path: ["primarySmtpAddress"], type: "text" },
    { key: "usedPercent", path: ["usedPercent"], type: "number" },
    { key: "itemCount", path: ["itemCount"], type: "number" },
  ],
  "apps.applications": [
    { key: "displayName", path: ["displayName"], type: "text" },
    { key: "nextExpiry", path: ["nextExpiry"], type: "date" },
    { key: "signInAudience", path: ["signInAudience"], type: "text" },
    { key: "ownerCount", path: ["ownerCount"], type: "number" },
  ],
  "apps.service_principals": [
    { key: "displayName", path: ["displayName"], type: "text" },
    { key: "nextExpiry", path: ["nextExpiry"], type: "date" },
    { key: "servicePrincipalType", path: ["servicePrincipalType"], type: "text" },
    { key: "accountEnabled", path: ["accountEnabled"], type: "bool" },
  ],
  "defender.alerts": [
    { key: "title", path: ["title"], type: "text" },
    { key: "severity", path: ["severity"], type: "text" },
    { key: "status", path: ["status"], type: "text" },
    { key: "serviceSource", path: ["serviceSource"], type: "text" },
    { key: "createdDateTime", path: ["createdDateTime"], type: "date" },
  ],
  "defender.incidents": [
    { key: "displayName", path: ["displayName"], type: "text" },
    { key: "severity", path: ["severity"], type: "text" },
    { key: "status", path: ["status"], type: "text" },
    { key: "createdDateTime", path: ["createdDateTime"], type: "date" },
  ],
};

function jsonPath(f: FieldDef): SQL {
  const path = `{${f.path.join(",")}}`;
  return sql`(${schema.inventoryItems.data} #>> ${path}::text[])`;
}

function typed(f: FieldDef): SQL {
  const p = jsonPath(f);
  if (f.type === "number") return sql`(CASE WHEN ${p} ~ '^-?[0-9.]+$' THEN ${p}::numeric END)`;
  if (f.type === "date") return sql`(CASE WHEN ${p} ~ '^[0-9]{4}-' THEN ${p}::timestamptz END)`;
  return p;
}

export type InventoryQuery = {
  q?: string;
  sort?: string;
  dir?: "asc" | "desc";
  page?: number;
  pageSize?: number;
  filters?: Record<string, string>;
  includeMissing?: boolean;
  scopePrefix?: string;
};

/** Lists current inventory for a source with whitelisted search/filter/sort and bounded pagination. */
export async function listInventory(
  actor: Actor,
  workspaceId: string,
  source: string,
  q: InventoryQuery = {},
) {
  const def = sourceDef(source);
  const access = await requireWorkspaceCap(actor, workspaceId, "tenant.read");
  if (def.securitySensitive && !access.capabilities.has("tenant.security.read"))
    throw new DomainError("forbidden", "missing_capability:tenant.security.read");
  const [conn] = await db()
    .select({ id: schema.tenantConnections.id })
    .from(schema.tenantConnections)
    .where(eq(schema.tenantConnections.workspaceId, workspaceId))
    .limit(1);
  if (!conn) throw notFound();
  const fields = QUERY_FIELDS[source] ?? [];
  const where: SQL[] = [
    eq(schema.inventoryItems.connectionId, conn.id),
    eq(schema.inventoryItems.workspaceId, workspaceId),
    eq(schema.inventoryItems.source, source),
  ];
  if (!q.includeMissing) where.push(isNull(schema.inventoryItems.missingSince));
  if (q.scopePrefix)
    where.push(
      like(schema.inventoryItems.externalId, q.scopePrefix.replace(/[%_\\]/g, (m) => `\\${m}`) + "%"),
    );
  if (q.q && q.q.trim()) {
    const term = `%${q.q
      .trim()
      .slice(0, 100)
      .replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
    const textFields = fields.filter((f) => f.type === "text");
    if (textFields.length)
      where.push(
        sql`(${sql.join(
          textFields.map((f) => sql`${jsonPath(f)} ILIKE ${term}`),
          sql` OR `,
        )})`,
      );
  }
  for (const [k, v] of Object.entries(q.filters ?? {})) {
    const f = fields.find((x) => x.key === k);
    if (!f) throw new DomainError("validation_failed", "unknown_filter", { field: k });
    if (typeof v !== "string" || v.length > 100)
      throw new DomainError("validation_failed", "invalid_filter", { field: k });
    if (f.type === "bool") where.push(sql`${jsonPath(f)} = ${v === "true" ? "true" : "false"}`);
    else where.push(sql`${jsonPath(f)} = ${v}`);
  }
  const pageSize = Math.min(Math.max(q.pageSize ?? 50, 1), 200);
  const page = Math.min(Math.max(q.page ?? 1, 1), 10_000);
  const sortField = fields.find((f) => f.key === q.sort);
  if (q.sort && !sortField) throw new DomainError("validation_failed", "unknown_sort", { field: q.sort });
  const order = sortField
    ? q.dir === "desc"
      ? sql`${typed(sortField)} DESC NULLS LAST`
      : sql`${typed(sortField)} ASC NULLS LAST`
    : sql`${schema.inventoryItems.externalId} ASC`;
  const rows = await db()
    .select({
      externalId: schema.inventoryItems.externalId,
      data: schema.inventoryItems.data,
      lastSeenAt: schema.inventoryItems.lastSeenAt,
      missingSince: schema.inventoryItems.missingSince,
    })
    .from(schema.inventoryItems)
    .where(and(...where))
    .orderBy(order)
    .limit(pageSize + 1)
    .offset((page - 1) * pageSize);
  const [total] = await db()
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.inventoryItems)
    .where(and(...where));
  const related = RELATED_SOURCES[source] ?? [];
  const fresh = await freshness(conn.id, [source, ...related]);
  const page0 = rows.slice(0, pageSize);
  const items = source === "sharepoint.sites" ? await enrichSites(conn.id, page0) : page0;
  return {
    items,
    hasMore: rows.length > pageSize,
    total: Number(total?.n ?? 0),
    page,
    pageSize,
    freshness: safeFreshness(fresh.get(source)!),
    // Optional detail sources keep their own status and time (for example storage for sites).
    related: related.map((r) => safeFreshness(fresh.get(r)!)),
    connectionId: conn.id,
  };
}

export async function getInventoryItem(
  actor: Actor,
  workspaceId: string,
  source: string,
  externalId: string,
) {
  const def = sourceDef(source);
  const access = await requireWorkspaceCap(actor, workspaceId, "tenant.read");
  if (def.securitySensitive && !access.capabilities.has("tenant.security.read"))
    throw new DomainError("forbidden", "missing_capability:tenant.security.read");
  const [row] = await db()
    .select()
    .from(schema.inventoryItems)
    .where(
      and(
        eq(schema.inventoryItems.workspaceId, workspaceId),
        eq(schema.inventoryItems.source, source),
        eq(schema.inventoryItems.externalId, externalId),
      ),
    )
    .limit(1);
  if (!row) throw notFound();
  return row;
}

/** Internal (worker/domain) read of all current items for a source; bounded. */
export async function currentItems(connectionId: string, source: string, limit = 100_000) {
  return db()
    .select({ externalId: schema.inventoryItems.externalId, data: schema.inventoryItems.data })
    .from(schema.inventoryItems)
    .where(
      and(
        eq(schema.inventoryItems.connectionId, connectionId),
        eq(schema.inventoryItems.source, source),
        isNull(schema.inventoryItems.missingSince),
      ),
    )
    .limit(limit);
}

export async function recentSnapshots(connectionId: string, limit = 50) {
  return db()
    .select()
    .from(schema.inventorySnapshots)
    .where(eq(schema.inventorySnapshots.connectionId, connectionId))
    .orderBy(desc(schema.inventorySnapshots.startedAt))
    .limit(limit);
}

export async function itemsByIds(connectionId: string, source: string, ids: string[]) {
  if (ids.length === 0) return [];
  return db()
    .select()
    .from(schema.inventoryItems)
    .where(
      and(
        eq(schema.inventoryItems.connectionId, connectionId),
        eq(schema.inventoryItems.source, source),
        inArray(schema.inventoryItems.externalId, ids.slice(0, 1000)),
      ),
    );
}

/** Most recent snapshot (any status) of a source, used to check prerequisite sources. */
export async function latestSnapshot(connectionId: string, source: string): Promise<SnapshotRow | null> {
  const [s] = await db()
    .select()
    .from(schema.inventorySnapshots)
    .where(
      and(
        eq(schema.inventorySnapshots.connectionId, connectionId),
        eq(schema.inventorySnapshots.source, source),
      ),
    )
    .orderBy(desc(schema.inventorySnapshots.startedAt))
    .limit(1);
  return s ?? null;
}

/**
 * The still-running snapshot a resumed job started for this source, or null. Resuming into the
 * same snapshot keeps records collected before the interruption or continuation; a replacement
 * snapshot would hold only the remaining records and, when complete, mark the earlier ones missing.
 */
export async function resumableSnapshot(
  snapshotId: unknown,
  jobId: string,
  connectionId: string,
  source: string,
): Promise<string | null> {
  if (typeof snapshotId !== "string" || !/^[0-9a-f-]{36}$/i.test(snapshotId)) return null;
  const [s] = await db()
    .select({ id: schema.inventorySnapshots.id })
    .from(schema.inventorySnapshots)
    .where(
      and(
        eq(schema.inventorySnapshots.id, snapshotId),
        eq(schema.inventorySnapshots.jobId, jobId),
        eq(schema.inventorySnapshots.connectionId, connectionId),
        eq(schema.inventorySnapshots.source, source),
        eq(schema.inventorySnapshots.status, "running"),
      ),
    )
    .limit(1);
  return s?.id ?? null;
}

/** Distinct records written by one snapshot (stable across resumes and repeated pages). */
export async function snapshotItemCount(snapshotId: string, connectionId: string, source: string) {
  const [r] = await db()
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.inventoryItems)
    .where(
      and(
        eq(schema.inventoryItems.connectionId, connectionId),
        eq(schema.inventoryItems.source, source),
        eq(schema.inventoryItems.lastSnapshotId, snapshotId),
      ),
    );
  return Number(r?.n ?? 0);
}

/**
 * Closes snapshots a job left running when it ends without finishing them: cancelled while
 * deferred, or stopped by the framework. Items stay; only complete snapshots mark items missing.
 */
export async function closeRunningSnapshots(jobId: string, status: "cancelled" | "failed") {
  await db()
    .update(schema.inventorySnapshots)
    .set({ status, completedAt: new Date() })
    .where(and(eq(schema.inventorySnapshots.jobId, jobId), eq(schema.inventorySnapshots.status, "running")));
}

/**
 * Records of one snapshot in external-id order after `after`, for resumable enrichment over the
 * whole discovered scope (no fixed cap). `where` narrows by a JSON field equality when given.
 */
export async function snapshotItemsAfter(
  snapshotId: string,
  connectionId: string,
  source: string,
  after: string | null,
  limit: number,
  where?: { path: string; equals: string },
) {
  const conds: SQL[] = [
    eq(schema.inventoryItems.connectionId, connectionId),
    eq(schema.inventoryItems.source, source),
    eq(schema.inventoryItems.lastSnapshotId, snapshotId),
  ];
  if (after !== null) conds.push(sql`${schema.inventoryItems.externalId} > ${after}`);
  if (where) conds.push(sql`(${schema.inventoryItems.data} ->> ${where.path}) = ${where.equals}`);
  return db()
    .select({ externalId: schema.inventoryItems.externalId, data: schema.inventoryItems.data })
    .from(schema.inventoryItems)
    .where(and(...conds))
    .orderBy(schema.inventoryItems.externalId)
    .limit(limit);
}

/** Counts of one snapshot's records by a JSON string field (for example a per-record status). */
export async function snapshotFieldCounts(
  snapshotId: string,
  connectionId: string,
  source: string,
  path: string,
): Promise<Record<string, number>> {
  const rows = await db()
    .select({
      v: sql<string>`coalesce(${schema.inventoryItems.data} ->> ${path}, '')`,
      n: sql<number>`count(*)::int`,
    })
    .from(schema.inventoryItems)
    .where(
      and(
        eq(schema.inventoryItems.connectionId, connectionId),
        eq(schema.inventoryItems.source, source),
        eq(schema.inventoryItems.lastSnapshotId, snapshotId),
      ),
    )
    .groupBy(sql`1`);
  return Object.fromEntries(rows.map((r) => [r.v, Number(r.n)]));
}

// ------------------------------------------------------------------------------------------
// Snapshot-scoped report rows (rows without a usable entity identifier)
// ------------------------------------------------------------------------------------------

/** Report snapshots whose rows are kept per connection and source (older rows are removed). */
export const REPORT_ROW_SNAPSHOTS_KEPT = 2;

/**
 * Stores the rows of one report snapshot that have no usable or unique entity key. Idempotent for
 * a resumed snapshot (its rows are replaced). row_no is local to the snapshot. Rows of older
 * snapshots beyond REPORT_ROW_SNAPSHOTS_KEPT are removed: they are snapshot-scoped by design and
 * are not inventory (entity inventory is never deleted).
 */
export async function replaceReportRows(
  snapshotId: string,
  workspaceId: string,
  connectionId: string,
  source: string,
  rows: Array<{ reason: string; data: Record<string, unknown> }>,
): Promise<void> {
  await db().delete(schema.reportRows).where(eq(schema.reportRows.snapshotId, snapshotId));
  for (let i = 0; i < rows.length; i += 500) {
    await db()
      .insert(schema.reportRows)
      .values(
        rows.slice(i, i + 500).map((r, j) => ({
          workspaceId,
          connectionId,
          source,
          snapshotId,
          rowNo: i + j + 1,
          reason: r.reason.slice(0, 40),
          data: r.data,
        })),
      );
  }
  await db().execute(sql`
    DELETE FROM report_rows
    WHERE connection_id = ${connectionId} AND source = ${source}
      AND snapshot_id NOT IN (
        SELECT snapshot_id FROM report_rows
        WHERE connection_id = ${connectionId} AND source = ${source}
        GROUP BY snapshot_id ORDER BY max(created_at) DESC LIMIT ${REPORT_ROW_SNAPSHOTS_KEPT}
      )`);
}

/** Text fields searchable in the report row view, per source. */
const REPORT_ROW_TEXT: Record<string, string[]> = {
  "sharepoint.site_usage": ["siteUrl", "rootWebTemplate"],
  "groups.teams_activity": ["teamName", "teamType"],
  "m365.office_activations": ["productType", "displayName"],
};
export const REPORT_ROW_SOURCES = Object.keys(REPORT_ROW_TEXT);

/**
 * Rows of the latest report snapshot of a source that stored rows without entity identity.
 * Authorized like inventory (tenant.read, workspace and connection bound). Not entity inventory.
 */
export async function listReportRows(
  actor: Actor,
  workspaceId: string,
  source: string,
  q: { q?: string; reason?: string; page?: number; pageSize?: number } = {},
) {
  if (!REPORT_ROW_SOURCES.includes(source)) throw notFound();
  const def = sourceDef(source);
  const access = await requireWorkspaceCap(actor, workspaceId, "tenant.read");
  if (def.securitySensitive && !access.capabilities.has("tenant.security.read"))
    throw new DomainError("forbidden", "missing_capability:tenant.security.read");
  const [conn] = await db()
    .select({ id: schema.tenantConnections.id })
    .from(schema.tenantConnections)
    .where(eq(schema.tenantConnections.workspaceId, workspaceId))
    .limit(1);
  if (!conn) throw notFound();
  const [latest] = await db()
    .select({
      id: schema.inventorySnapshots.id,
      status: schema.inventorySnapshots.status,
      startedAt: schema.inventorySnapshots.startedAt,
      coverage: schema.inventorySnapshots.coverage,
    })
    .from(schema.inventorySnapshots)
    .where(
      and(
        eq(schema.inventorySnapshots.connectionId, conn.id),
        eq(schema.inventorySnapshots.source, source),
        sql`exists (select 1 from report_rows r where r.snapshot_id = ${schema.inventorySnapshots.id})`,
      ),
    )
    .orderBy(desc(schema.inventorySnapshots.startedAt))
    .limit(1);
  const pageSize = Math.min(Math.max(q.pageSize ?? 50, 1), 200);
  const page = Math.min(Math.max(q.page ?? 1, 1), 10_000);
  if (!latest) return { items: [], total: 0, hasMore: false, page, pageSize, snapshot: null };
  const where: SQL[] = [
    eq(schema.reportRows.snapshotId, latest.id),
    eq(schema.reportRows.connectionId, conn.id),
    eq(schema.reportRows.workspaceId, workspaceId),
  ];
  if (q.reason) {
    if (!/^[a-z_]{1,40}$/.test(q.reason)) throw new DomainError("validation_failed", "invalid_filter");
    where.push(eq(schema.reportRows.reason, q.reason));
  }
  if (q.q && q.q.trim()) {
    const term = `%${q.q
      .trim()
      .slice(0, 100)
      .replace(/[%_\\]/g, (m) => `\\${m}`)}%`;
    where.push(
      sql`(${sql.join(
        REPORT_ROW_TEXT[source]!.map((f) => sql`(${schema.reportRows.data} ->> ${f}) ILIKE ${term}`),
        sql` OR `,
      )})`,
    );
  }
  const rows = await db()
    .select({
      rowNo: schema.reportRows.rowNo,
      reason: schema.reportRows.reason,
      data: schema.reportRows.data,
    })
    .from(schema.reportRows)
    .where(and(...where))
    .orderBy(schema.reportRows.rowNo)
    .limit(pageSize + 1)
    .offset((page - 1) * pageSize);
  const [total] = await db()
    .select({ n: sql<number>`count(*)::int` })
    .from(schema.reportRows)
    .where(and(...where));
  const cov = (latest.coverage ?? {}) as Record<string, unknown>;
  return {
    items: rows.slice(0, pageSize),
    total: Number(total?.n ?? 0),
    hasMore: rows.length > pageSize,
    page,
    pageSize,
    snapshot: {
      startedAt: latest.startedAt,
      status: latest.status,
      rowsRead: typeof cov.rowsRead === "number" ? cov.rowsRead : null,
      recordsEmitted: typeof cov.recordsEmitted === "number" ? cov.recordsEmitted : null,
    },
  };
}
