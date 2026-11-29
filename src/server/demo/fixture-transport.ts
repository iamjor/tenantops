import { eq } from "drizzle-orm";
import { db, schema } from "../db/client";
import { GRAPH_ROOT, type GraphRequest, type GraphResponse, type GraphTransport } from "../microsoft/graph";
import { SOURCES, ACTIONS } from "../microsoft/catalog";
import { demoDeltaItems, demoDrives, demoRecycleItems, demoVersions } from "./deep-scan-fixtures";
import { buildDemoGraphState, demoStaticResponses, DEMO_TENANT_ID, type DemoGraphState } from "./dataset";

/**
 * Synthetic Microsoft Graph for demo workspaces and contract tests. Responses follow Graph v1.0
 * shapes, paginate with @odata.nextLink, and apply mutations to persisted demo state so that
 * verification reads observe the change. Never reachable from a live workspace.
 */

export type FixtureOptions = {
  /** Path prefix (after /v1.0) -> forced error, to emulate missing licenses or permissions. */
  failures?: Record<string, { status: number; code: string; message?: string }>;
  /** Path prefixes that return 429 once before succeeding. */
  throttleOnce?: string[];
  /** Persist state in app_settings for this connection (demo runtime). Omit for in-memory tests. */
  persistKey?: string;
  pageSize?: number;
  grantedRoles?: string[];
  now?: Date;
};

const DEFAULT_FAILURES: FixtureOptions["failures"] = {
  // The demo tenant has no Microsoft Entra ID P2.
  "/identityProtection/riskyUsers": {
    status: 403,
    code: "Forbidden",
    message: "The tenant does not have a valid Microsoft Entra ID P2 license.",
  },
};

const json = (status: number, body: unknown, headers: Record<string, string> = {}): GraphResponse => ({
  status,
  headers: new Headers({ "content-type": "application/json", ...headers }),
  body,
  text: JSON.stringify(body),
});
const notFound = () => json(404, { error: { code: "itemNotFound", message: "not found" } });

const csv = (text: string): GraphResponse => ({
  status: 200,
  headers: new Headers({ "content-type": "application/octet-stream" }),
  body: undefined,
  text,
});

export class FixtureGraphTransport implements GraphTransport {
  readonly kind = "fixture" as const;
  private throttled = new Set<string>();
  private constructor(
    private state: DemoGraphState,
    private readonly opts: FixtureOptions,
  ) {}

  static async create(opts: FixtureOptions = {}): Promise<FixtureGraphTransport> {
    let state: DemoGraphState | undefined;
    if (opts.persistKey) {
      const [row] = await db()
        .select()
        .from(schema.appSettings)
        .where(eq(schema.appSettings.key, opts.persistKey))
        .limit(1);
      state = row?.value as DemoGraphState | undefined;
    }
    state ??= buildDemoGraphState(opts.now);
    const t = new FixtureGraphTransport(state, { failures: DEFAULT_FAILURES, ...opts });
    if (opts.persistKey) await t.persist();
    return t;
  }

  async grantedRoles(): Promise<string[]> {
    if (this.opts.grantedRoles) return this.opts.grantedRoles;
    const roles = new Set<string>();
    for (const s of SOURCES) if (s.tokenRoles?.[0]) roles.add(s.tokenRoles[0]);
    for (const a of ACTIONS) for (const p of a.permissions) if (/^[A-Z][A-Za-z.]+$/.test(p)) roles.add(p);
    return [...roles];
  }

  private async persist() {
    if (!this.opts.persistKey) return;
    await db()
      .insert(schema.appSettings)
      .values({ key: this.opts.persistKey, value: this.state })
      .onConflictDoUpdate({
        target: schema.appSettings.key,
        set: { value: this.state, updatedAt: new Date() },
      });
  }

  snapshot(): DemoGraphState {
    return this.state;
  }

  private page(url: URL, items: unknown[]): GraphResponse {
    const size = this.opts.pageSize ?? 10;
    const skip = Number(url.searchParams.get("$skiptoken") ?? "0") || 0;
    const slice = items.slice(skip, skip + size);
    const body: Record<string, unknown> = { value: slice };
    if (skip + size < items.length) {
      const next = new URL(url.href);
      next.searchParams.set("$skiptoken", String(skip + size));
      body["@odata.nextLink"] = next.href;
    }
    return json(200, body);
  }

  async send(req: GraphRequest): Promise<GraphResponse> {
    const url = new URL(req.url);
    const path = decodeURIComponent(url.pathname.replace(/^\/v1\.0/, ""));
    for (const [prefix, f] of Object.entries(this.opts.failures ?? {})) {
      if (path.startsWith(prefix))
        return json(f.status, { error: { code: f.code, message: f.message ?? f.code } });
    }
    for (const prefix of this.opts.throttleOnce ?? []) {
      if (path.startsWith(prefix) && !this.throttled.has(prefix)) {
        this.throttled.add(prefix);
        return json(
          429,
          { error: { code: "TooManyRequests", message: "Throttled" } },
          { "retry-after": "0" },
        );
      }
    }
    if (req.method === "GET") return this.get(url, path);
    const res = await this.mutate(req.method, path, req.body);
    await this.persist();
    return res;
  }

  private get(url: URL, path: string): GraphResponse {
    const st = this.state;
    const stat = demoStaticResponses(st, this.opts.now);
    const now = (this.opts.now ?? new Date()).toISOString();
    if (path === "/admin/serviceAnnouncement/healthOverviews")
      return this.page(url, stat.healthOverviews as unknown[]);
    if (path === "/admin/serviceAnnouncement/issues") return this.page(url, stat.issues as unknown[]);
    if (path === "/subscribedSkus") return json(200, { value: st.skus });
    if (path === "/users") {
      const filter = url.searchParams.get("$filter");
      const list = filter?.includes("userType eq 'Guest'")
        ? st.users.filter((u) => u.userType === "Guest")
        : st.users;
      return this.page(url, list);
    }
    const userMatch = /^\/users\/([^/]+)$/.exec(path);
    if (userMatch) {
      const u = st.users.find((x) => x.id === userMatch[1]);
      return u
        ? json(200, u)
        : json(404, { error: { code: "Request_ResourceNotFound", message: "not found" } });
    }
    if (path === "/directory/deletedItems/microsoft.graph.user") return this.page(url, st.deletedUsers);
    if (path === "/reports/getOffice365ActivationsUserDetail") return csv(stat.activationsCsv as string);
    if (path === "/sites/getAllSites") return this.page(url, stat.sites as unknown[]);
    // Deep scans (operator-selected): libraries, drive delta, versions and the beta recycle bin.
    const drivesMatch = /^\/sites\/([^/]+)\/drives$/.exec(path);
    if (drivesMatch) {
      const drives = demoDrives(drivesMatch[1]!);
      return drives ? json(200, { value: drives }) : notFound();
    }
    const deltaMatch = /^\/drives\/([^/]+)\/root\/delta$/.exec(path);
    if (deltaMatch) {
      const items = demoDeltaItems(deltaMatch[1]!);
      return items ? this.page(url, items) : notFound();
    }
    const versionsMatch = /^\/drives\/([^/]+)\/items\/([^/]+)\/versions$/.exec(path);
    if (versionsMatch) {
      const versions = demoVersions(versionsMatch[2]!);
      return versions ? this.page(url, versions) : notFound();
    }
    const recycleMatch = /^\/beta\/sites\/([^/]+)\/recycleBin\/items$/.exec(path);
    if (recycleMatch) {
      const items = demoRecycleItems(recycleMatch[1]!);
      return items ? this.page(url, items) : notFound();
    }
    if (path === "/reports/getSharePointSiteUsageDetail(period='D7')")
      return csv(stat.siteUsageCsv as string);
    if (path === "/reports/getTeamsTeamActivityDetail(period='D30')") return csv(stat.teamsCsv as string);
    if (path === "/deviceManagement/managedDevices") {
      // A sync request is reflected as a newer lastSyncDateTime on the next read.
      const list = st.devices.map((d) =>
        st.syncRequests[String(d.id)] ? { ...d, lastSyncDateTime: now } : d,
      );
      return this.page(url, list);
    }
    const devMatch = /^\/deviceManagement\/managedDevices\/([^/]+)(\/deviceCompliancePolicyStates)?$/.exec(
      path,
    );
    if (devMatch) {
      const d = st.devices.find((x) => x.id === devMatch[1]);
      if (!d) return json(404, { error: { code: "ResourceNotFound", message: "not found" } });
      if (!devMatch[2]) return json(200, st.syncRequests[String(d.id)] ? { ...d, lastSyncDateTime: now } : d);
      const bad = d.complianceState !== "compliant";
      return json(200, {
        value: [
          {
            id: "pol-1",
            displayName: "Windows baseline compliance",
            state: bad ? d.complianceState : "compliant",
            platformType: "windows10AndLater",
            settingStates: bad
              ? [
                  {
                    setting: "Windows10CompliancePolicy.BitLockerEnabled",
                    settingName: "BitLockerEnabled",
                    state: "nonCompliant",
                    errorCode: 0,
                  },
                  {
                    setting: "Windows10CompliancePolicy.OsMinimumVersion",
                    settingName: "OsMinimumVersion",
                    state: "nonCompliant",
                    errorCode: 0,
                  },
                ]
              : [],
          },
        ],
      });
    }
    if (path === "/reports/authenticationMethods/userRegistrationDetails")
      return this.page(url, stat.registration as unknown[]);
    if (path === "/identity/conditionalAccess/policies")
      return this.page(url, stat.conditionalAccess as unknown[]);
    if (path === "/policies/identitySecurityDefaultsEnforcementPolicy")
      return json(200, stat.securityDefaults);
    if (path === "/auditLogs/signIns") return this.page(url, stat.signIns as unknown[]);
    if (path === "/roleManagement/directory/roleDefinitions")
      return this.page(url, stat.roleDefinitions as unknown[]);
    if (path === "/roleManagement/directory/roleAssignments") {
      // Supports the "principalId eq '<id>'" filter used by execution-time eligibility checks.
      const m = /principalId eq '([^']+)'/.exec(url.searchParams.get("$filter") ?? "");
      const all = stat.roleAssignments as Array<{ principalId?: string }>;
      return this.page(url, m ? all.filter((a) => a.principalId === m[1]) : all);
    }
    if (path === "/roleManagement/directory/roleEligibilityScheduleInstances") {
      const m = /principalId eq '([^']+)'/.exec(url.searchParams.get("$filter") ?? "");
      const all = st.eligibleRoles ?? [];
      return this.page(url, m ? all.filter((a) => a.principalId === m[1]) : all);
    }
    const tmo = /^\/users\/([^/]+)\/transitiveMemberOf$/.exec(path);
    if (tmo) {
      // Direct group memberships only (the synthetic tenant has no nested groups).
      const groupsOf = Object.entries(st.groupMembers)
        .filter(([, members]) => members.includes(tmo[1]!))
        .map(([gid]) => st.groups.find((g) => g.id === gid))
        .filter(Boolean)
        .map((g) => ({
          "@odata.type": "#microsoft.graph.group",
          id: g!.id,
          isAssignableToRole: g!.isAssignableToRole === true,
        }));
      return this.page(url, groupsOf);
    }
    if (path === "/groups") {
      // Supports the role-assignable filter used by execution-time privilege checks.
      const f = url.searchParams.get("$filter") ?? "";
      return this.page(
        url,
        /isAssignableToRole eq true/.test(f)
          ? st.groups.filter((g) => g.isAssignableToRole === true)
          : st.groups,
      );
    }
    if (path === "/identityGovernance/privilegedAccess/group/eligibilityScheduleInstances") {
      const m = /principalId eq '([^']+)'/.exec(url.searchParams.get("$filter") ?? "");
      // The filter is required by the documented contract.
      if (!m) return json(400, { error: { code: "BadRequest", message: "filter required" } });
      const all = (st as { pimGroupEligibility?: Array<{ principalId: string }> }).pimGroupEligibility ?? [];
      return this.page(
        url,
        all.filter((a) => a.principalId === m[1]),
      );
    }
    const singleGroup = /^\/groups\/([^/]+)$/.exec(path);
    if (singleGroup) {
      const grp = st.groups.find((g) => g.id === singleGroup[1]);
      return grp ? json(200, grp) : notFound();
    }
    const gOwners = /^\/groups\/([^/]+)\/owners$/.exec(path);
    if (gOwners)
      return json(200, {
        value: (st.groupOwners[gOwners[1]!] ?? [])
          .map((id) => st.users.find((u) => u.id === id))
          .filter(Boolean)
          .map((u) => ({ id: u!.id, displayName: u!.displayName, userPrincipalName: u!.userPrincipalName })),
      });
    const gMembers = /^\/groups\/([^/]+)\/members(\/\$count)?$/.exec(path);
    if (gMembers) {
      const m = st.groupMembers[gMembers[1]!] ?? [];
      if (gMembers[2])
        return {
          status: 200,
          headers: new Headers({ "content-type": "text/plain" }),
          body: m.length,
          text: String(m.length),
        };
      return this.page(
        url,
        m.map((id) => ({ id, "@odata.type": "#microsoft.graph.user" })),
      );
    }
    const gOne = /^\/groups\/([^/]+)$/.exec(path);
    if (gOne) {
      const g = st.groups.find((x) => x.id === gOne[1]);
      return g
        ? json(200, g)
        : json(404, { error: { code: "Request_ResourceNotFound", message: "not found" } });
    }
    if (path === "/applications") return this.page(url, st.apps);
    const aOwners = /^\/applications\/([^/]+)\/owners$/.exec(path);
    if (aOwners)
      return json(200, {
        value: Array.from({ length: st.appOwners[aOwners[1]!] ?? 0 }, (_, i) => ({ id: `owner-${i}` })),
      });
    if (path === "/servicePrincipals") return this.page(url, st.servicePrincipals);
    if (path === "/security/alerts_v2") return this.page(url, stat.alerts as unknown[]);
    if (path === "/security/incidents") return this.page(url, stat.incidents as unknown[]);
    if (path === "/organization")
      return json(200, { value: [{ id: DEMO_TENANT_ID, displayName: "Contoso (synthetic demo)" }] });
    return json(404, { error: { code: "fixture_route_missing", message: path } });
  }

  private async mutate(method: string, path: string, body: unknown): Promise<GraphResponse> {
    const st = this.state;
    const b = (body ?? {}) as Record<string, unknown>;
    const lic = /^\/users\/([^/]+)\/assignLicense$/.exec(path);
    if (lic && method === "POST") {
      const u = st.users.find((x) => x.id === lic[1]);
      if (!u) return json(404, { error: { code: "Request_ResourceNotFound", message: "not found" } });
      const add = (b.addLicenses as { skuId: string; disabledPlans?: string[] }[]) ?? [];
      const remove = (b.removeLicenses as string[]) ?? [];
      for (const a of add) {
        const sku = st.skus.find((s) => s.skuId === a.skuId);
        const pre = (sku?.prepaidUnits ?? {}) as { enabled?: number };
        if (!sku || Number(sku.consumedUnits) >= Number(pre.enabled ?? 0))
          return json(400, {
            error: {
              code: "Request_BadRequest",
              message: "License assignment failed because no more licenses are available.",
            },
          });
        if (!u.usageLocation)
          return json(400, {
            error: {
              code: "Request_BadRequest",
              message: "License assignment cannot be done for user with invalid usage location.",
            },
          });
      }
      let assigned = (u.assignedLicenses as { skuId: string }[]).filter((l) => !remove.includes(l.skuId));
      let states = (u.licenseAssignmentStates as { skuId: string; assignedByGroup: string | null }[]).filter(
        (l) => !(remove.includes(l.skuId) && !l.assignedByGroup),
      );
      for (const a of add) {
        assigned = [...assigned, { skuId: a.skuId, disabledPlans: a.disabledPlans ?? [] } as never];
        states = [
          ...states,
          {
            skuId: a.skuId,
            disabledPlans: [],
            assignedByGroup: null,
            state: "Active",
            error: "None",
          } as never,
        ];
      }
      u.assignedLicenses = assigned;
      u.licenseAssignmentStates = states;
      for (const sku of st.skus)
        sku.consumedUnits = st.users.filter((x) =>
          (x.assignedLicenses as { skuId: string }[]).some((l) => l.skuId === sku.skuId),
        ).length;
      return json(200, u);
    }
    const userPatch = /^\/users\/([^/]+)$/.exec(path);
    if (userPatch && method === "PATCH") {
      const u = st.users.find((x) => x.id === userPatch[1]);
      if (!u) return json(404, { error: { code: "Request_ResourceNotFound", message: "not found" } });
      if (typeof b.accountEnabled === "boolean") u.accountEnabled = b.accountEnabled;
      return { status: 204, headers: new Headers(), body: undefined, text: "" };
    }
    if (/^\/users\/[^/]+\/revokeSignInSessions$/.test(path) && method === "POST")
      return json(200, { value: true });
    const ref = /^\/groups\/([^/]+)\/(members|owners)(?:\/([^/]+))?\/\$ref$/.exec(path);
    if (ref) {
      const [, gid, kind, target] = ref;
      const coll = kind === "members" ? st.groupMembers : st.groupOwners;
      coll[gid!] ??= [];
      if (method === "POST") {
        const id =
          String(b["@odata.id"] ?? "")
            .split("/")
            .pop() ?? "";
        if (coll[gid!]!.includes(id))
          return json(400, {
            error: {
              code: "Request_BadRequest",
              message: "One or more added object references already exist.",
            },
          });
        coll[gid!]!.push(id);
        return { status: 204, headers: new Headers(), body: undefined, text: "" };
      }
      if (method === "DELETE") {
        if (!coll[gid!]!.includes(target!))
          return json(404, { error: { code: "Request_ResourceNotFound", message: "not found" } });
        coll[gid!] = coll[gid!]!.filter((x) => x !== target);
        return { status: 204, headers: new Headers(), body: undefined, text: "" };
      }
    }
    const sync = /^\/deviceManagement\/managedDevices\/([^/]+)\/syncDevice$/.exec(path);
    if (sync && method === "POST") {
      st.syncRequests[sync[1]!] = new Date().toISOString();
      return { status: 204, headers: new Headers(), body: undefined, text: "" };
    }
    return json(404, { error: { code: "fixture_route_missing", message: `${method} ${path}` } });
  }
}

export const graphUrl = (path: string) => GRAPH_ROOT + path;
