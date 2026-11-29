/**
 * Operations that cannot be offered against a live tenant in this release because the evidence
 * needed to run them safely cannot be established (see docs/known-limitations.md):
 *
 * - SharePoint cleanup: complete eDiscovery case-hold visibility and coverage of retention labels
 *   already applied to items cannot be proven by the read app, so retention eligibility is never
 *   confirmed for a live site.
 * - Identity and group actions: privilege coverage is incomplete (PIM for Groups eligibility is
 *   not checked, transitive membership reads are eventually consistent) and no source has been
 *   verified against a tenant.
 *
 * Enforced centrally at capability lookup, preview creation, approval and execution. Demo
 * workspaces use synthetic fixtures that state their coverage explicitly; passing there is not
 * evidence of live readiness.
 */
export const LIVE_UNAVAILABLE: Readonly<Record<string, string>> = {
  "sp.recycle_purge": "retention_coverage_unverified",
  "sp.version_trim": "retention_coverage_unverified",
  "identity.block": "privilege_coverage_unverified",
  "identity.unblock": "privilege_coverage_unverified",
  "identity.revoke_sessions": "privilege_coverage_unverified",
  "group.member_add": "privilege_coverage_unverified",
  "group.member_remove": "privilege_coverage_unverified",
  "group.owner_add": "privilege_coverage_unverified",
  "group.owner_remove": "privilege_coverage_unverified",
};

/** Same rule keyed by catalog action key (write:<key>), for capability views. */
export const LIVE_UNAVAILABLE_ACTIONS: Readonly<Record<string, string>> = {
  "sharepoint.recycle_purge": LIVE_UNAVAILABLE["sp.recycle_purge"]!,
  "sharepoint.version_trim": LIVE_UNAVAILABLE["sp.version_trim"]!,
  "identity.block": LIVE_UNAVAILABLE["identity.block"]!,
  "identity.unblock": LIVE_UNAVAILABLE["identity.unblock"]!,
  "identity.revoke_sessions": LIVE_UNAVAILABLE["identity.revoke_sessions"]!,
  "group.member_add": LIVE_UNAVAILABLE["group.member_add"]!,
  "group.member_remove": LIVE_UNAVAILABLE["group.member_remove"]!,
  "group.owner_add": LIVE_UNAVAILABLE["group.owner_add"]!,
  "group.owner_remove": LIVE_UNAVAILABLE["group.owner_remove"]!,
};

export function liveUnavailableReason(kind: string, mode: "demo" | "live"): string | null {
  return mode === "live" ? (LIVE_UNAVAILABLE[kind] ?? null) : null;
}
