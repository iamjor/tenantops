import { and, eq, sql } from "drizzle-orm";
import { resolve, sep } from "node:path";
import { db, schema } from "../db/client";
import { DomainError, notFound } from "../errors";
import { audit } from "../audit/audit";
import { config } from "../config";
import { sanitizeCapabilities } from "../rbac/capabilities";
import {
  actorAuditType,
  actorUserId,
  requireAdmin,
  requirePrivilegedAdmin,
  requireWorkspaceCap,
  workspaceAccess,
  type Actor,
} from "../rbac/access";
import type { WorkspaceSettings } from "../db/schema";

export const DEFAULT_SETTINGS: Required<Omit<WorkspaceSettings, "refreshSchedule" | "aiDataPolicy">> &
  Pick<WorkspaceSettings, "refreshSchedule" | "aiDataPolicy"> = {
  timezone: "Europe/Berlin",
  requireMfa: false,
  inactiveDays: 90,
  licenseHeadroomWarn: 2,
  mailboxWarnPercent: 90,
  storageWarnPercent: 90,
  deletedUserUrgentDays: 7,
  credentialExpiryWarnDays: 30,
  refreshSchedule: null,
  previewTtlHours: 24,
  approvalTtlMinutes: 60,
  previewStaleHours: 24,
  chatRetentionDays: 30,
  aiDataPolicy: { mode: "sanitized" },
};

export function effectiveSettings(s: WorkspaceSettings) {
  return { ...DEFAULT_SETTINGS, ...s, aiDataPolicy: s.aiDataPolicy ?? DEFAULT_SETTINGS.aiDataPolicy };
}

function slugify(name: string): string {
  return (
    name
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 40) || "workspace"
  );
}

export async function createWorkspace(actor: Actor, input: { name: string; mode: "demo" | "live" }) {
  if (actor.kind !== "system") requirePrivilegedAdmin(actor);
  const name = input.name.trim();
  if (name.length < 2 || name.length > 80)
    throw new DomainError("validation_failed", "invalid_name", { field: "name" });
  const base = slugify(name);
  return db().transaction(async (tx) => {
    let slug = base;
    for (let i = 2; ; i++) {
      const [e] = await tx
        .select({ id: schema.workspaces.id })
        .from(schema.workspaces)
        .where(eq(schema.workspaces.slug, slug))
        .limit(1);
      if (!e) break;
      slug = `${base}-${i}`;
    }
    const [ws] = await tx
      .insert(schema.workspaces)
      .values({ name, slug, mode: input.mode, settings: {} })
      .returning();
    // Each workspace has exactly one connection record (possibly unconfigured).
    await tx
      .insert(schema.tenantConnections)
      .values({ workspaceId: ws!.id, displayName: input.mode === "demo" ? "Synthetic demo tenant" : name });
    await audit(
      {
        actorType: actorAuditType(actor),
        actorUserId: actorUserId(actor),
        workspaceId: ws!.id,
        action: "workspace.create",
        targetType: "workspace",
        targetId: ws!.id,
        result: "success",
        detail: { mode: input.mode },
      },
      tx,
    );
    return ws!;
  });
}

export async function updateWorkspaceSettings(
  actor: Actor,
  workspaceId: string,
  patch: Partial<WorkspaceSettings>,
  expectedVersion: number,
) {
  requirePrivilegedAdmin(actor);
  await workspaceAccess(actor, workspaceId);
  const rows = await db()
    .update(schema.workspaces)
    .set({
      settings: sql`${schema.workspaces.settings} || ${JSON.stringify(patch)}::jsonb`,
      updatedAt: new Date(),
      version: sql`${schema.workspaces.version} + 1`,
    })
    .where(and(eq(schema.workspaces.id, workspaceId), eq(schema.workspaces.version, expectedVersion)))
    .returning();
  if (rows.length === 0) throw new DomainError("stale_version");
  await audit({
    actorType: "user",
    actorUserId: actor.user.id,
    workspaceId,
    action: "workspace.settings",
    result: "success",
    detail: { keys: Object.keys(patch) },
  });
  return rows[0]!;
}

// ------------------------------------------------------------------------------------------
// Memberships
// ------------------------------------------------------------------------------------------

export async function listMembers(actor: Actor, workspaceId: string) {
  const access = await workspaceAccess(actor, workspaceId);
  const rows = await db()
    .select({
      m: schema.memberships,
      u: {
        id: schema.users.id,
        displayName: schema.users.displayName,
        email: schema.users.email,
        kind: schema.users.kind,
        status: schema.users.status,
        role: schema.users.role,
      },
    })
    .from(schema.memberships)
    .innerJoin(schema.users, eq(schema.users.id, schema.memberships.userId))
    .where(eq(schema.memberships.workspaceId, workspaceId))
    .orderBy(schema.users.displayName);
  // Standard users see names only (for task assignment); capability detail is admin-only.
  return rows.map((r) => ({
    userId: r.u.id,
    displayName: r.u.displayName,
    email: access.isAdmin ? r.u.email : undefined,
    kind: r.u.kind,
    status: r.u.status,
    role: r.u.role,
    capabilities: access.isAdmin ? r.m.capabilities : undefined,
    source: access.isAdmin ? r.m.source : undefined,
    version: r.m.version,
  }));
}

export async function upsertMembership(
  actor: Actor,
  workspaceId: string,
  userId: string,
  capabilities: string[],
) {
  requirePrivilegedAdmin(actor);
  await workspaceAccess(actor, workspaceId);
  const caps = sanitizeCapabilities(capabilities);
  const [u] = await db()
    .select({ id: schema.users.id })
    .from(schema.users)
    .where(eq(schema.users.id, userId))
    .limit(1);
  if (!u) throw notFound();
  await db()
    .insert(schema.memberships)
    .values({ workspaceId, userId, capabilities: caps, source: "admin" })
    .onConflictDoUpdate({
      target: [schema.memberships.workspaceId, schema.memberships.userId],
      set: {
        capabilities: caps,
        source: "admin",
        updatedAt: new Date(),
        version: sql`${schema.memberships.version} + 1`,
      },
    });
  await revokeStaleApprovals(userId, workspaceId, caps);
  await audit({
    actorType: "user",
    actorUserId: actor.user.id,
    workspaceId,
    action: "membership.set",
    targetType: "user",
    targetId: userId,
    result: "success",
    detail: { capabilities: caps },
  });
}

export async function removeMembership(actor: Actor, workspaceId: string, userId: string) {
  requirePrivilegedAdmin(actor);
  await workspaceAccess(actor, workspaceId);
  await db()
    .delete(schema.memberships)
    .where(and(eq(schema.memberships.workspaceId, workspaceId), eq(schema.memberships.userId, userId)));
  await revokeStaleApprovals(userId, workspaceId, []);
  await audit({
    actorType: "user",
    actorUserId: actor.user.id,
    workspaceId,
    action: "membership.remove",
    targetType: "user",
    targetId: userId,
    result: "success",
  });
}

/** Unconsumed approvals lose validity when the approver loses the approving capability. */
async function revokeStaleApprovals(userId: string, workspaceId: string, caps: string[]) {
  if (caps.includes("cleanup.approve")) return;
  await db()
    .update(schema.approvals)
    .set({ revokedAt: new Date(), revokedReason: "capability_removed" })
    .where(
      and(
        eq(schema.approvals.approverId, userId),
        eq(schema.approvals.workspaceId, workspaceId),
        sql`${schema.approvals.consumedAt} IS NULL`,
        sql`${schema.approvals.revokedAt} IS NULL`,
      ),
    );
}

// ------------------------------------------------------------------------------------------
// Tenant connection configuration
// ------------------------------------------------------------------------------------------

export type ConnectionRow = typeof schema.tenantConnections.$inferSelect;

export async function getConnection(
  actor: Actor,
  workspaceId: string,
): Promise<{ connection: ConnectionRow; mode: "demo" | "live" }> {
  const access = await requireWorkspaceCap(actor, workspaceId, "tenant.read");
  const [c] = await db()
    .select()
    .from(schema.tenantConnections)
    .where(eq(schema.tenantConnections.workspaceId, workspaceId))
    .limit(1);
  if (!c) throw notFound();
  return { connection: c, mode: access.workspace.mode };
}

/** Browser-safe view: identifiers are shown to connector admins only, never certificate paths. */
export function connectionView(c: ConnectionRow, canManage: boolean) {
  return {
    id: c.id,
    displayName: c.displayName,
    tenantId: canManage ? c.tenantId : c.tenantId ? "configured" : null,
    sharepointHost: c.sharepointHost,
    exchangeOrganization: canManage ? c.exchangeOrganization : undefined,
    readClientId: canManage ? c.readClientId : c.readClientId ? "configured" : null,
    readCertConfigured: Boolean(c.readCertRef),
    writeClientId: canManage ? c.writeClientId : c.writeClientId ? "configured" : null,
    writeCertConfigured: Boolean(c.writeCertRef),
    adminStorageClientId: canManage ? c.adminStorageClientId : c.adminStorageClientId ? "configured" : null,
    adminStorageCertConfigured: Boolean(c.adminStorageCertRef),
    versionReportLocation: canManage
      ? c.versionReportLocation
      : c.versionReportLocation
        ? "configured"
        : null,
    writesEnabled: c.writesEnabled,
    version: c.version,
  };
}

const SP_HOST = /^[a-z0-9][a-z0-9-]{0,62}\.sharepoint\.(com|us|de|cn)$/;
const EXO_ORG = /^[a-z0-9][a-z0-9-]{0,62}\.onmicrosoft\.(com|us|de|cn)$/;

/** Certificate references must resolve inside TENANTOPS_SECRET_DIR (no traversal, no host paths). */
export function validateSecretRef(ref: string | null | undefined): string | null {
  if (!ref) return null;
  if (ref.length > 300 || /[\0\r\n]/.test(ref))
    throw new DomainError("validation_failed", "invalid_secret_ref", { field: "certRef" });
  const root = resolve(/*turbopackIgnore: true*/ config().TENANTOPS_SECRET_DIR);
  const full = resolve(/*turbopackIgnore: true*/ root, ref);
  if (full !== root && !full.startsWith(root + sep))
    throw new DomainError("validation_failed", "secret_ref_outside_root", { field: "certRef" });
  if (!/\.(pfx|p12|pem)$/i.test(full))
    throw new DomainError("validation_failed", "secret_ref_type", { field: "certRef" });
  return full;
}

export function validateReportLocation(url: string | null | undefined, host: string | null): string | null {
  if (!url) return null;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new DomainError("validation_failed", "invalid_report_location", { field: "versionReportLocation" });
  }
  if (
    u.protocol !== "https:" ||
    !host ||
    u.hostname !== host ||
    u.search ||
    u.hash ||
    u.pathname.includes("..")
  ) {
    throw new DomainError("validation_failed", "invalid_report_location", { field: "versionReportLocation" });
  }
  return u.origin + u.pathname.replace(/\/$/, "");
}

export type ConnectionInput = {
  displayName: string;
  tenantId?: string | null;
  sharepointHost?: string | null;
  exchangeOrganization?: string | null;
  readClientId?: string | null;
  readCertRef?: string | null;
  readCertThumbprint?: string | null;
  writeClientId?: string | null;
  writeCertRef?: string | null;
  writeCertThumbprint?: string | null;
  adminStorageClientId?: string | null;
  adminStorageCertRef?: string | null;
  adminStorageCertThumbprint?: string | null;
  versionReportLocation?: string | null;
  writesEnabled?: boolean;
  version: number;
};

export async function updateConnection(actor: Actor, workspaceId: string, input: ConnectionInput) {
  if (actor.kind !== "user") throw new DomainError("forbidden");
  const access = await workspaceAccess(actor, workspaceId);
  if (!access.capabilities.has("connector.manage"))
    throw new DomainError("forbidden", "missing_capability:connector.manage");
  requirePrivilegedAdmin(actor);
  if (access.workspace.mode === "demo")
    throw new DomainError("conflict", "demo_connection_fixed", { reason: "demo_connection_fixed" });
  const host = input.sharepointHost?.trim().toLowerCase() || null;
  if (host && !SP_HOST.test(host))
    throw new DomainError("validation_failed", "invalid_sharepoint_host", { field: "sharepointHost" });
  const org = input.exchangeOrganization?.trim().toLowerCase() || null;
  if (org && !EXO_ORG.test(org))
    throw new DomainError("validation_failed", "invalid_exchange_org", { field: "exchangeOrganization" });
  const thumb = (v?: string | null) => {
    if (!v) return null;
    const t = v.replace(/[^0-9a-fA-F]/g, "").toUpperCase();
    if (t.length !== 40 && t.length !== 64)
      throw new DomainError("validation_failed", "invalid_thumbprint", { field: "thumbprint" });
    return t;
  };
  const [existing] = await db()
    .select()
    .from(schema.tenantConnections)
    .where(eq(schema.tenantConnections.workspaceId, workspaceId))
    .limit(1);
  if (!existing) throw notFound();
  const values = {
    displayName: input.displayName.trim().slice(0, 120) || "Tenant",
    tenantId: input.tenantId || null,
    sharepointHost: host,
    exchangeOrganization: org,
    readClientId: input.readClientId || null,
    // Certificate paths are never sent to the browser; an omitted value keeps the stored reference.
    readCertRef:
      input.readCertRef === undefined ? existing.readCertRef : validateSecretRef(input.readCertRef),
    readCertThumbprint: thumb(input.readCertThumbprint),
    writeClientId: input.writeClientId || null,
    writeCertRef:
      input.writeCertRef === undefined ? existing.writeCertRef : validateSecretRef(input.writeCertRef),
    writeCertThumbprint: thumb(input.writeCertThumbprint),
    adminStorageClientId: input.adminStorageClientId || null,
    adminStorageCertRef:
      input.adminStorageCertRef === undefined
        ? existing.adminStorageCertRef
        : validateSecretRef(input.adminStorageCertRef),
    adminStorageCertThumbprint: thumb(input.adminStorageCertThumbprint),
    versionReportLocation: validateReportLocation(input.versionReportLocation, host),
    writesEnabled: Boolean(input.writesEnabled),
  };
  // The optional admin storage credential is complete or absent, and never the write app.
  if (Boolean(values.adminStorageClientId) !== Boolean(values.adminStorageCertRef))
    throw new DomainError("validation_failed", "admin_storage_credentials_incomplete", {
      field: "adminStorageClientId",
    });
  if (
    values.adminStorageClientId &&
    (values.adminStorageClientId === values.writeClientId ||
      (values.adminStorageCertRef && values.adminStorageCertRef === values.writeCertRef))
  )
    throw new DomainError("validation_failed", "admin_storage_not_write_app", {
      field: "adminStorageClientId",
    });
  if (values.writesEnabled && (!values.writeClientId || !values.writeCertRef)) {
    throw new DomainError("validation_failed", "write_credentials_required", { field: "writesEnabled" });
  }
  const rows = await db()
    .update(schema.tenantConnections)
    .set({ ...values, updatedAt: new Date(), version: sql`${schema.tenantConnections.version} + 1` })
    .where(
      and(
        eq(schema.tenantConnections.workspaceId, workspaceId),
        eq(schema.tenantConnections.version, input.version),
      ),
    )
    .returning();
  if (rows.length === 0) throw new DomainError("stale_version");
  // Configuration changes invalidate earlier capability evidence.
  await db()
    .update(schema.capabilityChecks)
    .set({ state: "stale" })
    .where(eq(schema.capabilityChecks.connectionId, rows[0]!.id));
  await audit({
    actorType: "user",
    actorUserId: actor.user.id,
    workspaceId,
    action: "connection.update",
    targetType: "connection",
    targetId: rows[0]!.id,
    result: "success",
    detail: {
      writesEnabled: values.writesEnabled,
      fields: Object.keys(values).filter((k) => (values as Record<string, unknown>)[k] != null),
    },
  });
  return rows[0]!;
}

export async function listAllUsers(actor: Actor) {
  requireAdmin(actor);
  return db()
    .select({
      id: schema.users.id,
      email: schema.users.email,
      displayName: schema.users.displayName,
      kind: schema.users.kind,
      role: schema.users.role,
      status: schema.users.status,
      mfaEnabledAt: schema.users.mfaEnabledAt,
      mfaRequired: schema.users.mfaRequired,
      lastLoginAt: schema.users.lastLoginAt,
      createdAt: schema.users.createdAt,
    })
    .from(schema.users)
    .orderBy(schema.users.displayName);
}

export async function setUserMfaRequired(actor: Actor, userId: string, required: boolean) {
  requirePrivilegedAdmin(actor);
  await db()
    .update(schema.users)
    .set({ mfaRequired: required, updatedAt: new Date() })
    .where(eq(schema.users.id, userId));
  await audit({
    actorType: "user",
    actorUserId: actor.user.id,
    action: "account.mfa_required",
    targetType: "user",
    targetId: userId,
    result: "success",
    detail: { required },
  });
}
