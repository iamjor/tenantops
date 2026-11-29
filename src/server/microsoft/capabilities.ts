import { and, eq, sql } from "drizzle-orm";
import { db, schema } from "../db/client";
import { GraphError, type GraphClient } from "./graph";
import { ACTIONS, SOURCES, type SourceDef } from "./catalog";
import { tenantClients } from "./clients";
import type { ConnectionRow } from "../workspace/service";
import { requireWorkspaceCap, type Actor } from "../rbac/access";
import { log } from "../log";
import { scriptFailureDetail, type ScriptOutcome } from "../powershell/runner";
import { LIVE_UNAVAILABLE_ACTIONS } from "../operations/availability";

export type CapabilityState = (typeof schema.capabilityState.enumValues)[number];
export type Classification = { state: CapabilityState; evidence: Record<string, unknown> };

export const STALE_AFTER_MS = 7 * 86_400_000;

/** Minimal read used to probe each Graph source. */
const PROBES: Record<string, string> = {
  "m365.service_health": "/admin/serviceAnnouncement/healthOverviews?$select=id",
  "m365.service_issues": "/admin/serviceAnnouncement/issues?$top=1&$select=id",
  "m365.subscribed_skus": "/subscribedSkus?$select=skuId",
  "m365.users": "/users?$top=1&$select=id",
  "m365.deleted_users": "/directory/deletedItems/microsoft.graph.user?$top=1&$select=id",
  "m365.office_activations": "/reports/getOffice365ActivationsUserDetail",
  "sharepoint.sites": "/sites/getAllSites?$top=1&$select=id",
  "sharepoint.site_usage": "/reports/getSharePointSiteUsageDetail(period='D7')",
  "intune.managed_devices": "/deviceManagement/managedDevices?$top=1&$select=id",
  "intune.device_policy_states": "/deviceManagement/managedDevices?$top=1&$select=id",
  "entra.registration": "/reports/authenticationMethods/userRegistrationDetails?$top=1",
  "entra.conditional_access": "/identity/conditionalAccess/policies?$top=1",
  "entra.security_defaults": "/policies/identitySecurityDefaultsEnforcementPolicy",
  "entra.signin_failures": "/auditLogs/signIns?$top=1",
  "entra.risky_users": "/identityProtection/riskyUsers?$top=1",
  "entra.privileged_roles": "/roleManagement/directory/roleDefinitions?$top=1&$select=id",
  "groups.groups": "/groups?$top=1&$select=id",
  "groups.teams_activity": "/reports/getTeamsTeamActivityDetail(period='D30')",
  "apps.applications": "/applications?$top=1&$select=id",
  "apps.service_principals": "/servicePrincipals?$top=1&$select=id",
  "defender.alerts": "/security/alerts_v2?$top=1",
  "defender.incidents": "/security/incidents?$top=1",
};

const LICENSE_HINT =
  /licen[cs]e|premium|\bP1\b|\bP2\b|NonPremium|not applicable to target tenant|subscription/i;

/**
 * Maps a probe error to a capability state. A 403 is only treated as "not licensed" when the
 * response indicates licensing; otherwise it is "insufficient role or scope" (explicit denial) or
 * "unknown". Errors never become "available" and never become empty data.
 */
export function classifyGraphError(
  e: unknown,
  requiredRoles: string[] | undefined,
  /** Roles from the access token, or null when they could not be read (then consent is unknown). */
  granted: string[] | null,
): Classification {
  const rolesKnown = granted !== null;
  const hasRole = !requiredRoles?.length || (rolesKnown && requiredRoles.some((r) => granted.includes(r)));
  if (!(e instanceof GraphError))
    return {
      state: "temporarily_unavailable",
      evidence: { kind: "unexpected_error", errorType: e instanceof Error ? e.name : "unknown" },
    };
  const evidence: Record<string, unknown> = {
    httpStatus: e.status,
    code: e.code,
    roleGranted: rolesKnown || !requiredRoles?.length ? hasRole : "unknown",
  };
  if (e.status === 0 || e.status === 429 || e.status >= 500)
    return { state: "temporarily_unavailable", evidence };
  if (e.status === 401 || e.status === 403) {
    // Missing consent only when the token's roles were read and lack every accepted role. A 401/403
    // with unknown roles, or with the role present, is not reported as missing consent.
    if (rolesKnown && !hasRole) return { state: "missing_consent", evidence };
    if (!rolesKnown && !LICENSE_HINT.test(`${e.code} ${e.safeMessage}`))
      return { state: "unknown", evidence };
    if (LICENSE_HINT.test(`${e.code} ${e.safeMessage}`))
      return { state: "not_licensed", evidence: { ...evidence, licenseIndicated: true } };
    if (e.code === "Authorization_RequestDenied" || e.code === "Forbidden")
      return { state: "insufficient_role_or_scope", evidence };
    return { state: "unknown", evidence };
  }
  if (e.status === 400 && LICENSE_HINT.test(`${e.code} ${e.safeMessage}`))
    return { state: "not_licensed", evidence: { ...evidence, licenseIndicated: true } };
  if (e.status === 404) return { state: "unsupported", evidence };
  return { state: "unknown", evidence };
}

async function probeGraph(
  graph: GraphClient,
  def: SourceDef,
  granted: string[] | null,
): Promise<Classification> {
  const path = PROBES[def.key];
  if (!path) return { state: "unknown", evidence: { reason: "no_probe" } };
  try {
    await graph.get(path);
    const hasRole =
      !def.tokenRoles?.length ||
      (granted === null ? "unknown" : def.tokenRoles.some((r) => granted.includes(r)));
    return { state: "available", evidence: { probe: "read_ok", roleGranted: hasRole } };
  } catch (e) {
    return classifyGraphError(e, def.tokenRoles, granted);
  }
}

async function save(connection: ConnectionRow, capability: string, c: Classification) {
  const now = new Date();
  await db()
    .insert(schema.capabilityChecks)
    .values({
      workspaceId: connection.workspaceId,
      connectionId: connection.id,
      capability,
      state: c.state,
      evidence: c.evidence,
      checkedAt: now,
    })
    .onConflictDoUpdate({
      target: [schema.capabilityChecks.connectionId, schema.capabilityChecks.capability],
      set: { state: c.state, evidence: c.evidence, checkedAt: now },
    });
}

/**
 * Capability state from a PowerShell connection probe, using only the bounded failure fields of
 * the script result. Configuration and certificate problems are "not_configured"; a refusal by
 * the service after authenticating (or a cmdlet the session does not expose) is
 * "insufficient_role_or_scope"; token acquisition failures and an auth exit without a category stay
 * "unknown", because a generic authentication failure does not show which role or permission is
 * missing.
 */
export function classifyScriptProbe(service: string, r: ScriptOutcome): Classification {
  if (r.outcome === "ok") return { state: "available", evidence: { probe: "connect_ok", backend: service } };
  const f = scriptFailureDetail(r);
  const evidence: Record<string, unknown> = { backend: service, outcome: r.outcome };
  for (const k of ["category", "stage", "code", "aadsts", "httpStatus"] as const)
    if (f[k] !== undefined) evidence[k] = f[k];
  const category = typeof f.category === "string" ? f.category : undefined;
  if (category === "configuration" || category === "certificate" || r.outcome === "validation")
    return { state: "not_configured", evidence };
  if (category === "service_authorization" || category === "cmdlet_unavailable")
    return { state: "insufficient_role_or_scope", evidence };
  if (category === "throttled" || r.outcome === "throttled" || r.outcome === "timeout")
    return { state: "temporarily_unavailable", evidence };
  if (category === "module_unavailable" || category === "platform_unsupported")
    return { state: "unsupported", evidence };
  return { state: "unknown", evidence };
}

/** Probes every source and write action for a connection. Runs in the worker (job "capability.probe"). */
export async function probeCapabilities(
  connection: ConnectionRow,
  mode: "demo" | "live",
  signal?: AbortSignal,
): Promise<Record<string, CapabilityState>> {
  const out: Record<string, CapabilityState> = {};
  const read = await tenantClients(connection, mode, "read", { signal, maxRetries: 2 });
  let granted: string[] | null = [];
  if (read.transport) {
    try {
      granted = await read.transport.grantedRoles();
    } catch (e) {
      log("warn", "token_acquisition_failed", {
        connectionId: connection.id,
        error: e instanceof Error ? e.name : "unknown",
      });
      granted = null;
    }
  }
  const psCache = new Map<string, Classification>();
  const psProbe = async (service: "pnp" | "exchange" | "ipps"): Promise<Classification> => {
    if (psCache.has(service)) return psCache.get(service)!;
    let c: Classification;
    if (!read.ps || !read.psConnection) c = { state: "not_configured", evidence: { missing: read.missing } };
    else if (service !== "pnp" && !connection.exchangeOrganization && mode === "live")
      c = { state: "not_configured", evidence: { missing: ["exchangeOrganization"] } };
    else if (service === "pnp" && !connection.sharepointHost && mode === "live")
      c = { state: "not_configured", evidence: { missing: ["sharepointHost"] } };
    else {
      const r = await read.ps.run(
        "test-connection",
        { connection: read.psConnection, service },
        { signal, timeoutMs: 180_000 },
      );
      c = classifyScriptProbe(service, r);
    }
    psCache.set(service, c);
    return c;
  };

  for (const def of SOURCES) {
    signal?.throwIfAborted();
    let c: Classification;
    if (def.key === "sharepoint.storage") {
      // Optional privileged provider: probed only with its own credential, never the read app.
      const adminConn = read.psAdminStorageConnection ?? null;
      if (!read.ps || !adminConn)
        c = {
          state: "not_configured",
          evidence: { optional: true, missing: ["adminStorageClientId", "adminStorageCertRef"] },
        };
      else if (!connection.sharepointHost && mode === "live")
        c = { state: "not_configured", evidence: { missing: ["sharepointHost"] } };
      else
        c = classifyScriptProbe(
          "pnp",
          await read.ps.run(
            "test-connection",
            { connection: adminConn, service: "pnp" },
            { signal, timeoutMs: 180_000 },
          ),
        );
    } else if (def.deepScan) {
      // Never probed: a deep scan reads only operator-selected sites, and a beta endpoint is not
      // called without an explicit opt-in. Availability is shown per scan.
      const hasRole = granted === null ? "unknown" : (def.tokenRoles ?? []).some((r) => granted!.includes(r));
      c = {
        state: "unknown",
        evidence: {
          reason: "verified_at_scan",
          roleGranted: hasRole,
          ...(def.experimental ? { experimental: true } : {}),
        },
      };
    } else if (def.backend === "graph" || def.backend === "graph-report") {
      c = read.graph
        ? await probeGraph(read.graph, def, granted)
        : { state: "not_configured", evidence: { missing: read.missing } };
    } else {
      c = await psProbe(def.backend === "pnp" ? "pnp" : def.backend === "exchange" ? "exchange" : "ipps");
      // The PnP probe reads the tenant admin site. A refusal there says nothing about sources that
      // run against explicit sites (Sites.Selected grants): those stay unknown until a scan runs.
      if (
        def.backend === "pnp" &&
        def.scope === "selected-sites" &&
        c.state === "insufficient_role_or_scope" &&
        c.evidence.category === "service_authorization"
      )
        c = {
          state: "unknown",
          evidence: { ...c.evidence, tenantAdmin: "refused", siteLevelPermission: "verified_at_execution" },
        };
    }
    if (
      def.key === "sharepoint.version_analysis" &&
      c.state === "available" &&
      !connection.versionReportLocation &&
      mode === "live"
    ) {
      c = { state: "not_configured", evidence: { missing: ["versionReportLocation"] } };
    }
    await save(connection, def.key, c);
    out[def.key] = c.state;
  }

  // Write actions: verified only as "permission granted" from the write token; never executed here.
  const write = await tenantClients(connection, mode, "write", { signal });
  let writeRoles: string[] = [];
  if (write.transport) {
    try {
      writeRoles = await write.transport.grantedRoles();
    } catch {
      writeRoles = [];
    }
  }
  for (const a of ACTIONS) {
    let c: Classification;
    const unavailable = mode === "live" ? LIVE_UNAVAILABLE_ACTIONS[a.key] : undefined;
    if (unavailable)
      c = { state: "unsupported", evidence: { reason: unavailable, liveValidation: "required" } };
    else if (!write.transport) c = { state: "not_configured", evidence: { missing: write.missing } };
    else if (a.backend === "graph") {
      const needed = a.permissions.filter((p) => /^[A-Z][A-Za-z]+\.[A-Za-z.]+$/.test(p));
      const missing = needed.filter((p) => !writeRoles.includes(p));
      c = missing.length
        ? { state: "missing_consent", evidence: { missingPermissions: missing } }
        : { state: "available", evidence: { permissionGranted: true, executed: false } };
    } else {
      const r = write.ps
        ? await write.ps.run(
            "test-connection",
            { connection: write.psConnection, service: "pnp" },
            { signal, timeoutMs: 180_000 },
          )
        : null;
      c =
        r?.outcome === "ok"
          ? {
              state: "available",
              evidence: { connection: "ok", siteLevelPermission: "verified_at_execution" },
            }
          : {
              state: r ? "insufficient_role_or_scope" : "not_configured",
              evidence: { outcome: r?.outcome ?? null },
            };
    }
    await save(connection, `write:${a.key}`, c);
    out[`write:${a.key}`] = c.state;
  }
  return out;
}

export type CapabilityView = {
  capability: string;
  /** Last probe result for this connection (never upgraded by collection evidence). */
  state: CapabilityState;
  evidence: Record<string, unknown>;
  checkedAt: Date | null;
  /**
   * Product support, independent of this connection: implemented, experimental (beta API), or
   * gated (implemented, but live use stays blocked until the named evidence exists).
   */
  support?: "implemented" | "experimental" | "gated";
  gate?: string;
  /** What this connection is missing to use it (credentials, host, organization, write app). */
  missing?: string[];
  /** Latest collection of the source by this connection (status, time, scope, items). */
  lastRun?: { status: string; at: string; scope: "tenant" | "selected_sites"; items: number } | null;
  /**
   * Presentation state: the probe state, "available" when a fresh complete tenant-wide collection
   * proves it, or "verified_scoped" when a scoped scan succeeded for selected sites only. Scoped
   * evidence never becomes tenant-wide "available".
   */
  effective?: string;
};

/** Current capability matrix; old checks are reported as "stale", missing checks as "unknown". */
export async function capabilityMatrix(actor: Actor, workspaceId: string): Promise<CapabilityView[]> {
  await requireWorkspaceCap(actor, workspaceId, "tenant.read");
  const [conn] = await db()
    .select()
    .from(schema.tenantConnections)
    .where(eq(schema.tenantConnections.workspaceId, workspaceId))
    .limit(1);
  if (!conn) return [];
  const rows = await db()
    .select()
    .from(schema.capabilityChecks)
    .where(
      and(
        eq(schema.capabilityChecks.connectionId, conn.id),
        eq(schema.capabilityChecks.workspaceId, workspaceId),
      ),
    );
  const byKey = new Map(rows.map((r) => [r.capability, r]));
  const [ws] = await db()
    .select({ mode: schema.workspaces.mode })
    .from(schema.workspaces)
    .where(eq(schema.workspaces.id, workspaceId))
    .limit(1);
  const keys = [...SOURCES.map((s) => s.key), ...ACTIONS.map((a) => `write:${a.key}`)];
  const runs = await lastRuns(conn.id);
  const live = ws?.mode === "live";
  return keys.map((k) => {
    const action = k.startsWith("write:") ? k.slice(6) : null;
    const def = action ? null : SOURCES.find((x) => x.key === k)!;
    const gate = live && action ? LIVE_UNAVAILABLE_ACTIONS[action] : undefined;
    const r = byKey.get(k);
    const stale = r ? Date.now() - r.checkedAt.getTime() > STALE_AFTER_MS : false;
    const state: CapabilityState = !r ? "unknown" : stale && r.state === "available" ? "stale" : r.state;
    const lastRun = def ? (runs.get(k) ?? null) : null;
    const scoped = def?.scope === "selected-sites";
    const fresh = lastRun ? Date.now() - new Date(lastRun.at).getTime() <= STALE_AFTER_MS : false;
    let effective: string = state;
    if (lastRun && fresh && scoped && (lastRun.status === "complete" || lastRun.items > 0))
      effective = "verified_scoped";
    else if (lastRun && fresh && !scoped && lastRun.status === "complete" && state !== "available")
      effective = "available";
    return {
      capability: k,
      state,
      evidence: r ? r.evidence : { reason: "never_checked" },
      checkedAt: r?.checkedAt ?? null,
      support: gate ? "gated" : def?.experimental ? "experimental" : "implemented",
      ...(gate ? { gate } : {}),
      // Demo workspaces use synthetic clients: configuration hints apply to live connections only.
      missing: live ? missingFor(conn, def, action) : [],
      lastRun: lastRun ? { ...lastRun, scope: scoped ? "selected_sites" : "tenant" } : null,
      effective,
    };
  });
}

/** Latest snapshot per source of a connection (status, completion or start time, items). */
async function lastRuns(connectionId: string) {
  const rows = await db().execute<{ source: string; status: string; at: Date; item_count: number }>(sql`
    SELECT DISTINCT ON (source) source, status, coalesce(completed_at, started_at) AS at, item_count
    FROM inventory_snapshots WHERE connection_id = ${connectionId} AND status <> 'running'
    ORDER BY source, started_at DESC`);
  return new Map(
    rows.map((r) => [
      r.source,
      { status: r.status, at: new Date(r.at).toISOString(), items: Number(r.item_count ?? 0) },
    ]),
  );
}

/** Configuration this connection lacks for a source or write action (names only). */
function missingFor(
  conn: {
    tenantId: string | null;
    readClientId: string | null;
    readCertRef: string | null;
    writeClientId: string | null;
    writeCertRef: string | null;
    writesEnabled: boolean;
    sharepointHost: string | null;
    exchangeOrganization: string | null;
    adminStorageClientId: string | null;
    adminStorageCertRef: string | null;
  },
  def: SourceDef | null,
  action: string | null,
): string[] {
  const out: string[] = [];
  if (!conn.tenantId) out.push("tenantId");
  if (action) {
    if (!conn.writeClientId) out.push("writeClientId");
    if (!conn.writeCertRef) out.push("writeCertRef");
    if (!conn.writesEnabled) out.push("writesEnabled");
    return out;
  }
  if (def?.key === "sharepoint.version_analysis") {
    // Microsoft writes the report CSV into a library: the write app is required.
    if (!conn.writeClientId) out.push("writeClientId");
    if (!conn.writeCertRef) out.push("writeCertRef");
    if (!conn.writesEnabled) out.push("writesEnabled");
    return out;
  }
  if (!conn.readClientId) out.push("readClientId");
  if (!conn.readCertRef) out.push("readCertRef");
  if (def?.backend === "pnp" && !conn.sharepointHost) out.push("sharepointHost");
  // Optional privileged provider with its own credential (never the read connector).
  if (def?.key === "sharepoint.storage") {
    if (!conn.adminStorageClientId) out.push("adminStorageClientId");
    if (!conn.adminStorageCertRef) out.push("adminStorageCertRef");
  }
  if ((def?.backend === "exchange" || def?.backend === "ipps") && !conn.exchangeOrganization)
    out.push("exchangeOrganization");
  return out;
}

export async function capabilityState(connectionId: string, capability: string): Promise<CapabilityState> {
  // The live-availability rule wins over any stored probe result (operations/availability.ts).
  const action = capability.startsWith("write:") ? capability.slice(6) : "";
  if (LIVE_UNAVAILABLE_ACTIONS[action]) {
    const [w] = await db()
      .select({ mode: schema.workspaces.mode })
      .from(schema.tenantConnections)
      .innerJoin(schema.workspaces, eq(schema.workspaces.id, schema.tenantConnections.workspaceId))
      .where(eq(schema.tenantConnections.id, connectionId))
      .limit(1);
    if (!w || w.mode === "live") return "unsupported";
  }
  const [r] = await db()
    .select()
    .from(schema.capabilityChecks)
    .where(
      and(
        eq(schema.capabilityChecks.connectionId, connectionId),
        eq(schema.capabilityChecks.capability, capability),
      ),
    )
    .limit(1);
  if (!r) return "unknown";
  if (Date.now() - r.checkedAt.getTime() > STALE_AFTER_MS && r.state === "available") return "stale";
  return r.state;
}
