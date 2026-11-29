import type { GraphClient } from "../microsoft/graph";

/**
 * Privilege sources checked immediately before an identity or group change. Each source is a
 * documented Microsoft Graph v1.0 read (contracts reviewed 2026-11-19, not live-verified):
 *
 * - directActive: GET /roleManagement/directory/roleAssignments?$filter=principalId eq '<id>'
 *   (active assignments, any directory scope, including administrative-unit scopes)
 * - pimEligible: GET /roleManagement/directory/roleEligibilityScheduleInstances?$filter=principalId
 *   eq '<id>' (RoleEligibilitySchedule.Read.Directory or RoleManagement.Read.Directory)
 * - transitiveGroups: GET /users/<id>/transitiveMemberOf with ConsistencyLevel: eventual and
 *   $count=true (advanced query, required for $select). Membership of any role-assignable group
 *   or directory role counts as privileged. A group returned without isAssignableToRole (limited
 *   information for inaccessible objects) makes the result unknown.
 *
 * - pimGroupEligible: GET /identityGovernance/privilegedAccess/group/eligibilityScheduleInstances
 *   ?$filter=principalId eq '<id>' (the filter on principalId or groupId is required;
 *   PrivilegedEligibilitySchedule.Read.AzureADGroup). Eligible membership or ownership of a
 *   role-assignable group counts as privileged; each group is read for isAssignableToRole.
 * - roleGroupOwner: GET /groups?$filter=isAssignableToRole eq true (advanced query) and
 *   GET /groups/{id}/owners for each (GroupMember.Read.All). An owner of a role-assignable group can
 *   change its membership. GET /users/{id}/ownedObjects does not support application permissions,
 *   so ownership is read from the groups side. Cached per Graph client (one job execution).
 *
 * Not covered: the eventual consistency of the transitive index (a just-granted membership can be
 * missing for a while). Live workspaces keep identity and group actions unavailable
 * (operations/availability.ts) until the owner accepts that residual risk after live validation;
 * demo fixtures answer every source explicitly. Any unreadable, refused or truncated source makes
 * the result unknown, never "no privilege".
 */
export type PrivilegeAssessment = {
  privileged: boolean;
  unknown: boolean;
  sources: Record<
    "directActive" | "pimEligible" | "transitiveGroups" | "pimGroupEligible" | "roleGroupOwner",
    "none" | "privileged" | "unreadable"
  >;
  notCovered: string[];
};

export async function assessPrivilege(read: GraphClient, userId: string): Promise<PrivilegeAssessment> {
  const sources: PrivilegeAssessment["sources"] = {
    directActive: "unreadable",
    pimEligible: "unreadable",
    transitiveGroups: "unreadable",
    pimGroupEligible: "unreadable",
    roleGroupOwner: "unreadable",
  };
  const filter = encodeURIComponent(`principalId eq '${userId}'`);
  // A listing cut off at the page cap is not a complete answer: treat it as unreadable.
  const listed = async (path: string) => {
    let n = 0;
    let next: string | null = null;
    for await (const p of read.pages<Record<string, unknown>>(path, { maxPages: 20 })) {
      n += p.items.length;
      next = p.nextLink;
    }
    if (next) throw new Error("truncated");
    return n;
  };
  try {
    sources.directActive =
      (await listed(
        `/roleManagement/directory/roleAssignments?$filter=${filter}&$select=id,roleDefinitionId`,
      )) > 0
        ? "privileged"
        : "none";
  } catch {
    /* unreadable */
  }
  try {
    sources.pimEligible =
      (await listed(
        `/roleManagement/directory/roleEligibilityScheduleInstances?$filter=${filter}&$select=id,roleDefinitionId`,
      )) > 0
        ? "privileged"
        : "none";
  } catch {
    /* unreadable */
  }
  try {
    let verdict: "none" | "privileged" | "unreadable" = "none";
    let next: string | null = null;
    for await (const p of read.pages<Record<string, unknown>>(
      `/users/${encodeURIComponent(userId)}/transitiveMemberOf?$select=id,isAssignableToRole&$count=true&$top=999`,
      { headers: { ConsistencyLevel: "eventual" }, maxPages: 50 },
    )) {
      next = p.nextLink;
      for (const o of p.items) {
        const type = String(o["@odata.type"] ?? "");
        if (type === "#microsoft.graph.directoryRole") verdict = "privileged";
        else if (type === "#microsoft.graph.group") {
          if (o.isAssignableToRole === true) verdict = "privileged";
          else if (o.isAssignableToRole !== false && verdict !== "privileged") verdict = "unreadable";
        }
      }
    }
    sources.transitiveGroups = next && verdict !== "privileged" ? "unreadable" : verdict;
  } catch {
    /* unreadable */
  }
  try {
    const eligible: Record<string, unknown>[] = [];
    let next: string | null = null;
    for await (const p of read.pages<Record<string, unknown>>(
      `/identityGovernance/privilegedAccess/group/eligibilityScheduleInstances?$filter=${filter}&$select=id,groupId,accessId`,
      { maxPages: 20 },
    )) {
      eligible.push(...p.items);
      next = p.nextLink;
    }
    if (next) throw new Error("truncated");
    let verdict: "none" | "privileged" | "unreadable" = "none";
    const groupIds = [...new Set(eligible.map((e) => String(e.groupId ?? "")))];
    if (groupIds.some((g) => !g) || groupIds.length > 100) verdict = "unreadable";
    for (const gid of groupIds.slice(0, 100)) {
      if (!gid) continue;
      const grp = await read.get<{ isAssignableToRole?: boolean | null }>(
        `/groups/${encodeURIComponent(gid)}?$select=id,isAssignableToRole`,
      );
      if (grp.isAssignableToRole === true) verdict = "privileged";
      else if (grp.isAssignableToRole !== false && verdict !== "privileged") verdict = "unreadable";
    }
    sources.pimGroupEligible = verdict;
  } catch {
    /* unreadable: refused (license or consent), truncated or failed */
  }
  try {
    const owners = await roleGroupOwners(read);
    sources.roleGroupOwner = owners.has(userId) ? "privileged" : "none";
  } catch {
    /* unreadable */
  }
  const values = Object.values(sources);
  return {
    privileged: values.includes("privileged"),
    unknown: values.includes("unreadable"),
    sources,
    notCovered: ["transitive_index_eventual_consistency"],
  };
}

/** Upper bound for role-assignable groups read per execution (Entra allows at most 500). */
const ROLE_GROUP_LIMIT = 500;
const ownerCache = new WeakMap<GraphClient, Promise<Set<string>>>();

/**
 * Owners of every role-assignable group, read once per Graph client (one job execution). Throws
 * when any listing is refused or truncated, so the caller treats ownership as unknown.
 */
function roleGroupOwners(read: GraphClient): Promise<Set<string>> {
  let p = ownerCache.get(read);
  if (!p) {
    p = (async () => {
      const groups: string[] = [];
      let next: string | null = null;
      for await (const page of read.pages<Record<string, unknown>>(
        "/groups?$filter=isAssignableToRole eq true&$count=true&$select=id&$top=999",
        { headers: { ConsistencyLevel: "eventual" }, maxPages: 5 },
      )) {
        groups.push(...page.items.map((g) => String(g.id)));
        next = page.nextLink;
      }
      if (next || groups.length > ROLE_GROUP_LIMIT) throw new Error("truncated");
      const owners = new Set<string>();
      for (const gid of groups) {
        let more: string | null = null;
        for await (const page of read.pages<Record<string, unknown>>(
          `/groups/${encodeURIComponent(gid)}/owners?$select=id&$count=true&$top=999`,
          { headers: { ConsistencyLevel: "eventual" }, maxPages: 5 },
        )) {
          for (const o of page.items) owners.add(String(o.id));
          more = page.nextLink;
        }
        if (more) throw new Error("truncated");
      }
      return owners;
    })();
    ownerCache.set(read, p);
    // A failed read is not cached as an answer for later targets of the same execution.
    p.catch(() => ownerCache.delete(read));
  }
  return p;
}
