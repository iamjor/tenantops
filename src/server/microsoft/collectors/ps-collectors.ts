import { db, schema } from "../../db/client";
import { currentItems, itemsByIds } from "../../inventory/store";
import type { Collector, CollectorContext } from "./types";
import { scriptFailureDetail, type ScriptName, type ScriptOutcome } from "../../powershell/runner";
import type { InventoryRecord } from "../../inventory/store";

export class ScriptFailure extends Error {
  constructor(
    readonly outcome: ScriptOutcome["outcome"],
    readonly detail: Record<string, unknown>,
  ) {
    super(`script_${outcome}`);
  }
}

async function runPs(
  ctx: CollectorContext,
  script: ScriptName,
  input: Record<string, unknown>,
  connection: Record<string, unknown> | null | undefined = ctx.psConnection,
): Promise<ScriptOutcome> {
  if (!ctx.ps || !connection)
    throw new ScriptFailure("validation", { code: "powershell_not_configured", category: "configuration" });
  const out = await ctx.ps.run(
    script,
    { connection, ...input },
    { signal: ctx.signal, correlationId: ctx.correlationId },
  );
  if (out.outcome !== "ok" && out.outcome !== "partial")
    throw new ScriptFailure(out.outcome, scriptFailureDetail(out));
  return out;
}

const dataOf = (o: ScriptOutcome) => (o.result?.data ?? {}) as Record<string, unknown>;

/** Tenant-wide site storage via Get-PnPTenantSite (admin site). Quota is in MB as reported by SharePoint. */
export const sharepointStorage: Collector = async (ctx) => {
  // Optional privileged provider: only its own configured credential, never the read connector.
  if (!ctx.psAdminStorage) {
    ctx.coverage.provider = "tenant_admin_storage";
    return { status: "partial", outcome: "skipped", reason: "optional_provider_not_configured" };
  }
  const out = await runPs(
    ctx,
    "sp-site-inventory",
    { maxSites: 20000, includeOneDrive: false },
    ctx.psAdminStorage,
  );
  const sites = (dataOf(out).sites as Record<string, unknown>[]) ?? [];
  // Missing metrics stay null: a site without a reported value is unknown, not empty.
  const mb = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  const records: InventoryRecord[] = sites.map((s) => {
    const used = mb(s.storageUsedMB);
    const quota = mb(s.storageQuotaMB);
    return {
      externalId: String(s.url),
      data: {
        ...s,
        storageUsedMB: used,
        storageQuotaMB: quota,
        usedPercent:
          used !== null && quota !== null && quota > 0 ? Math.round((used / quota) * 1000) / 10 : null,
      },
    };
  });
  await ctx.emit(records);
  ctx.coverage.truncated = Boolean(dataOf(out).truncated);
  return { status: out.outcome === "ok" && !dataOf(out).truncated ? "complete" : "partial" };
};

function requireScope(ctx: CollectorContext): string[] {
  if (!ctx.siteUrls?.length)
    throw new ScriptFailure("validation", {
      code: "explicit_site_scope_required",
      category: "configuration",
    });
  return ctx.siteUrls;
}

export const sharepointLibraries: Collector = async (ctx) => {
  const urls = requireScope(ctx);
  const out = await runPs(ctx, "sp-library-inventory", { siteUrls: urls });
  const sites = (dataOf(out).sites as Record<string, unknown>[]) ?? [];
  const okSites: string[] = [];
  const records: InventoryRecord[] = [];
  for (const site of sites) {
    if (site.status !== "ok") continue;
    okSites.push(`${site.siteUrl}|`);
    for (const lib of (site.libraries as Record<string, unknown>[]) ?? []) {
      records.push({
        externalId: `${site.siteUrl}|${lib.id}`,
        data: { ...lib, siteUrl: site.siteUrl, siteVersionPolicy: site.versionPolicy ?? null },
      });
    }
  }
  await ctx.emit(records);
  ctx.coverage.failedSites = sites.filter((s) => s.status !== "ok").map((s) => s.siteUrl);
  return { status: okSites.length === urls.length ? "complete" : "partial", scopePrefixes: okSites };
};

export const sharepointRecycleBin: Collector = async (ctx) => {
  const urls = requireScope(ctx);
  const out = await runPs(ctx, "sp-recycle-inventory", { siteUrls: urls, rowLimit: 5000 });
  const sites = (dataOf(out).sites as Record<string, unknown>[]) ?? [];
  const okSites: string[] = [];
  const records: InventoryRecord[] = [];
  let truncated = false;
  for (const site of sites) {
    if (site.status !== "ok") continue;
    okSites.push(`${site.siteUrl}|`);
    for (const stage of ["first", "second"] as const) {
      const st = site[stage] as { items?: Record<string, unknown>[]; truncated?: boolean } | undefined;
      if (st?.truncated) truncated = true;
      for (const it of st?.items ?? [])
        records.push({
          externalId: `${site.siteUrl}|${it.id}`,
          data: { ...it, siteUrl: site.siteUrl, stage },
        });
    }
  }
  await ctx.emit(records);
  ctx.coverage.truncated = truncated;
  ctx.coverage.failedSites = sites.filter((s) => s.status !== "ok").map((s) => s.siteUrl);
  // A truncated stage is not a complete listing for that site.
  return {
    status: okSites.length === urls.length && !truncated ? "complete" : "partial",
    scopePrefixes: truncated ? [] : okSites,
  };
};

const NO_GROUP = "00000000-0000-0000-0000-000000000000";
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAIL = /^[^@\s<>"]+@[^@\s<>"]+\.[^@\s<>"]+$/;

export type SiteGroupIdentity = {
  status: "connected" | "not_connected" | "unknown";
  groupId: string | null;
  mail: string | null;
  name: string | null;
  /** The group id was found in collected groups inventory (provenance for the identity). */
  inInventory: boolean;
  identityComplete: boolean;
  source: { siteInventory: boolean; groupsInventory: boolean };
};

/**
 * Group connection of each site from collected inventory: the site's GroupId (site inventory) and
 * the group's mail and name (groups inventory). The identity is complete only with a valid GUID, a
 * valid mail and the group present in groups inventory. Missing or malformed data is "unknown"
 * or incomplete, which keeps retention evidence unknown when a policy targets group locations.
 */
export async function siteGroupIdentities(connectionId: string, urls: string[]) {
  const sites = new Map(
    (await itemsByIds(connectionId, "sharepoint.storage", urls))
      .filter((r) => !r.missingSince)
      .map((r) => [r.externalId, r.data]),
  );
  const groupIds = [...sites.values()]
    .map((d) => String(d.groupId ?? "").toLowerCase())
    .filter((g) => GUID.test(g) && g !== NO_GROUP);
  const groups = new Map(
    groupIds.length
      ? (await currentItems(connectionId, "groups.groups"))
          .filter((g) => groupIds.includes(g.externalId.toLowerCase()))
          .map((g) => [g.externalId.toLowerCase(), g.data])
      : [],
  );
  const out: Record<string, SiteGroupIdentity> = {};
  for (const url of urls) {
    const site = sites.get(url);
    const none = { groupId: null, mail: null, name: null, inInventory: false, identityComplete: false };
    if (!site || typeof site.groupId !== "string") {
      out[url] = {
        status: "unknown",
        ...none,
        source: { siteInventory: Boolean(site), groupsInventory: false },
      };
      continue;
    }
    const gid = site.groupId.toLowerCase();
    if (!gid || gid === NO_GROUP) {
      out[url] = {
        status: "not_connected",
        ...none,
        source: { siteInventory: true, groupsInventory: false },
      };
      continue;
    }
    if (!GUID.test(gid)) {
      out[url] = { status: "unknown", ...none, source: { siteInventory: true, groupsInventory: false } };
      continue;
    }
    const g = groups.get(gid);
    const mail = typeof g?.mail === "string" && MAIL.test(g.mail.trim()) ? g.mail.trim().toLowerCase() : null;
    const name = typeof g?.displayName === "string" && g.displayName.trim() ? g.displayName.trim() : null;
    out[url] = {
      status: "connected",
      groupId: gid,
      mail,
      name,
      inInventory: Boolean(g),
      identityComplete: Boolean(g) && Boolean(mail),
      source: { siteInventory: true, groupsInventory: Boolean(g) },
    };
  }
  return out;
}

/** Known groups (GUID and mail only) so policy entries can be resolved to exactly one group. */
export async function knownGroupDirectory(connectionId: string) {
  return (await currentItems(connectionId, "groups.groups"))
    .map((g) => ({
      id: g.externalId.toLowerCase(),
      mail:
        typeof g.data.mail === "string" && MAIL.test(g.data.mail.trim())
          ? g.data.mail.trim().toLowerCase()
          : null,
    }))
    .filter((g) => GUID.test(g.id))
    .slice(0, 50_000);
}

async function writeEvidence(
  ctx: CollectorContext,
  siteUrl: string,
  state: string,
  evidence: Record<string, unknown>,
  at: Date,
) {
  await db()
    .insert(schema.retentionEvidence)
    .values({
      workspaceId: ctx.connection.workspaceId,
      connectionId: ctx.connection.id,
      siteUrl,
      state,
      evidence,
      collectedAt: at,
    })
    .onConflictDoUpdate({
      target: [schema.retentionEvidence.connectionId, schema.retentionEvidence.siteUrl],
      set: { state, evidence, collectedAt: at },
    });
}

/**
 * Purview retention and eDiscovery hold applicability. Also written to retention_evidence for
 * cleanup gates. A failed or incomplete collection overwrites earlier evidence with "unknown" so a
 * previous "none_found" can never outlive a collection that could not confirm it.
 */
export const retentionEvidence: Collector = async (ctx) => {
  const urls = requireScope(ctx);
  const now = new Date();
  let out: ScriptOutcome;
  try {
    out = await runPs(ctx, "sp-retention-evidence", {
      siteUrls: urls,
      sharepointHost: ctx.connection.sharepointHost,
      siteGroups: await siteGroupIdentities(ctx.connection.id, urls),
      knownGroups: await knownGroupDirectory(ctx.connection.id),
    });
  } catch (e) {
    const reason = e instanceof ScriptFailure ? `collection_${e.outcome}` : "collection_failed";
    for (const url of urls)
      await writeEvidence(
        ctx,
        url,
        "unknown",
        { state: "unknown", reason, coverage: { complete: false } },
        now,
      );
    throw e;
  }
  const sites = (dataOf(out).sites as Array<{ siteUrl: string; evaluation: Record<string, unknown> }>) ?? [];
  const seen = new Set<string>();
  for (const s of sites) {
    if (!urls.includes(s.siteUrl)) continue;
    seen.add(s.siteUrl);
    const raw = String(s.evaluation.state ?? "unknown");
    const state = ["none_found", "retention_or_hold_present", "unknown"].includes(raw) ? raw : "unknown";
    await writeEvidence(ctx, s.siteUrl, state, s.evaluation, now);
  }
  for (const url of urls.filter((u) => !seen.has(u)))
    await writeEvidence(
      ctx,
      url,
      "unknown",
      { state: "unknown", reason: "site_missing_from_result", coverage: { complete: false } },
      now,
    );
  await ctx.emit(
    sites.map((s) => ({ externalId: s.siteUrl, data: { siteUrl: s.siteUrl, ...s.evaluation } })),
  );
  return {
    status: seen.size === urls.length && out.outcome === "ok" ? "complete" : "partial",
    scopePrefixes: urls,
  };
};

function bytes(q: unknown): number | null {
  const v = (q as { bytes?: unknown } | null)?.bytes;
  return typeof v === "number" ? v : null;
}

/** Shared mailbox usage against each mailbox's own effective quota (Unlimited and missing kept distinct). */
export const sharedMailboxes: Collector = async (ctx) => {
  if (!ctx.connection.exchangeOrganization)
    throw new ScriptFailure("validation", {
      code: "exchange_organization_not_configured",
      category: "configuration",
    });
  const out = await runPs(ctx, "exo-shared-mailboxes", { maxMailboxes: 5000 });
  const boxes = (dataOf(out).mailboxes as Record<string, unknown>[]) ?? [];
  const records: InventoryRecord[] = boxes.map((b) => {
    const used = bytes(b.totalItemSize);
    const sendQuota = bytes(b.sendQuota) ?? bytes(b.sendReceiveQuota);
    const unlimited = Boolean(
      (b.sendQuota as { unlimited?: boolean } | null)?.unlimited &&
      (b.sendReceiveQuota as { unlimited?: boolean } | null)?.unlimited,
    );
    return {
      externalId: String(b.exchangeGuid),
      data: {
        ...b,
        usedBytes: used,
        quotaBytes: sendQuota,
        quotaUnlimited: unlimited,
        usedPercent: used != null && sendQuota ? Math.round((used / sendQuota) * 1000) / 10 : null,
        itemCount: typeof b.itemCount === "number" ? b.itemCount : null,
      },
    };
  });
  await ctx.emit(records);
  return { status: out.outcome === "ok" && !dataOf(out).truncated ? "complete" : "partial" };
};
