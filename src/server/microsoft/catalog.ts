/**
 * Single source of truth for Microsoft data sources, write actions, required permissions and
 * entitlements. Used by collectors, capability discovery, the in-app capability matrix and
 * docs/permission-matrix.md (kept in sync by tests/unit/catalog.test.ts).
 *
 * "docsReviewed" records the date the endpoint/permission was checked against Microsoft Learn.
 * "live" is always "pending" until an operator records a live validation; it is never inferred.
 */

export type Module =
  "overview" | "licensing" | "sharepoint" | "intune" | "entra" | "groups" | "exchange" | "apps" | "defender";

export type SourceDef = {
  key: string;
  module: Module;
  backend: "graph" | "graph-report" | "pnp" | "exchange" | "ipps";
  api: string;
  stability: "v1.0" | "beta" | "powershell";
  permissions: string[]; // application permissions (or resource roles for PowerShell)
  resourceRole?: string; // Entra/Exchange/SharePoint role requirement for PowerShell back ends
  entitlement: string;
  consentOwner: string;
  scope: "tenant" | "selected-sites";
  /**
   * Operator-selected deep scan of explicit Graph sites: queued only through the deep-scan route,
   * never by a module refresh, a schedule or the assistant.
   */
  deepScan?: boolean;
  /** Uses a Microsoft Graph beta API; opt-in per scan with an explicit acknowledgment. */
  experimental?: boolean;
  /** Subset of permissions that must appear in the token `roles` claim (Graph only). */
  tokenRoles?: string[];
  securitySensitive?: boolean;
  docsReviewed?: string;
};

export type ActionDef = {
  key: string;
  module: Module;
  api: string;
  permissions: string[];
  resourceRole?: string;
  entitlement: string;
  capability: string; // TenantOps capability required to approve/execute
  backend: "graph" | "pnp";
  docsReviewed?: string;
  notes: string;
};

const REVIEWED = "2026-11-18";
const REVIEWED_SP = "2026-11-22";
const REVIEWED_DEEP = "2026-11-22";
const GA = "Global Administrator or Privileged Role Administrator grants admin consent";

export const SOURCES: SourceDef[] = [
  {
    key: "m365.service_health",
    module: "overview",
    backend: "graph",
    api: "GET /admin/serviceAnnouncement/healthOverviews",
    stability: "v1.0",
    permissions: ["ServiceHealth.Read.All"],
    tokenRoles: ["ServiceHealth.Read.All"],
    entitlement: "Any Microsoft 365 subscription",
    consentOwner: GA,
    scope: "tenant",
  },
  {
    key: "m365.service_issues",
    module: "overview",
    backend: "graph",
    api: "GET /admin/serviceAnnouncement/issues?$filter=isResolved eq false",
    stability: "v1.0",
    permissions: ["ServiceHealth.Read.All"],
    tokenRoles: ["ServiceHealth.Read.All"],
    entitlement: "Any Microsoft 365 subscription",
    consentOwner: GA,
    scope: "tenant",
  },
  {
    key: "m365.subscribed_skus",
    module: "licensing",
    backend: "graph",
    api: "GET /subscribedSkus",
    stability: "v1.0",
    permissions: ["LicenseAssignment.Read.All"],
    tokenRoles: ["LicenseAssignment.Read.All", "Organization.Read.All", "Directory.Read.All"],
    entitlement: "Any Microsoft 365 subscription",
    consentOwner: GA,
    scope: "tenant",
  },
  {
    key: "m365.users",
    module: "overview",
    backend: "graph",
    api: "GET /users?$select=...,assignedLicenses,licenseAssignmentStates,signInActivity",
    stability: "v1.0",
    permissions: ["User.Read.All", "AuditLog.Read.All (signInActivity)"],
    tokenRoles: ["User.Read.All"],
    entitlement: "signInActivity requires Microsoft Entra ID P1 or P2",
    consentOwner: GA,
    scope: "tenant",
    docsReviewed: REVIEWED,
  },
  {
    key: "m365.deleted_users",
    module: "overview",
    backend: "graph",
    api: "GET /directory/deletedItems/microsoft.graph.user",
    stability: "v1.0",
    permissions: ["User.Read.All"],
    tokenRoles: ["User.Read.All"],
    entitlement: "Any Microsoft 365 subscription",
    consentOwner: GA,
    scope: "tenant",
  },
  {
    key: "m365.office_activations",
    module: "licensing",
    backend: "graph-report",
    api: "GET /reports/getOffice365ActivationsUserDetail",
    stability: "v1.0",
    permissions: ["Reports.Read.All"],
    tokenRoles: ["Reports.Read.All"],
    entitlement: "Microsoft 365 Apps entitlement; report privacy setting may conceal user names",
    consentOwner: GA,
    scope: "tenant",
  },
  {
    key: "sharepoint.sites",
    module: "sharepoint",
    backend: "graph",
    api: "GET /sites/getAllSites ($select includes sharepointIds)",
    stability: "v1.0",
    permissions: ["Sites.Read.All"],
    tokenRoles: ["Sites.Read.All", "Sites.ReadWrite.All", "Sites.FullControl.All"],
    entitlement:
      "SharePoint Online; basic site list for the Sites tab. Does not grant library, recycle bin or retention access",
    consentOwner: GA,
    scope: "tenant",
    docsReviewed: REVIEWED_SP,
  },
  {
    key: "sharepoint.site_usage",
    module: "sharepoint",
    backend: "graph-report",
    api: "GET /reports/getSharePointSiteUsageDetail(period='D7')",
    stability: "v1.0",
    permissions: ["Reports.Read.All"],
    tokenRoles: ["Reports.Read.All"],
    entitlement:
      "SharePoint Online; rows keyed by Site Id. The report privacy setting may conceal Site URL; concealed URLs are not resolved",
    consentOwner: GA,
    scope: "tenant",
    docsReviewed: REVIEWED_SP,
  },
  {
    key: "sharepoint.libraries",
    module: "sharepoint",
    backend: "pnp",
    api: "Get-PnPList (PnP.PowerShell 3.5.0)",
    stability: "powershell",
    permissions: ["SharePoint: Sites.FullControl.All or Sites.Selected with site grant"],
    resourceRole: "App-only certificate; Sites.Selected needs an explicit per-site grant",
    entitlement: "SharePoint Online",
    consentOwner: GA,
    scope: "selected-sites",
  },
  {
    key: "sharepoint.storage",
    module: "sharepoint",
    backend: "pnp",
    api: "Get-PnPTenantSite (admin site, tenant-wide, PnP.PowerShell 3.5.0); optional provider with its own credential",
    stability: "powershell",
    permissions: ["SharePoint: Sites.FullControl.All"],
    resourceRole:
      "Tenant admin site access requires app-only Sites.FullControl.All; Sites.Selected does not grant tenant enumeration",
    entitlement: "SharePoint Online",
    consentOwner: GA,
    scope: "tenant",
  },
  {
    key: "sharepoint.recycle_bin",
    module: "sharepoint",
    backend: "pnp",
    api: "Get-PnPRecycleBinItem -FirstStage/-SecondStage",
    stability: "powershell",
    permissions: ["SharePoint: Sites.FullControl.All or Sites.Selected (FullControl) with site grant"],
    entitlement: "SharePoint Online",
    consentOwner: GA,
    scope: "selected-sites",
    docsReviewed: REVIEWED,
  },
  {
    key: "sharepoint.version_analysis",
    module: "sharepoint",
    backend: "pnp",
    api: "New-/Get-PnPSiteFileVersionExpirationReportJob(Status), Get-PnPFile",
    stability: "powershell",
    permissions: ["SharePoint: Sites.FullControl.All or Sites.Selected (FullControl)"],
    entitlement:
      "SharePoint Online; remote write: Microsoft creates the report CSV in an operator-chosen library, so it runs with the write app after explicit consent",
    consentOwner: GA,
    scope: "selected-sites",
    docsReviewed: REVIEWED,
  },
  {
    key: "sharepoint.retention_evidence",
    module: "sharepoint",
    backend: "ipps",
    api: "Connect-IPPSSession; Get-RetentionCompliancePolicy -DistributionDetail; Get-CaseHoldPolicy",
    stability: "powershell",
    permissions: ["Exchange.ManageAsApp"],
    resourceRole: "Purview role allowing retention/hold policy reads (for example Compliance Administrator)",
    entitlement: "Microsoft Purview retention (included in E3/Business Premium variants; verify)",
    consentOwner: GA,
    scope: "selected-sites",
  },
  {
    key: "sharepoint.file_versions",
    module: "sharepoint",
    backend: "graph",
    api: "GET /sites/{id}/drives; GET /drives/{id}/root/delta; GET /drives/{id}/items/{id}/versions (metadata only)",
    stability: "v1.0",
    permissions: ["Sites.Read.All"],
    tokenRoles: [
      "Sites.Read.All",
      "Sites.ReadWrite.All",
      "Files.Read.All",
      "Files.ReadWrite.All",
      "Sites.FullControl.All",
    ],
    entitlement:
      "SharePoint Online; operator-selected scan of at most 5 sites, 10 libraries per site, 1000 files, 5 version pages per file. Not part of refreshes",
    consentOwner: GA,
    scope: "selected-sites",
    deepScan: true,
    docsReviewed: REVIEWED_DEEP,
  },
  {
    key: "sharepoint.libraries_graph",
    module: "sharepoint",
    backend: "graph",
    api: "GET /sites/{id}/drives ($select id,name,driveType,createdDateTime,lastModifiedDateTime,quota)",
    stability: "v1.0",
    permissions: ["Sites.Read.All"],
    tokenRoles: [
      "Sites.Read.All",
      "Sites.ReadWrite.All",
      "Files.Read.All",
      "Files.ReadWrite.All",
      "Sites.FullControl.All",
    ],
    entitlement:
      "SharePoint Online; operator-selected scan of at most 50 sites. Drive quota as reported (its scope for SharePoint libraries is not documented); no versioning settings in Graph v1.0",
    consentOwner: GA,
    scope: "selected-sites",
    deepScan: true,
    docsReviewed: "2026-11-25",
  },
  {
    key: "sharepoint.recycle_bin_beta",
    module: "sharepoint",
    backend: "graph",
    api: "GET /beta/sites/{id}/recycleBin/items (beta; experimental, opt-in per scan)",
    stability: "beta",
    permissions: ["Sites.Read.All"],
    tokenRoles: [
      "Sites.Read.All",
      "Sites.ReadWrite.All",
      "Files.Read.All",
      "Files.ReadWrite.All",
      "Sites.FullControl.All",
    ],
    entitlement:
      "SharePoint Online; beta API, may change or be unavailable. The documented item has no recycle bin stage, so stage coverage is not reported",
    consentOwner: GA,
    scope: "selected-sites",
    deepScan: true,
    experimental: true,
    docsReviewed: REVIEWED_DEEP,
  },
  {
    key: "intune.managed_devices",
    module: "intune",
    backend: "graph",
    api: "GET /deviceManagement/managedDevices",
    stability: "v1.0",
    permissions: ["DeviceManagementManagedDevices.Read.All"],
    tokenRoles: ["DeviceManagementManagedDevices.Read.All", "DeviceManagementManagedDevices.ReadWrite.All"],
    entitlement: "Active Intune license for the tenant",
    consentOwner: GA,
    scope: "tenant",
  },
  {
    key: "intune.device_policy_states",
    module: "intune",
    backend: "graph",
    api: "GET /deviceManagement/managedDevices/{id}/deviceCompliancePolicyStates",
    stability: "v1.0",
    permissions: ["DeviceManagementConfiguration.Read.All"],
    tokenRoles: ["DeviceManagementConfiguration.Read.All", "DeviceManagementConfiguration.ReadWrite.All"],
    entitlement: "Active Intune license for the tenant",
    consentOwner: GA,
    scope: "tenant",
  },
  {
    key: "entra.registration",
    module: "entra",
    backend: "graph",
    api: "GET /reports/authenticationMethods/userRegistrationDetails",
    stability: "v1.0",
    permissions: ["AuditLog.Read.All"],
    tokenRoles: ["AuditLog.Read.All"],
    entitlement: "Microsoft Entra ID P1 or P2 (reporting)",
    consentOwner: GA,
    scope: "tenant",
    securitySensitive: true,
    docsReviewed: REVIEWED,
  },
  {
    key: "entra.conditional_access",
    module: "entra",
    backend: "graph",
    api: "GET /identity/conditionalAccess/policies",
    stability: "v1.0",
    permissions: ["Policy.Read.All"],
    tokenRoles: ["Policy.Read.All"],
    entitlement: "Microsoft Entra ID P1",
    consentOwner: GA,
    scope: "tenant",
    securitySensitive: true,
  },
  {
    key: "entra.security_defaults",
    module: "entra",
    backend: "graph",
    api: "GET /policies/identitySecurityDefaultsEnforcementPolicy",
    stability: "v1.0",
    permissions: ["Policy.Read.All"],
    tokenRoles: ["Policy.Read.All"],
    entitlement: "Any Microsoft Entra tenant",
    consentOwner: GA,
    scope: "tenant",
    securitySensitive: true,
  },
  {
    key: "entra.signin_failures",
    module: "entra",
    backend: "graph",
    api: "GET /auditLogs/signIns?$filter=status/errorCode ne 0 and createdDateTime ge {7 days}",
    stability: "v1.0",
    permissions: ["AuditLog.Read.All"],
    tokenRoles: ["AuditLog.Read.All"],
    entitlement: "Microsoft Entra ID P1 or P2; retention is limited by license",
    consentOwner: GA,
    scope: "tenant",
    securitySensitive: true,
  },
  {
    key: "entra.risky_users",
    module: "entra",
    backend: "graph",
    api: "GET /identityProtection/riskyUsers?$filter=riskState eq 'atRisk'",
    stability: "v1.0",
    permissions: ["IdentityRiskyUser.Read.All"],
    tokenRoles: ["IdentityRiskyUser.Read.All", "IdentityRiskyUser.ReadWrite.All"],
    entitlement: "Microsoft Entra ID P2 for full risk detail",
    consentOwner: GA,
    scope: "tenant",
    securitySensitive: true,
  },
  {
    key: "entra.privileged_roles",
    module: "entra",
    backend: "graph",
    api: "GET /roleManagement/directory/roleAssignments?$expand=principal",
    stability: "v1.0",
    permissions: ["RoleManagement.Read.Directory"],
    tokenRoles: ["RoleManagement.Read.Directory", "RoleManagement.Read.All", "Directory.Read.All"],
    entitlement: "Any Microsoft Entra tenant",
    consentOwner: GA,
    scope: "tenant",
    securitySensitive: true,
  },
  {
    key: "groups.groups",
    module: "groups",
    backend: "graph",
    api: "GET /groups; /groups/{id}/owners (advanced query); /groups/{id}/members/$count (ConsistencyLevel: eventual)",
    stability: "v1.0",
    permissions: ["GroupMember.Read.All"],
    tokenRoles: ["GroupMember.Read.All", "Group.Read.All", "Directory.Read.All"],
    entitlement: "Any Microsoft 365 subscription",
    consentOwner: GA,
    scope: "tenant",
  },
  {
    key: "groups.teams_activity",
    module: "groups",
    backend: "graph-report",
    api: "GET /reports/getTeamsTeamActivityDetail(period='D30')",
    stability: "v1.0",
    permissions: ["Reports.Read.All"],
    tokenRoles: ["Reports.Read.All"],
    entitlement: "Microsoft Teams; report privacy setting may conceal names",
    consentOwner: GA,
    scope: "tenant",
  },
  {
    key: "exchange.shared_mailboxes",
    module: "exchange",
    backend: "exchange",
    api: "Get-EXOMailbox -RecipientTypeDetails SharedMailbox; Get-EXOMailboxStatistics (-Archive); Get-EXOMailboxPermission",
    stability: "powershell",
    permissions: ["Exchange.ManageAsApp"],
    resourceRole:
      "Office 365 Exchange Online Exchange.ManageAsApp alone does not authorize cmdlets: also assign the app's service principal a role for app-only Exchange PowerShell (Entra Global Reader, read-only) or an Exchange role group whose roles include Get-Mailbox, Get-MailboxStatistics and Get-MailboxPermission (check with Get-ManagementRole -Cmdlet). Exchange RBAC for Applications roles (Application Mail.Read and similar) are documented for mailbox data access, not as authorizing these cmdlets (unverified live)",
    entitlement: "Exchange Online",
    consentOwner: GA,
    scope: "tenant",
  },
  {
    key: "apps.applications",
    module: "apps",
    backend: "graph",
    api: "GET /applications, /applications/{id}/owners",
    stability: "v1.0",
    permissions: ["Application.Read.All"],
    tokenRoles: ["Application.Read.All", "Directory.Read.All"],
    entitlement: "Any Microsoft Entra tenant",
    consentOwner: GA,
    scope: "tenant",
  },
  {
    key: "apps.service_principals",
    module: "apps",
    backend: "graph",
    api: "GET /servicePrincipals",
    stability: "v1.0",
    permissions: ["Application.Read.All"],
    tokenRoles: ["Application.Read.All", "Directory.Read.All"],
    entitlement: "Any Microsoft Entra tenant",
    consentOwner: GA,
    scope: "tenant",
  },
  {
    key: "defender.alerts",
    module: "defender",
    backend: "graph",
    api: "GET /security/alerts_v2?$filter=status ne 'resolved' and (severity eq 'high' or severity eq 'medium')",
    stability: "v1.0",
    permissions: ["SecurityAlert.Read.All"],
    tokenRoles: ["SecurityAlert.Read.All", "SecurityAlert.ReadWrite.All"],
    entitlement: "Microsoft Defender XDR workloads; coverage depends on enabled products",
    consentOwner: GA,
    scope: "tenant",
    securitySensitive: true,
  },
  {
    key: "defender.incidents",
    module: "defender",
    backend: "graph",
    api: "GET /security/incidents?$filter=status ne 'resolved'",
    stability: "v1.0",
    permissions: ["SecurityIncident.Read.All"],
    tokenRoles: ["SecurityIncident.Read.All", "SecurityIncident.ReadWrite.All"],
    entitlement: "Microsoft Defender XDR",
    consentOwner: GA,
    scope: "tenant",
    securitySensitive: true,
  },
];

export const ACTIONS: ActionDef[] = [
  {
    key: "license.change",
    module: "licensing",
    backend: "graph",
    api: "POST /users/{id}/assignLicense",
    permissions: ["LicenseAssignment.ReadWrite.All"],
    entitlement: "Available seats in the target SKU; usageLocation set",
    capability: "licenses.change",
    notes:
      "Direct assignments only. Group-inherited licenses are shown and blocked; change group membership deliberately instead.",
  },
  {
    key: "identity.block",
    module: "entra",
    backend: "graph",
    api: "PATCH /users/{id} {accountEnabled:false}",
    permissions: ["User.EnableDisableAccount.All", "User.Read.All"],
    resourceRole:
      "Admin targets would need a privileged Entra role on the app; TenantOps blocks privileged targets instead",
    entitlement: "Any Microsoft Entra tenant",
    capability: "identity.act",
    docsReviewed: REVIEWED,
    notes:
      "Cloud-only, non-privileged, non-protected users and guests. Synced users must be changed on-premises.",
  },
  {
    key: "identity.unblock",
    module: "entra",
    backend: "graph",
    api: "PATCH /users/{id} {accountEnabled:true}",
    permissions: ["User.EnableDisableAccount.All", "User.Read.All"],
    entitlement: "Any Microsoft Entra tenant",
    capability: "identity.act",
    docsReviewed: REVIEWED,
    notes: "Same eligibility rules as block.",
  },
  {
    key: "identity.revoke_sessions",
    module: "entra",
    backend: "graph",
    api: "POST /users/{id}/revokeSignInSessions",
    permissions: ["User.RevokeSessions.All"],
    entitlement: "Any Microsoft Entra tenant",
    capability: "identity.act",
    docsReviewed: REVIEWED,
    notes:
      "Revocation can take a few minutes. Does not revoke sessions for external users (home tenant). Existing access tokens stay valid until expiry.",
  },
  {
    key: "group.member_add",
    module: "groups",
    backend: "graph",
    api: "POST /groups/{id}/members/$ref",
    permissions: ["GroupMember.ReadWrite.All"],
    entitlement: "Any Microsoft 365 subscription",
    capability: "groups.manage",
    notes:
      "Cloud-only assigned groups; not role-assignable, dynamic, synced or mail-enabled security groups.",
  },
  {
    key: "group.member_remove",
    module: "groups",
    backend: "graph",
    api: "DELETE /groups/{id}/members/{memberId}/$ref",
    permissions: ["GroupMember.ReadWrite.All"],
    entitlement: "Any Microsoft 365 subscription",
    capability: "groups.manage",
    notes: "Same eligibility; group-based license effects are shown before approval.",
  },
  {
    key: "group.owner_add",
    module: "groups",
    backend: "graph",
    api: "POST /groups/{id}/owners/$ref",
    permissions: ["Group.ReadWrite.All"],
    entitlement: "Any Microsoft 365 subscription",
    capability: "groups.manage",
    docsReviewed: REVIEWED,
    notes: "Teams owner sync can take up to two hours.",
  },
  {
    key: "group.owner_remove",
    module: "groups",
    backend: "graph",
    api: "DELETE /groups/{id}/owners/{ownerId}/$ref",
    permissions: ["Group.ReadWrite.All"],
    entitlement: "Any Microsoft 365 subscription",
    capability: "groups.manage",
    notes: "Removing the final owner is blocked.",
  },
  {
    key: "intune.sync",
    module: "intune",
    backend: "graph",
    api: "POST /deviceManagement/managedDevices/{id}/syncDevice",
    permissions: ["DeviceManagementManagedDevices.PrivilegedOperations.All"],
    entitlement: "Active Intune license",
    capability: "devices.sync",
    docsReviewed: REVIEWED,
    notes: "A sync request is not remediation. Result is verified by a later lastSyncDateTime.",
  },
  {
    key: "sharepoint.recycle_purge",
    module: "sharepoint",
    backend: "pnp",
    api: "Clear-PnPRecycleBinItem -Identity <id> -Force",
    permissions: ["SharePoint: Sites.FullControl.All or Sites.Selected (FullControl) with site grant"],
    entitlement: "SharePoint Online",
    capability: "cleanup.approve",
    docsReviewed: REVIEWED,
    notes:
      "Explicit item identities only. Permanent from either stage (PnP: -Identity deletes permanently). Requires fresh, complete retention evidence showing no policy or hold for the site.",
  },
  {
    key: "sharepoint.version_trim",
    module: "sharepoint",
    backend: "pnp",
    api: "New-/Get-/Remove-PnP(Site|Library)FileVersionBatchDeleteJob",
    permissions: ["SharePoint: Sites.FullControl.All or Sites.Selected (FullControl) with site grant"],
    entitlement: "SharePoint Online",
    capability: "cleanup.approve",
    docsReviewed: REVIEWED,
    notes:
      "Permanent, bypasses the recycle bin. Requires the same retention evidence gate as purge; Microsoft also keeps versions under retention or eDiscovery holds. Submitted at most once per job; native job evaluates data after submission.",
  },
];

export function sourceDef(key: string): SourceDef {
  const s = SOURCES.find((x) => x.key === key);
  if (!s) throw new Error(`Unknown source ${key}`);
  return s;
}

export const MODULE_SOURCES: Record<Module, string[]> = SOURCES.reduce(
  (acc, s) => {
    (acc[s.module] ??= []).push(s.key);
    return acc;
  },
  {} as Record<Module, string[]>,
);

/** Sources refreshed by a module-level refresh (tenant-scoped only; site scans are explicit). */
export function refreshableSources(module?: Module): string[] {
  return SOURCES.filter((s) => s.scope === "tenant" && (!module || s.module === module)).map((s) => s.key);
}

/** Capability keys for write operations, probed by checking the write app token's roles. */
export const WRITE_CAPABILITY_KEYS = ACTIONS.map((a) => `write:${a.key}`);

/**
 * Execution budget of a refresh job. Group enrichment walks every group (two reads per group) in
 * resumable 4-minute runs, so a refresh that includes it may continue more often; other sources
 * keep the default of 3 executions.
 */
/**
 * Sources served by an optional provider with its own credential. A module refresh or schedule
 * leaves them out while that credential is not configured (an explicit request still reports
 * "optional provider not configured"), so an unconfigured provider is never scheduled to fail.
 */
export function withoutUnconfiguredOptional(
  sources: string[],
  conn: { adminStorageClientId: string | null; adminStorageCertRef: string | null },
  mode: "demo" | "live",
): string[] {
  if (mode === "demo" || (conn.adminStorageClientId && conn.adminStorageCertRef)) return sources;
  return sources.filter((s) => s !== "sharepoint.storage");
}

export function refreshMaxAttempts(sources: string[]): number {
  return sources.includes("groups.groups") ? 8 : 3;
}
