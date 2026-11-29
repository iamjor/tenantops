/**
 * TenantOps database schema (Drizzle ORM, PostgreSQL).
 *
 * Conventions:
 * - UUID primary keys, UTC timestamptz columns, `version` columns for optimistic concurrency where
 *   records are edited by people.
 * - Every tenant-bound row carries an explicit workspace_id and, where it describes Microsoft data,
 *   a connection_id. Queries must filter by both; see src/server/rbac for the access boundary.
 * - Secrets are stored only as key-ring envelopes (see src/server/crypto/keyring.ts) or as
 *   one-way verifiers (password hashes, token hashes, recovery code hashes).
 */
import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  customType,
  date,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

const bytea = customType<{ data: Buffer; driverData: Buffer }>({ dataType: () => "bytea" });

const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });
const createdAt = () => ts("created_at").notNull().defaultNow();
const updatedAt = () => ts("updated_at").notNull().defaultNow();

// ---------------------------------------------------------------------------------------------
// Enums
// ---------------------------------------------------------------------------------------------

export const identityKind = pgEnum("identity_kind", ["local", "entra"]);
export const platformRole = pgEnum("platform_role", ["admin", "standard"]);
export const accountStatus = pgEnum("account_status", ["active", "disabled"]);
export const sessionState = pgEnum("session_state", ["pending_mfa", "mfa_enrollment", "active"]);
export const workspaceMode = pgEnum("workspace_mode", ["demo", "live"]);
export const capabilityState = pgEnum("capability_state", [
  "not_configured",
  "available",
  "missing_consent",
  "insufficient_role_or_scope",
  "not_licensed",
  "unsupported",
  "temporarily_unavailable",
  "stale",
  "unknown",
]);
export const snapshotStatus = pgEnum("snapshot_status", [
  "running",
  "complete",
  "partial",
  "failed",
  "cancelled",
]);
export const findingStatus = pgEnum("finding_status", ["open", "acknowledged", "resolved"]);
export const severity = pgEnum("severity", ["info", "low", "medium", "high", "critical"]);
export const taskStatus = pgEnum("task_status", ["todo", "in_progress", "blocked", "done"]);
export const taskPriority = pgEnum("task_priority", ["low", "normal", "high", "urgent"]);
export const taskVisibility = pgEnum("task_visibility", ["private", "shared"]);
export const jobState = pgEnum("job_state", [
  "queued",
  "running",
  "awaiting_approval",
  "submitted_external",
  "verifying",
  "succeeded",
  "partially_succeeded",
  "failed",
  "cancel_requested",
  "cancelled",
  "unknown_external_outcome",
]);
export const stepState = pgEnum("step_state", [
  "pending",
  "running",
  "submitted_external",
  "succeeded",
  "skipped",
  "failed",
  "blocked",
  "unknown_external_outcome",
  "cancelled",
]);
export const previewStatus = pgEnum("preview_status", [
  "ready",
  "approved",
  "superseded",
  "expired",
  "executed",
]);
export const auditResult = pgEnum("audit_result", ["success", "denied", "failure"]);
export const actorType = pgEnum("actor_type", ["user", "system", "mcp", "assistant", "cli"]);
export const aiProvider = pgEnum("ai_provider", [
  "anthropic",
  "openai",
  "openrouter",
  "gemini",
  "ollama",
  "test",
]);
export const chatRole = pgEnum("chat_role", ["user", "assistant", "tool"]);

// ---------------------------------------------------------------------------------------------
// Accounts and authentication
// ---------------------------------------------------------------------------------------------

export const users = pgTable(
  "users",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Normalized (trimmed, lower-case) email. Login identifier for local accounts; display only for Entra.
    email: text("email").notNull(),
    displayName: text("display_name").notNull(),
    kind: identityKind("kind").notNull(),
    role: platformRole("role").notNull().default("standard"),
    status: accountStatus("status").notNull().default("active"),
    passwordHash: text("password_hash"),
    passwordChangedAt: ts("password_changed_at"),
    // TOTP seed as key-ring envelope (AAD binds to user id). Null until verified enrollment.
    totpSecretEnc: text("totp_secret_enc"),
    totpPendingEnc: text("totp_pending_enc"),
    // Highest accepted TOTP time step; codes at or below this step are rejected (replay protection).
    totpLastStep: bigint("totp_last_step", { mode: "number" }),
    mfaEnabledAt: ts("mfa_enabled_at"),
    // Admin-imposed requirement for this account (standard users). Admins always require MFA.
    mfaRequired: boolean("mfa_required").notNull().default(false),
    entraTenantId: uuid("entra_tenant_id"),
    entraObjectId: uuid("entra_object_id"),
    preferences: jsonb("preferences").$type<UserPreferences>().notNull().default({}),
    lastLoginAt: ts("last_login_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    uniqueIndex("users_email_local_uq")
      .on(t.email)
      .where(sql`${t.kind} = 'local'`),
    uniqueIndex("users_entra_identity_uq").on(t.entraTenantId, t.entraObjectId),
    check(
      "users_kind_credentials_ck",
      sql`(${t.kind} = 'local' AND ${t.entraObjectId} IS NULL) OR (${t.kind} = 'entra' AND ${t.passwordHash} IS NULL AND ${t.entraObjectId} IS NOT NULL AND ${t.entraTenantId} IS NOT NULL)`,
    ),
  ],
);

export type UserPreferences = {
  theme?: "light" | "dark";
  locale?: "en" | "de";
  timezone?: string;
  sidebarCollapsed?: boolean;
};

export const recoveryCodes = pgTable(
  "recovery_codes",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    codeHash: text("code_hash").notNull(),
    usedAt: ts("used_at"),
    createdAt: createdAt(),
  },
  (t) => [index("recovery_codes_user_idx").on(t.userId)],
);

export const sessions = pgTable(
  "sessions",
  {
    // SHA-256 of the random session token; the token itself only exists in the HttpOnly cookie.
    id: text("id").primaryKey(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    state: sessionState("state").notNull(),
    authMethod: text("auth_method").notNull(),
    createdAt: createdAt(),
    lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
    idleExpiresAt: ts("idle_expires_at").notNull(),
    absoluteExpiresAt: ts("absolute_expires_at").notNull(),
    // Last strong reauthentication (password + TOTP for local, verified Entra step-up for SSO).
    strongReauthAt: ts("strong_reauth_at"),
    activeWorkspaceId: uuid("active_workspace_id"),
    userAgent: text("user_agent"),
  },
  (t) => [index("sessions_user_idx").on(t.userId), index("sessions_expiry_idx").on(t.absoluteExpiresAt)],
);

export const passwordResetTokens = pgTable(
  "password_reset_tokens",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    channel: text("channel").notNull(), // "email" | "cli"
    expiresAt: ts("expires_at").notNull(),
    usedAt: ts("used_at"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("password_reset_tokens_hash_uq").on(t.tokenHash),
    index("password_reset_user_idx").on(t.userId),
  ],
);

export const invitations = pgTable(
  "invitations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    kind: identityKind("kind").notNull(),
    email: text("email").notNull(),
    displayName: text("display_name").notNull(),
    // Local invitations: SHA-256 of the acceptance token. Entra invitations: immutable identifiers.
    tokenHash: text("token_hash"),
    entraTenantId: uuid("entra_tenant_id"),
    entraObjectId: uuid("entra_object_id"),
    workspaceId: uuid("workspace_id").references(() => workspaces.id, { onDelete: "cascade" }),
    capabilities: text("capabilities")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    invitedBy: uuid("invited_by")
      .notNull()
      .references(() => users.id),
    expiresAt: ts("expires_at").notNull(),
    acceptedAt: ts("accepted_at"),
    revokedAt: ts("revoked_at"),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("invitations_token_uq").on(t.tokenHash),
    index("invitations_entra_idx").on(t.entraTenantId, t.entraObjectId),
  ],
);

/** Single-use OIDC transaction (state, nonce, PKCE verifier) bound to a browser cookie. */
export const oidcTransactions = pgTable("oidc_transactions", {
  id: text("id").primaryKey(), // SHA-256 of the random cookie value
  purpose: text("purpose").notNull(), // "login" | "reauth"
  state: text("state").notNull(),
  nonce: text("nonce").notNull(),
  codeVerifierEnc: text("code_verifier_enc").notNull(),
  sessionId: text("session_id"),
  returnTo: text("return_to"),
  expiresAt: ts("expires_at").notNull(),
  usedAt: ts("used_at"),
  createdAt: createdAt(),
});

export const rateLimitBuckets = pgTable("rate_limit_buckets", {
  key: text("key").primaryKey(),
  windowStart: ts("window_start").notNull(),
  count: integer("count").notNull(),
  expiresAt: ts("expires_at").notNull(),
});

export const appSettings = pgTable("app_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").notNull(),
  updatedBy: uuid("updated_by"),
  updatedAt: updatedAt(),
});

/**
 * Installation-level organization branding images, uploaded by an admin. One row per kind. Bytes
 * are server-normalized PNG (decoded and re-encoded, metadata stripped) so they survive read-only
 * containers and travel with database backups. Served only by /api/branding/[kind].
 */
export const brandingAssets = pgTable(
  "branding_assets",
  {
    kind: text("kind").primaryKey(),
    contentType: text("content_type").notNull(),
    data: bytea("data").notNull(),
    byteSize: integer("byte_size").notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    sha256: text("sha256").notNull(),
    updatedBy: uuid("updated_by"),
    updatedAt: updatedAt(),
  },
  (t) => [
    check("branding_assets_kind_ck", sql`${t.kind} IN ('logo', 'logo_dark', 'icon')`),
    check("branding_assets_type_ck", sql`${t.contentType} = 'image/png'`),
    check("branding_assets_size_ck", sql`${t.byteSize} > 0 AND ${t.byteSize} <= 1048576`),
    check("branding_assets_dims_ck", sql`${t.width} BETWEEN 1 AND 2048 AND ${t.height} BETWEEN 1 AND 2048`),
  ],
);

// ---------------------------------------------------------------------------------------------
// Workspaces, memberships and capabilities
// ---------------------------------------------------------------------------------------------

export const workspaces = pgTable(
  "workspaces",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    name: text("name").notNull(),
    slug: text("slug").notNull(),
    mode: workspaceMode("mode").notNull(),
    settings: jsonb("settings").$type<WorkspaceSettings>().notNull().default({}),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: integer("version").notNull().default(1),
  },
  (t) => [uniqueIndex("workspaces_slug_uq").on(t.slug)],
);

export type WorkspaceSettings = {
  timezone?: string;
  requireMfa?: boolean;
  inactiveDays?: number;
  licenseHeadroomWarn?: number;
  mailboxWarnPercent?: number;
  storageWarnPercent?: number;
  deletedUserUrgentDays?: number;
  credentialExpiryWarnDays?: number;
  refreshSchedule?: { enabled: boolean; intervalHours: number; sources?: string[] } | null;
  previewTtlHours?: number;
  approvalTtlMinutes?: number;
  previewStaleHours?: number;
  chatRetentionDays?: number;
  aiDataPolicy?: AiDataPolicy;
};

export type AiDataPolicy = {
  // "sanitized" (default): only pseudonymized summaries leave the platform.
  // "extended": named categories may be included, recorded with admin and timestamp.
  mode: "sanitized" | "extended";
  includeCategories?: Array<"names" | "upns" | "urls" | "device_names">;
  approvedBy?: string;
  approvedAt?: string;
};

export const memberships = pgTable(
  "memberships",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    capabilities: text("capabilities")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    // "invitation", "admin", "entra_app_role:<value>"
    source: text("source").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    uniqueIndex("memberships_ws_user_uq").on(t.workspaceId, t.userId),
    index("memberships_user_idx").on(t.userId),
  ],
);

/** Explicit Entra app-role to workspace capability mapping. Never grants platform admin. */
export const entraRoleMappings = pgTable(
  "entra_role_mappings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    appRoleValue: text("app_role_value").notNull(),
    capabilities: text("capabilities").array().notNull(),
    createdBy: uuid("created_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("entra_role_mappings_uq").on(t.workspaceId, t.appRoleValue)],
);

// ---------------------------------------------------------------------------------------------
// Tenant connections, capability discovery, inventory and findings
// ---------------------------------------------------------------------------------------------

export const tenantConnections = pgTable(
  "tenant_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    displayName: text("display_name").notNull(),
    // Entra tenant GUID and validated SharePoint host (e.g. contoso.sharepoint.com).
    tenantId: uuid("tenant_id"),
    sharepointHost: text("sharepoint_host"),
    exchangeOrganization: text("exchange_organization"),
    // App registrations. Certificate references are file paths below TENANTOPS_SECRET_DIR.
    readClientId: uuid("read_client_id"),
    readCertRef: text("read_cert_ref"),
    readCertThumbprint: text("read_cert_thumbprint"),
    writeClientId: uuid("write_client_id"),
    writeCertRef: text("write_cert_ref"),
    writeCertThumbprint: text("write_cert_thumbprint"),
    // Optional, separate credential for privileged tenant-admin storage reads (Get-PnPTenantSite).
    // Used only by that provider; never a fallback for other sources and never a write credential.
    adminStorageClientId: uuid("admin_storage_client_id"),
    adminStorageCertRef: text("admin_storage_cert_ref"),
    adminStorageCertThumbprint: text("admin_storage_cert_thumbprint"),
    // Operator-configured SharePoint library URL for version reports (Microsoft writes CSVs there).
    versionReportLocation: text("version_report_location"),
    writesEnabled: boolean("writes_enabled").notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: integer("version").notNull().default(1),
  },
  // MVP: one Microsoft tenant connection per workspace. Rows still carry explicit connection keys.
  (t) => [uniqueIndex("tenant_connections_ws_uq").on(t.workspaceId)],
);

export const capabilityChecks = pgTable(
  "capability_checks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => tenantConnections.id, { onDelete: "cascade" }),
    capability: text("capability").notNull(),
    state: capabilityState("state").notNull(),
    // Safe diagnostics only: HTTP status, Microsoft error code, granted-role presence. No tokens.
    evidence: jsonb("evidence").$type<Record<string, unknown>>().notNull().default({}),
    checkedAt: ts("checked_at").notNull(),
  },
  (t) => [uniqueIndex("capability_checks_uq").on(t.connectionId, t.capability)],
);

export const inventorySnapshots = pgTable(
  "inventory_snapshots",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => tenantConnections.id, { onDelete: "cascade" }),
    source: text("source").notNull(),
    status: snapshotStatus("status").notNull(),
    jobId: uuid("job_id"),
    startedAt: ts("started_at").notNull().defaultNow(),
    completedAt: ts("completed_at"),
    itemCount: integer("item_count").notNull().default(0),
    coverage: jsonb("coverage").$type<Record<string, unknown>>().notNull().default({}),
    error: jsonb("error").$type<Record<string, unknown>>(),
  },
  (t) => [index("inventory_snapshots_src_idx").on(t.connectionId, t.source, t.startedAt)],
);

/**
 * Current inventory state per (connection, source, external id). Items not seen in a later complete
 * snapshot are marked with missing_since rather than deleted, so disappearance can be reconciled.
 */
export const inventoryItems = pgTable(
  "inventory_items",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => tenantConnections.id, { onDelete: "cascade" }),
    source: text("source").notNull(),
    externalId: text("external_id").notNull(),
    data: jsonb("data").$type<Record<string, unknown>>().notNull(),
    firstSeenAt: ts("first_seen_at").notNull().defaultNow(),
    lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
    lastSnapshotId: uuid("last_snapshot_id").notNull(),
    missingSince: ts("missing_since"),
  },
  (t) => [
    uniqueIndex("inventory_items_uq").on(t.connectionId, t.source, t.externalId),
    index("inventory_items_ws_src_idx").on(t.workspaceId, t.source),
  ],
);

/**
 * Usage report rows without a usable entity identifier, kept per snapshot. row_no is a storage key
 * local to the snapshot, never an entity id across refreshes; these rows are not inventory, are
 * never joined to sites or groups and never take part in findings reconciliation.
 */
export const reportRows = pgTable(
  "report_rows",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => tenantConnections.id, { onDelete: "cascade" }),
    source: text("source").notNull(),
    snapshotId: uuid("snapshot_id")
      .notNull()
      .references(() => inventorySnapshots.id, { onDelete: "cascade" }),
    rowNo: integer("row_no").notNull(),
    reason: text("reason").notNull(),
    data: jsonb("data").$type<Record<string, unknown>>().notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex("report_rows_snapshot_row_uq").on(t.snapshotId, t.rowNo),
    index("report_rows_conn_src_snap_idx").on(t.connectionId, t.source, t.snapshotId),
  ],
);

export const findings = pgTable(
  "findings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => tenantConnections.id, { onDelete: "cascade" }),
    module: text("module").notNull(),
    kind: text("kind").notNull(),
    severity: severity("severity").notNull(),
    status: findingStatus("status").notNull().default("open"),
    dedupeKey: text("dedupe_key").notNull(),
    subjectSource: text("subject_source"),
    subjectExternalId: text("subject_external_id"),
    subjectLabel: text("subject_label"),
    // Tenant-wide security findings require tenant.security.read in addition to tenant.read.
    securitySensitive: boolean("security_sensitive").notNull().default(false),
    params: jsonb("params").$type<Record<string, unknown>>().notNull().default({}),
    firstSeenAt: ts("first_seen_at").notNull().defaultNow(),
    lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
    resolvedAt: ts("resolved_at"),
  },
  (t) => [
    uniqueIndex("findings_dedupe_uq").on(t.connectionId, t.dedupeKey),
    index("findings_ws_status_idx").on(t.workspaceId, t.status, t.severity),
  ],
);

/** Targets that identity/group/license writes must never touch (emergency, privileged, service accounts). */
export const protectedTargets = pgTable(
  "protected_targets",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => tenantConnections.id, { onDelete: "cascade" }),
    targetType: text("target_type").notNull(), // "user" | "group"
    externalId: text("external_id").notNull(),
    label: text("label").notNull(),
    reason: text("reason").notNull(),
    createdBy: uuid("created_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("protected_targets_uq").on(t.connectionId, t.targetType, t.externalId)],
);

/** Approved review exceptions, e.g. shared or service accounts excluded from inactive-license review. */
export const reviewExceptions = pgTable(
  "review_exceptions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => tenantConnections.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(), // "inactive_user"
    externalId: text("external_id").notNull(),
    reason: text("reason").notNull(),
    expiresAt: ts("expires_at"),
    createdBy: uuid("created_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("review_exceptions_uq").on(t.connectionId, t.kind, t.externalId)],
);

/** Site-level retention evidence for SharePoint cleanup eligibility. */
export const retentionEvidence = pgTable(
  "retention_evidence",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => tenantConnections.id, { onDelete: "cascade" }),
    siteUrl: text("site_url").notNull(),
    // "none_found" | "retention_or_hold_present" | "unknown"
    state: text("state").notNull(),
    evidence: jsonb("evidence").$type<Record<string, unknown>>().notNull().default({}),
    collectedAt: ts("collected_at").notNull(),
  },
  (t) => [uniqueIndex("retention_evidence_uq").on(t.connectionId, t.siteUrl)],
);

/** Admin-maintained purchase evidence for licenses Microsoft does not expose (Windows/Office). */
export const entitlementRecords = pgTable(
  "entitlement_records",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    product: text("product").notNull(),
    licenseModel: text("license_model").notNull(),
    quantity: integer("quantity").notNull(),
    sourceDescription: text("source_description").notNull(),
    evidenceDate: date("evidence_date", { mode: "string" }).notNull(),
    expiresOn: date("expires_on", { mode: "string" }),
    notes: text("notes"),
    createdBy: uuid("created_by").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    index("entitlement_records_ws_idx").on(t.workspaceId),
    check("entitlement_quantity_ck", sql`${t.quantity} >= 0 AND ${t.quantity} <= 1000000`),
  ],
);

// ---------------------------------------------------------------------------------------------
// Jobs, previews, approvals
// ---------------------------------------------------------------------------------------------

export const jobs = pgTable(
  "jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    connectionId: uuid("connection_id").references(() => tenantConnections.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    state: jobState("state").notNull(),
    requestedBy: uuid("requested_by"),
    requestedVia: actorType("requested_via").notNull().default("user"),
    previewId: uuid("preview_id"),
    approvalId: uuid("approval_id"),
    input: jsonb("input").$type<Record<string, unknown>>().notNull().default({}),
    result: jsonb("result").$type<Record<string, unknown>>(),
    checkpoint: jsonb("checkpoint").$type<Record<string, unknown>>(),
    error: jsonb("error").$type<Record<string, unknown>>(),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(3),
    runAfter: ts("run_after").notNull().defaultNow(),
    leaseOwner: text("lease_owner"),
    leaseExpiresAt: ts("lease_expires_at"),
    // Incremented on every claim. Worker writes are fenced on (lease_owner, lease_generation), so
    // a worker that lost its lease cannot write steps, checkpoints or mutation records.
    leaseGeneration: integer("lease_generation").notNull().default(0),
    heartbeatAt: ts("heartbeat_at"),
    cancelRequestedAt: ts("cancel_requested_at"),
    // Prevents overlapping destructive operations on the same scope (partial unique index below).
    scopeKey: text("scope_key"),
    // Set when a job ends with a possibly-applied remote change whose outcome is unresolved. The
    // per-resource barrier lives in scope_reservations; this flag is the job-level summary.
    scopeHold: boolean("scope_hold").notNull().default(false),
    // Deprecated (migration 0002): an acknowledgement used to release the hold. Kept only so
    // existing data survives; never read for conflict decisions.
    scopeHoldReleasedAt: ts("scope_hold_released_at"),
    scopeHoldReleasedBy: uuid("scope_hold_released_by"),
    // A human acknowledged the unresolved outcome. Records acknowledgement only; it never
    // removes the barrier.
    scopeHoldAcknowledgedAt: ts("scope_hold_acknowledged_at"),
    scopeHoldAcknowledgedBy: uuid("scope_hold_acknowledged_by"),
    // Read-only reconciliation produced completion evidence for every held resource.
    scopeHoldResolvedAt: ts("scope_hold_resolved_at"),
    scopeHoldResolvedByJob: uuid("scope_hold_resolved_by_job"),
    idempotencyKey: text("idempotency_key"),
    correlationId: uuid("correlation_id").notNull().defaultRandom(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    startedAt: ts("started_at"),
    finishedAt: ts("finished_at"),
  },
  (t) => [
    index("jobs_claim_idx").on(t.state, t.runAfter),
    index("jobs_ws_idx").on(t.workspaceId, t.createdAt),
    index("jobs_scope_hold_idx")
      .on(t.scopeKey)
      .where(sql`${t.scopeHold} AND ${t.scopeHoldResolvedAt} IS NULL`),
    uniqueIndex("jobs_idempotency_uq").on(t.workspaceId, t.idempotencyKey),
    uniqueIndex("jobs_active_scope_uq")
      .on(t.scopeKey)
      .where(
        sql`${t.scopeKey} IS NOT NULL AND ${t.state} IN ('queued','running','awaiting_approval','submitted_external','verifying','cancel_requested')`,
      ),
  ],
);

export const jobSteps = pgTable(
  "job_steps",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    key: text("key").notNull(),
    label: text("label").notNull(),
    state: stepState("state").notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    externalRef: text("external_ref"),
    detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
    startedAt: ts("started_at"),
    finishedAt: ts("finished_at"),
    updatedAt: updatedAt(),
  },
  (t) => [uniqueIndex("job_steps_key_uq").on(t.jobId, t.key)],
);

export const jobEvents = pgTable(
  "job_events",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    at: ts("at").notNull().defaultNow(),
    level: text("level").notNull(),
    message: text("message").notNull(),
    data: jsonb("data").$type<Record<string, unknown>>(),
  },
  (t) => [index("job_events_job_idx").on(t.jobId, t.id)],
);

/**
 * Immutable preview of a proposed mutation. `hash` is the SHA-256 of the canonical JSON of
 * kind, connection, scope, policy and candidates; approvals bind to it.
 */
export const previews = pgTable(
  "previews",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => tenantConnections.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    status: previewStatus("status").notNull().default("ready"),
    createdBy: uuid("created_by").notNull(),
    createdVia: actorType("created_via").notNull().default("user"),
    scope: jsonb("scope").$type<Record<string, unknown>>().notNull(),
    policy: jsonb("policy").$type<Record<string, unknown>>().notNull(),
    candidates: jsonb("candidates").$type<Array<Record<string, unknown>>>().notNull(),
    exclusions: jsonb("exclusions").$type<Array<Record<string, unknown>>>().notNull().default([]),
    summary: jsonb("summary").$type<Record<string, unknown>>().notNull(),
    exactManifest: boolean("exact_manifest").notNull(),
    permanent: boolean("permanent").notNull(),
    dataAsOf: ts("data_as_of").notNull(),
    hash: text("hash").notNull(),
    scopeKey: text("scope_key").notNull(),
    expiresAt: ts("expires_at").notNull(),
    createdAt: createdAt(),
  },
  (t) => [index("previews_ws_idx").on(t.workspaceId, t.createdAt)],
);

export const approvals = pgTable(
  "approvals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    connectionId: uuid("connection_id").notNull(),
    previewId: uuid("preview_id")
      .notNull()
      .references(() => previews.id, { onDelete: "cascade" }),
    previewHash: text("preview_hash").notNull(),
    approverId: uuid("approver_id")
      .notNull()
      .references(() => users.id),
    approvedAt: ts("approved_at").notNull().defaultNow(),
    reauthAt: ts("reauth_at").notNull(),
    expiresAt: ts("expires_at").notNull(),
    // Set atomically by the worker when execution begins; one approval permits one job.
    consumedAt: ts("consumed_at"),
    consumedByJobId: uuid("consumed_by_job_id"),
    revokedAt: ts("revoked_at"),
    revokedReason: text("revoked_reason"),
  },
  (t) => [
    uniqueIndex("approvals_preview_active_uq")
      .on(t.previewId)
      .where(sql`${t.revokedAt} IS NULL`),
  ],
);

/**
 * Per-resource conflict barrier for mutating jobs. One row per affected resource (site, user per
 * operation family, group, device), inserted atomically when a job is approved (or, for jobs
 * approved before this table existed, when it starts). A unique partial index makes intersecting
 * target sets conflict. Rows are released when the job ends with every item on that resource
 * resolved; otherwise they stay "held" until read-only reconciliation produces completion
 * evidence. A human acknowledgement never releases them.
 */
export const scopeReservations = pgTable(
  "scope_reservations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id").notNull(),
    connectionId: uuid("connection_id").notNull(),
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    resourceKey: text("resource_key").notNull(),
    // "active" while the job can still change the resource; "held" after an unresolved end.
    state: text("state").notNull().default("active"),
    createdAt: createdAt(),
    heldAt: ts("held_at"),
    releasedAt: ts("released_at"),
    releaseReason: text("release_reason"),
  },
  (t) => [
    uniqueIndex("scope_reservations_resource_uq")
      .on(t.resourceKey)
      .where(sql`${t.releasedAt} IS NULL`),
    index("scope_reservations_job_idx").on(t.jobId),
  ],
);

/** Exact-item mutation records for reconciliation after crashes or uncertain outcomes. */
export const mutationRecords = pgTable(
  "mutation_records",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    jobId: uuid("job_id")
      .notNull()
      .references(() => jobs.id, { onDelete: "cascade" }),
    itemKey: text("item_key").notNull(),
    // "pending" -> "attempted" -> "confirmed" | "not_found" | "failed" | "uncertain"
    state: text("state").notNull(),
    attemptedAt: ts("attempted_at"),
    resolvedAt: ts("resolved_at"),
    detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
  },
  (t) => [uniqueIndex("mutation_records_uq").on(t.jobId, t.itemKey)],
);

// ---------------------------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------------------------

export const tasks = pgTable(
  "tasks",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    visibility: taskVisibility("visibility").notNull().default("private"),
    assigneeId: uuid("assignee_id").references(() => users.id, { onDelete: "set null" }),
    title: text("title").notNull(),
    notes: text("notes"),
    status: taskStatus("status").notNull().default("todo"),
    priority: taskPriority("priority").notNull().default("normal"),
    // Timed tasks use due_at (UTC). All-day tasks use due_date (calendar date in workspace timezone).
    dueAt: ts("due_at"),
    dueDate: date("due_date", { mode: "string" }),
    sourceFindingId: uuid("source_finding_id").references(() => findings.id, { onDelete: "set null" }),
    sourceJobId: uuid("source_job_id").references(() => jobs.id, { onDelete: "set null" }),
    dedupeKey: text("dedupe_key"),
    completedAt: ts("completed_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    index("tasks_ws_idx").on(t.workspaceId, t.visibility),
    index("tasks_owner_idx").on(t.ownerId),
    uniqueIndex("tasks_dedupe_uq")
      .on(t.workspaceId, t.dedupeKey)
      .where(sql`${t.status} <> 'done'`),
    check("tasks_due_ck", sql`NOT (${t.dueAt} IS NOT NULL AND ${t.dueDate} IS NOT NULL)`),
    check("tasks_title_len_ck", sql`char_length(${t.title}) BETWEEN 1 AND 200`),
  ],
);

// ---------------------------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------------------------

export const auditEvents = pgTable(
  "audit_events",
  {
    id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
    at: ts("at").notNull().defaultNow(),
    actorType: actorType("actor_type").notNull(),
    actorUserId: uuid("actor_user_id"),
    mcpClientId: uuid("mcp_client_id"),
    workspaceId: uuid("workspace_id"),
    action: text("action").notNull(),
    targetType: text("target_type"),
    targetId: text("target_id"),
    result: auditResult("result").notNull(),
    detail: jsonb("detail").$type<Record<string, unknown>>().notNull().default({}),
    correlationId: uuid("correlation_id"),
  },
  (t) => [index("audit_ws_at_idx").on(t.workspaceId, t.at), index("audit_actor_idx").on(t.actorUserId, t.at)],
);

// ---------------------------------------------------------------------------------------------
// AI and MCP
// ---------------------------------------------------------------------------------------------

export const aiProviderSettings = pgTable(
  "ai_provider_settings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    provider: aiProvider("provider").notNull(),
    enabled: boolean("enabled").notNull().default(false),
    baseUrl: text("base_url"),
    model: text("model"),
    maxOutputTokens: integer("max_output_tokens").notNull().default(1024),
    maxToolSteps: integer("max_tool_steps").notNull().default(4),
    timeoutMs: integer("timeout_ms").notNull().default(60000),
    // Per-turn budget across all steps of one assistant run (input plus output tokens).
    maxTurnTokens: integer("max_turn_tokens").notNull().default(60000),
    // Optional per-turn cost ceiling; enforced only when cost rates are configured.
    maxTurnCost: doublePrecision("max_turn_cost"),
    // API key as key-ring envelope (AAD binds to row id). Never returned to the browser.
    apiKeyEnc: text("api_key_enc"),
    apiKeyHint: text("api_key_hint"),
    // Dated, operator-entered price assumptions used only for labelled cost estimates.
    costRates: jsonb("cost_rates").$type<{
      inputPerMTok?: number;
      outputPerMTok?: number;
      currency?: string;
      sourceDate?: string;
      source?: string;
    }>(),
    updatedBy: uuid("updated_by"),
    updatedAt: updatedAt(),
    version: integer("version").notNull().default(1),
  },
  (t) => [uniqueIndex("ai_provider_settings_uq").on(t.workspaceId, t.provider)],
);

export const chats = pgTable(
  "chats",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    // Stable per-chat pseudonym salt so sanitized context uses consistent placeholders.
    pseudonymSalt: text("pseudonym_salt").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("chats_owner_idx").on(t.ownerId, t.workspaceId)],
);

export const chatMessages = pgTable(
  "chat_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    chatId: uuid("chat_id")
      .notNull()
      .references(() => chats.id, { onDelete: "cascade" }),
    role: chatRole("role").notNull(),
    // Provider-facing (pseudonymized) text; replayed as history in later turns.
    content: text("content").notNull(),
    // Text shown to the chat owner, with pseudonyms resolved server-side.
    displayContent: text("display_content"),
    provider: aiProvider("provider"),
    model: text("model"),
    // Safe tool audit: tool names, argument summaries, authorization result. No raw tenant data.
    toolAudit: jsonb("tool_audit").$type<Array<Record<string, unknown>>>(),
    usage: jsonb("usage").$type<Record<string, unknown>>(),
    // Accepted memories included in the context of this assistant reply (ids only).
    memoryIds: jsonb("memory_ids").$type<string[]>(),
    createdAt: createdAt(),
  },
  (t) => [index("chat_messages_chat_idx").on(t.chatId, t.createdAt)],
);

export const mcpClients = pgTable(
  "mcp_clients",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // Human on whose authority the client acts; re-checked on every call.
    actingUserId: uuid("acting_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    tokenHash: text("token_hash").notNull(),
    tokenPrefix: text("token_prefix").notNull(),
    tools: text("tools").array().notNull(),
    expiresAt: ts("expires_at").notNull(),
    revokedAt: ts("revoked_at"),
    lastUsedAt: ts("last_used_at"),
    createdBy: uuid("created_by").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("mcp_clients_token_uq").on(t.tokenHash)],
);

// ---------------------------------------------------------------------------------------------
// Assistant memory (per user and workspace, off by default)
// ---------------------------------------------------------------------------------------------

export const aiMemorySettings = pgTable(
  "ai_memory_settings",
  {
    userId: uuid("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    enabled: boolean("enabled").notNull().default(false),
    retentionDays: integer("retention_days").notNull().default(180),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("ai_memory_settings_pk").on(t.userId, t.workspaceId),
    check("ai_memory_settings_retention_ck", sql`${t.retentionDays} BETWEEN 1 AND 730`),
  ],
);

/**
 * Long-term assistant memory. Owned by one user in one workspace; never shared, never readable by
 * administrators. Content is a key-ring envelope bound to the row id. "proposed" rows come from
 * the assistant and are never used until the owner accepts them.
 */
export const aiMemories = pgTable(
  "ai_memories",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind").notNull(),
    status: text("status").notNull(),
    contentEnc: text("content_enc").notNull(),
    charCount: integer("char_count").notNull(),
    source: text("source").notNull(),
    sourceChatId: uuid("source_chat_id").references(() => chats.id, { onDelete: "set null" }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    acceptedAt: ts("accepted_at"),
    lastUsedAt: ts("last_used_at"),
    expiresAt: ts("expires_at").notNull(),
  },
  (t) => [
    index("ai_memories_owner_idx").on(t.ownerId, t.workspaceId, t.status),
    check("ai_memories_kind_ck", sql`${t.kind} IN ('preference', 'context')`),
    check("ai_memories_status_ck", sql`${t.status} IN ('proposed', 'accepted')`),
    check("ai_memories_source_ck", sql`${t.source} IN ('user', 'assistant_proposal')`),
    check("ai_memories_size_ck", sql`${t.charCount} BETWEEN 1 AND 500`),
  ],
);

// ---------------------------------------------------------------------------------------------
// Automation: outbound n8n webhook connections, allowlisted workflow bindings and runs
// ---------------------------------------------------------------------------------------------

export const automationConnections = pgTable(
  "automation_connections",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    // Origin only (scheme, host, port). Must match the operator allowlist at every request.
    baseUrl: text("base_url").notNull(),
    webhookPrefix: text("webhook_prefix").notNull().default("webhook"),
    healthPath: text("health_path").notNull().default("healthz"),
    authHeaderName: text("auth_header_name").notNull(),
    // Header value as key-ring envelope (AAD binds to row id). Write-only.
    authSecretEnc: text("auth_secret_enc"),
    authSecretHint: text("auth_secret_hint"),
    enabled: boolean("enabled").notNull().default(true),
    lastTestAt: ts("last_test_at"),
    lastTestResult: text("last_test_result"),
    createdBy: uuid("created_by").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: integer("version").notNull().default(1),
  },
  (t) => [uniqueIndex("automation_connections_name_uq").on(t.workspaceId, t.name)],
);

export type AutomationInputField = {
  name: string;
  label: string;
  type: "string" | "number" | "boolean" | "enum";
  required: boolean;
  maxLength?: number;
  min?: number;
  max?: number;
  options?: string[];
};
export type AutomationSchedule = {
  enabled: boolean;
  mode: "interval" | "daily";
  intervalHours?: number;
  time?: string;
};

export const automationBindings = pgTable(
  "automation_bindings",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    connectionId: uuid("connection_id")
      .notNull()
      .references(() => automationConnections.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description"),
    kind: text("kind").notNull(),
    webhookPath: text("webhook_path").notNull(),
    inputFields: jsonb("input_fields").$type<AutomationInputField[]>().notNull().default([]),
    contextSource: text("context_source").notNull().default("none"),
    idempotent: boolean("idempotent").notNull().default(false),
    timeoutSeconds: integer("timeout_seconds").notNull().default(60),
    status: text("status").notNull().default("paused"),
    schedule: jsonb("schedule").$type<AutomationSchedule | null>(),
    scheduleNextAt: ts("schedule_next_at"),
    // Whose current authority scheduled runs use. Re-checked at every dispatch.
    ownerId: uuid("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdBy: uuid("created_by").notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: integer("version").notNull().default(1),
  },
  (t) => [
    uniqueIndex("automation_bindings_name_uq").on(t.workspaceId, t.name),
    check("automation_bindings_kind_ck", sql`${t.kind} IN ('report', 'findings_summary', 'tasks')`),
    check("automation_bindings_status_ck", sql`${t.status} IN ('active', 'paused', 'disabled')`),
    check("automation_bindings_context_ck", sql`${t.contextSource} IN ('none', 'findings', 'licenses')`),
    check("automation_bindings_timeout_ck", sql`${t.timeoutSeconds} BETWEEN 5 AND 300`),
  ],
);

export const automationRuns = pgTable(
  "automation_runs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    workspaceId: uuid("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    bindingId: uuid("binding_id")
      .notNull()
      .references(() => automationBindings.id, { onDelete: "cascade" }),
    initiatorId: uuid("initiator_id").notNull(),
    trigger: text("trigger").notNull(),
    state: text("state").notNull().default("queued"),
    idempotencyKey: text("idempotency_key").notNull(),
    correlationId: uuid("correlation_id").notNull().defaultRandom(),
    jobId: uuid("job_id"),
    input: jsonb("input").$type<Record<string, unknown>>().notNull().default({}),
    output: jsonb("output").$type<Record<string, unknown> | null>(),
    httpStatus: integer("http_status"),
    errorCode: text("error_code"),
    attempts: integer("attempts").notNull().default(0),
    slotAt: ts("slot_at"),
    createdAt: createdAt(),
    startedAt: ts("started_at"),
    finishedAt: ts("finished_at"),
    acknowledgedBy: uuid("acknowledged_by"),
    acknowledgedAt: ts("acknowledged_at"),
  },
  (t) => [
    uniqueIndex("automation_runs_idem_uq").on(t.idempotencyKey),
    index("automation_runs_binding_idx").on(t.bindingId, t.createdAt),
    check("automation_runs_trigger_ck", sql`${t.trigger} IN ('manual', 'test', 'schedule')`),
    check(
      "automation_runs_state_ck",
      sql`${t.state} IN ('queued', 'dispatching', 'completed', 'failed', 'uncertain', 'cancelled', 'refused')`,
    ),
  ],
);
