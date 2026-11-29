import type { Collector } from "./types";
import * as g from "./graph-collectors";
import * as p from "./ps-collectors";
import * as d from "./deep-scan";

/** Source key -> collector. Keys must match src/server/microsoft/catalog.ts. */
export const COLLECTORS: Record<string, Collector> = {
  "m365.service_health": g.serviceHealth,
  "m365.service_issues": g.serviceIssues,
  "m365.subscribed_skus": g.subscribedSkus,
  "m365.users": g.users,
  "m365.deleted_users": g.deletedUsers,
  "m365.office_activations": g.officeActivations,
  "sharepoint.sites": g.sharepointSites,
  "sharepoint.site_usage": g.sharepointSiteUsage,
  "sharepoint.storage": p.sharepointStorage,
  "sharepoint.libraries": p.sharepointLibraries,
  "sharepoint.recycle_bin": p.sharepointRecycleBin,
  "sharepoint.retention_evidence": p.retentionEvidence,
  "sharepoint.file_versions": d.fileVersions,
  "sharepoint.recycle_bin_beta": d.recycleBinBeta,
  "sharepoint.libraries_graph": d.libraryMetadata,
  "intune.managed_devices": g.managedDevices,
  "intune.device_policy_states": g.devicePolicyStates,
  "entra.registration": g.registration,
  "entra.conditional_access": g.conditionalAccess,
  "entra.security_defaults": g.securityDefaults,
  "entra.signin_failures": g.signInFailures,
  "entra.risky_users": g.riskyUsers,
  "entra.privileged_roles": g.privilegedRoles,
  "groups.groups": g.groupsCollector,
  "groups.teams_activity": g.teamsActivity,
  "exchange.shared_mailboxes": p.sharedMailboxes,
  "apps.applications": g.applications,
  "apps.service_principals": g.servicePrincipals,
  "defender.alerts": g.defenderAlerts,
  "defender.incidents": g.defenderIncidents,
};

/** Sources whose collection depends on another source being refreshed first in the same job. */
export const SOURCE_ORDER = ["intune.managed_devices", "intune.device_policy_states"];
