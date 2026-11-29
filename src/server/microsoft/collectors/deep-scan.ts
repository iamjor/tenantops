import { GraphDeferredError, GraphError, type GraphClient } from "../graph";
import type { Collector, CollectorContext } from "./types";
import type { InventoryRecord } from "../../inventory/store";
import { policyFailureCategory } from "./graph-collectors";
import { assertReadUrl, readUrl, SITE_ID, type ReadPath } from "./read-paths";

/**
 * Operator-selected deep scans of explicit Graph sites. They never run in an ordinary refresh or a
 * schedule (catalog scope "selected-sites", queued only through the deep-scan route). Every
 * request goes through the read-path allowlist; nothing downloads content or changes anything.
 * One logical scan can need several bounded executions of the same job (continuation), with one
 * snapshot and a checkpoint that never marks an unsuccessful target as done.
 */
export const DEEP_SCAN_LIMITS = {
  /** Sites per scan, chosen by the operator from the Graph site inventory. */
  maxSites: 5,
  /** Document libraries read per site (the rest is reported as truncated). */
  maxDrivesPerSite: 10,
  /** Default file budget per scan (see VERSION_SCAN_BUDGET for the operator-chosen range). */
  maxFiles: 1000,
  /** Version pages read per file (the rest is reported as truncated). */
  maxVersionPagesPerFile: 5,
  /** Version entries stored per file (counts and sums use every entry read). */
  maxVersionsStored: 100,
  concurrency: 3,
  /** Wall-clock budget per execution; remaining work continues in a later execution. */
  runBudgetMs: 4 * 60_000,
  /** Executions in which a target may fail transiently before it is recorded as unsuccessful. */
  transientAttemptsPerTarget: 3,
  /** Stop early when this many targets fail with 401/403 before anything succeeded. */
  authStopAfter: 3,
  transientRetryMs: 60_000,
  /** Experimental recycle bin read: pages and items per site. */
  recycleMaxPagesPerSite: 20,
  recycleMaxItemsPerSite: 5000,
} as const;

const L = DEEP_SCAN_LIMITS;
const TRANSIENT = new Set(["throttled", "service_unavailable", "service_error", "network"]);
const s = (v: unknown) => (typeof v === "string" ? v : null);
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);

function graphOf(ctx: CollectorContext): GraphClient {
  if (!ctx.graph) throw new Error("Graph client unavailable");
  return ctx.graph;
}

type Page = { value?: Record<string, unknown>[]; "@odata.nextLink"?: string };

/** One allowed GET; the next link is validated against the same resource before it is kept. */
async function readPage(g: GraphClient, url: string, expected: ReadPath, deadline: number) {
  assertReadUrl(url, expected);
  const body = await g.get<Page>(url, undefined, { deadlineAt: deadline });
  const next = typeof body?.["@odata.nextLink"] === "string" ? body["@odata.nextLink"] : null;
  if (next) assertReadUrl(next, expected);
  // A 200 without a collection is not an empty result: it is reported as malformed.
  if (!body || typeof body !== "object" || !Array.isArray(body.value))
    throw new GraphError(200, "malformed_response", "Response without a value collection");
  return { items: body.value, next };
}

type SiteMeta = { id: string; url: string | null; name: string | null };

/**
 * The selected sites, re-validated at execution time against this connection's current Graph site
 * inventory. Ids that are malformed or not in the inventory are dropped and counted.
 */
async function scopedSites(
  ctx: CollectorContext,
  maxSites: number = L.maxSites,
): Promise<{ sites: SiteMeta[]; rejected: number }> {
  const { currentItems } = await import("../../inventory/store");
  const wanted = [...new Set(ctx.siteIds ?? [])].filter((id) => SITE_ID.test(id)).slice(0, maxSites);
  const inv = new Map(
    (await currentItems(ctx.connection.id, "sharepoint.sites"))
      .filter((r) => typeof r.data.id === "string")
      .map((r) => [r.data.id as string, r]),
  );
  const sites = wanted
    .filter((id) => inv.has(id))
    .map((id) => ({ id, url: s(inv.get(id)!.data.webUrl), name: s(inv.get(id)!.data.displayName) }));
  return { sites, rejected: (ctx.siteIds?.length ?? 0) - sites.length };
}

/** Shared bookkeeping for one target that failed with a Graph error. */
function recordFailure(
  e: GraphError,
  key: string,
  st: {
    unsuccessful: Record<string, string>;
    transient: Record<string, number>;
    lastError: Record<string, string>;
  },
): string {
  const cat = policyFailureCategory(e);
  st.lastError[key] = cat;
  if (TRANSIENT.has(cat)) {
    st.transient[key] = (st.transient[key] ?? 0) + 1;
    if (st.transient[key]! >= L.transientAttemptsPerTarget) st.unsuccessful[key] = cat;
  } else st.unsuccessful[key] = cat;
  return cat;
}

const countBy = (m: Record<string, string>, keys?: string[]) => {
  const out: Record<string, number> = {};
  for (const [k, c] of Object.entries(m)) if (!keys || keys.includes(k)) out[c] = (out[c] ?? 0) + 1;
  return out;
};

// ------------------------------------------------------------------------------------------
// File versions (v1.0)
// ------------------------------------------------------------------------------------------

/** Path of the parent folder inside the library, without the "/drives/{id}/root:" prefix. */
function folderPath(parent: unknown): string | null {
  const p = s((parent as Record<string, unknown> | undefined)?.path);
  if (!p) return null;
  const i = p.indexOf("root:");
  return i >= 0 ? p.slice(i + 5) || "/" : null;
}

export type VersionEntry = { id: string | null; lastModifiedDateTime: string | null; size: number | null };

/**
 * Version figures from the entries Microsoft returned. The current version is identified only by
 * the file's publication.versionId ("the version visible to the current caller"); ordering and
 * labels are never used. The historical total excludes that version and is null when the current
 * version is unknown, the list is truncated or a size is missing, so current bytes are never
 * counted twice and an incomplete sum is never presented as historical bytes.
 */
export function versionFigures(entries: VersionEntry[], currentVersionId: string | null, truncated: boolean) {
  const sizes = entries.map((e) => e.size);
  const allSizes = sizes.every((x) => x !== null);
  const returnedBytes = sizes.reduce<number>((a, b) => a + (b ?? 0), 0);
  const currentInList = currentVersionId ? entries.some((e) => e.id === currentVersionId) : null;
  const historicalBytes =
    currentVersionId && !truncated && allSizes
      ? entries.filter((e) => e.id !== currentVersionId).reduce((a, e) => a + (e.size ?? 0), 0)
      : null;
  return {
    versionCount: entries.length,
    versionBytesReturned: entries.length ? returnedBytes : 0,
    versionSizesComplete: allSizes,
    currentInList,
    historicalBytes,
  };
}

/**
 * Operator-chosen budget of a file version scan, validated when the scan is queued. The total file
 * budget is shown before start; reaching it ends the scan partial with "target_limit".
 */
export const VERSION_SCAN_BUDGET = {
  defaultFiles: 1000,
  minFiles: 100,
  maxFiles: 50_000,
  defaultVersionPages: 5,
  maxVersionPages: 50,
  /** Batch of pending files read from the snapshot per round of version requests. */
  batch: 60,
} as const;

/** Executions a version scan job may use for a file budget (4-minute runs, continuation). */
export function versionScanMaxAttempts(maxFiles: number): number {
  return Math.min(60, 3 + Math.ceil(maxFiles / 1000) * 2);
}

type DriveState = {
  siteId: string;
  name: string | null;
  /** The delta page being read (null before the first page) and how many of its items are handled. */
  url: string | null;
  offset: number;
  done: boolean;
};
type VersionCp = {
  v: 2;
  sites: SiteMeta[];
  rejectedSites: number;
  budget: { maxFiles: number; versionPages: number };
  driveFilter: string[] | null;
  listed: string[];
  drives: Record<string, DriveState>;
  driveOrder: string[];
  drivesTruncatedSites: string[];
  filesDiscovered: number;
  filesCapped: boolean;
  /** Site and library failures (file status lives on each file record). */
  unsuccessful: Record<string, string>;
  transient: Record<string, number>;
  lastError: Record<string, string>;
};

function budgetOf(ctx: CollectorContext) {
  const b = (ctx.scanBudget ?? {}) as { maxFiles?: unknown; versionPages?: unknown };
  const B = VERSION_SCAN_BUDGET;
  const files = typeof b.maxFiles === "number" && Number.isInteger(b.maxFiles) ? b.maxFiles : B.defaultFiles;
  const pages =
    typeof b.versionPages === "number" && Number.isInteger(b.versionPages)
      ? b.versionPages
      : B.defaultVersionPages;
  return {
    maxFiles: Math.min(B.maxFiles, Math.max(B.minFiles, files)),
    versionPages: Math.min(B.maxVersionPages, Math.max(1, pages)),
  };
}

export const fileVersions: Collector = async (ctx) => {
  const { itemsByIds, snapshotItemsAfter, snapshotFieldCounts } = await import("../../inventory/store");
  const g = graphOf(ctx);
  if (!ctx.snapshotId) throw new Error("snapshot id required");
  const snapshotId = ctx.snapshotId;
  const SOURCE = "sharepoint.file_versions";
  const prior = ctx.checkpoint?.v === 2 ? (ctx.checkpoint as unknown as VersionCp) : null;
  let cp: VersionCp;
  if (prior) cp = prior;
  else {
    const scope = await scopedSites(ctx);
    if (!scope.sites.length) {
      ctx.coverage.scope = "selected_sites";
      ctx.coverage.rejectedSites = scope.rejected;
      return { status: "partial", outcome: "skipped", reason: "scope_invalid" };
    }
    const filter = (ctx.driveIds ?? []).filter((d) => /^[A-Za-z0-9!_-]{1,200}$/.test(d)).slice(0, 20);
    cp = {
      v: 2,
      sites: scope.sites,
      rejectedSites: scope.rejected,
      budget: budgetOf(ctx),
      driveFilter: filter.length ? filter : null,
      listed: [],
      drives: {},
      driveOrder: [],
      drivesTruncatedSites: [],
      filesDiscovered: 0,
      filesCapped: false,
      unsuccessful: {},
      transient: {},
      lastError: {},
    };
    await ctx.saveCheckpoint(cp as unknown as Record<string, unknown>);
  }
  const save = () => ctx.saveCheckpoint(cp as unknown as Record<string, unknown>);
  const siteMeta = new Map(cp.sites.map((x) => [x.id, x]));
  const deadline = g.now() + L.runBudgetMs;
  const run: { stop: { reason: string; afterMs: number } | null } = { stop: null };
  let authFailures = 0;
  let okThisRun = 0;
  let lastAuthError: GraphError | null = null;
  const onError = (e: unknown, key: string | null) => {
    if (e instanceof GraphDeferredError) {
      const earlier = (run.stop as { afterMs: number } | null)?.afterMs ?? 0;
      run.stop = { reason: "retry_after", afterMs: Math.max(earlier, e.waitMs) };
      return null;
    }
    if (!(e instanceof GraphError)) throw e;
    const cat = key ? recordFailure(e, key, cp) : policyFailureCategory(e);
    if (cat === "unauthorized" || cat === "forbidden") {
      authFailures++;
      lastAuthError = e;
      if (authFailures >= L.authStopAfter && cp.listed.length === 0 && okThisRun === 0)
        run.stop = { reason: "authorization_failed", afterMs: 0 };
    }
    return cat;
  };
  const budgetLeft = () => {
    if (run.stop) return false;
    if (g.now() >= deadline) {
      run.stop = { reason: "run_budget", afterMs: 0 };
      return false;
    }
    return true;
  };

  // Phase 1: document libraries of each selected site (optionally narrowed to chosen libraries).
  for (const site of cp.sites) {
    if (!budgetLeft()) break;
    ctx.signal.throwIfAborted();
    const key = `site:${site.id}`;
    if (cp.listed.includes(site.id) || key in cp.unsuccessful) continue;
    try {
      const expected: ReadPath = { kind: "drives", siteId: site.id };
      let url: string | null = readUrl(expected, "$select=id,name,driveType");
      const libs: Record<string, unknown>[] = [];
      for (let pageNo = 0; url && pageNo < 5; pageNo++) {
        const page = await readPage(g, url, expected, deadline);
        libs.push(...page.items.filter((d) => d.driveType === "documentLibrary" && typeof d.id === "string"));
        url = page.next;
      }
      const chosen = libs
        .filter((d) => !cp.driveFilter || cp.driveFilter.includes(String(d.id)))
        .sort((a, b) => String(a.id).localeCompare(String(b.id)));
      if (chosen.length > L.maxDrivesPerSite || url) cp.drivesTruncatedSites.push(site.id);
      for (const d of chosen.slice(0, L.maxDrivesPerSite)) {
        const id = String(d.id);
        if (cp.drives[id]) continue;
        cp.drives[id] = { siteId: site.id, name: s(d.name), url: null, offset: 0, done: false };
        cp.driveOrder.push(id);
      }
      cp.listed.push(site.id);
      delete cp.lastError[key];
    } catch (e) {
      onError(e, key);
    }
    await save();
  }

  // Phase 2: files through drive delta. The checkpoint holds the page being read and how many of
  // its items are handled, so an interruption or the budget mid-page resumes at the exact item;
  // records already in this snapshot are never emitted again (delta can repeat items).
  for (const driveId of cp.driveOrder) {
    const d = cp.drives[driveId]!;
    const key = `drive:${driveId}`;
    while (!d.done && !(key in cp.unsuccessful) && !cp.filesCapped && budgetLeft()) {
      ctx.signal.throwIfAborted();
      const expected: ReadPath = { kind: "delta", driveId };
      try {
        const url =
          d.url ??
          readUrl(
            expected,
            "$select=id,name,size,file,folder,deleted,parentReference,lastModifiedDateTime,publication",
          );
        const page = await readPage(g, url, expected, deadline);
        const site = siteMeta.get(d.siteId);
        const candidates = page.items
          .slice(d.offset)
          .filter((it) => it.file && !it.deleted && typeof it.id === "string");
        const existing = new Set(
          (
            await itemsByIds(
              ctx.connection.id,
              SOURCE,
              candidates.map((it) => `${d.siteId}|${driveId}|${it.id}`),
            )
          )
            .filter((r) => r.lastSnapshotId === snapshotId)
            .map((r) => r.externalId),
        );
        const fresh: InventoryRecord[] = [];
        let handled = d.offset;
        for (let i = d.offset; i < page.items.length; i++) {
          const it = page.items[i]!;
          const isFile = it.file && !it.deleted && typeof it.id === "string";
          const ext = isFile ? `${d.siteId}|${driveId}|${it.id}` : "";
          if (isFile && !existing.has(ext)) {
            if (cp.filesDiscovered >= cp.budget.maxFiles) {
              cp.filesCapped = true;
              break;
            }
            existing.add(ext);
            cp.filesDiscovered++;
            const pub = (it.publication ?? {}) as Record<string, unknown>;
            fresh.push({
              externalId: ext,
              data: {
                siteId: d.siteId,
                siteUrl: site?.url ?? null,
                siteName: site?.name ?? null,
                driveId,
                driveName: d.name,
                itemId: it.id,
                name: s(it.name),
                path: folderPath(it.parentReference),
                size: num(it.size),
                lastModifiedDateTime: s(it.lastModifiedDateTime),
                currentVersionId: s(pub.versionId),
                versionsStatus: "pending",
                versionsTransient: 0,
                versions: [],
                versionCount: null,
                versionBytesReturned: null,
                historicalBytes: null,
              },
            });
          }
          handled = i + 1;
        }
        await ctx.emit(fresh);
        if (cp.filesCapped) {
          d.url = url;
          d.offset = handled;
        } else {
          d.url = page.next;
          d.offset = 0;
          if (!page.next) d.done = true; // a delta link (or no link) ends the initial enumeration
        }
        delete cp.lastError[key];
      } catch (e) {
        onError(e, key);
        if (!(key in cp.unsuccessful)) break; // transient: retried in a later execution
      }
      await save();
    }
  }

  // Phase 3: versions of pending files of this snapshot, in id order (state on each record).
  const readVersions = async (rec: { externalId: string; data: Record<string, unknown> }) => {
    const [, driveId, itemId] = rec.externalId.split("|") as [string, string, string];
    const expected: ReadPath = { kind: "versions", driveId, itemId };
    let url: string | null = readUrl(expected, "$select=id,lastModifiedDateTime,size");
    const entries: VersionEntry[] = [];
    for (let pageNo = 0; url && pageNo < cp.budget.versionPages; pageNo++) {
      const page = await readPage(g, url, expected, deadline);
      for (const v of page.items)
        entries.push({ id: s(v.id), lastModifiedDateTime: s(v.lastModifiedDateTime), size: num(v.size) });
      url = page.next;
    }
    const truncated = Boolean(url);
    const current = s(rec.data.currentVersionId);
    const fig = versionFigures(entries, current, truncated);
    await ctx.emit([
      {
        externalId: rec.externalId,
        data: {
          ...rec.data,
          versionsStatus: "ok",
          versionsTruncated: truncated,
          versions: entries
            .slice(0, L.maxVersionsStored)
            .map((e) => ({ ...e, isCurrent: current ? e.id === current : null })),
          ...fig,
        },
      },
    ]);
  };
  let cursor: string | null = null;
  while (budgetLeft()) {
    ctx.signal.throwIfAborted();
    const batch: Array<{ externalId: string; data: Record<string, unknown> }> = await snapshotItemsAfter(
      snapshotId,
      ctx.connection.id,
      SOURCE,
      cursor,
      VERSION_SCAN_BUDGET.batch,
      {
        path: "versionsStatus",
        equals: "pending",
      },
    );
    if (!batch.length) break;
    const queue = [...batch];
    const results = await Promise.allSettled(
      Array.from({ length: L.concurrency }, async () => {
        for (let rec = queue.shift(); rec && budgetLeft(); rec = queue.shift()) {
          try {
            await readVersions(rec);
            okThisRun++;
          } catch (e) {
            const cat = onError(e, null);
            if (!cat) return; // deferred: stays pending
            const tries = Number(rec.data.versionsTransient ?? 0) + 1;
            const permanent = !TRANSIENT.has(cat) || tries >= L.transientAttemptsPerTarget;
            await ctx.emit([
              {
                externalId: rec.externalId,
                data: {
                  ...rec.data,
                  versionsTransient: tries,
                  versionsStatus: permanent ? "failed" : "pending",
                  failureCategory: cat,
                },
              },
            ]);
          }
        }
      }),
    );
    const crashed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (crashed) throw crashed.reason;
    // Transient failures stay pending for a later execution; this run moves past them.
    cursor = batch[batch.length - 1]!.externalId;
  }
  await save();

  const status = await snapshotFieldCounts(snapshotId, ctx.connection.id, SOURCE, "versionsStatus");
  const truncatedVersions =
    (await snapshotFieldCounts(snapshotId, ctx.connection.id, SOURCE, "versionsTruncated")).true ?? 0;
  const failedFiles = await snapshotFieldCounts(snapshotId, ctx.connection.id, SOURCE, "failureCategory");
  const okFiles = status.ok ?? 0;
  const pendingFiles = status.pending ?? 0;
  const failedCount = status.failed ?? 0;
  const siteKeys = cp.sites.map((x) => `site:${x.id}`);
  const driveKeys = cp.driveOrder.map((x) => `drive:${x}`);
  const pendingSites = cp.sites.filter(
    (x) => !cp.listed.includes(x.id) && !(`site:${x.id}` in cp.unsuccessful),
  ).length;
  const pendingDrives = cp.driveOrder.filter(
    (x) => !cp.drives[x]!.done && !(`drive:${x}` in cp.unsuccessful) && !cp.filesCapped,
  ).length;
  const pendingAll = pendingSites + pendingDrives + pendingFiles;
  const unsuccessfulCount = Object.keys(cp.unsuccessful).length + failedCount;
  const failureCategories = countBy(cp.unsuccessful);
  if (failedCount)
    for (const [cat, n] of Object.entries(failedFiles))
      if (cat) failureCategories[cat] = (failureCategories[cat] ?? 0) + n;
  Object.assign(ctx.coverage, {
    scope: "selected_sites",
    sites: cp.sites.length,
    sitesListed: cp.listed.length,
    sitesUnsuccessful: siteKeys.filter((k) => k in cp.unsuccessful).length,
    rejectedSites: cp.rejectedSites,
    drives: cp.driveOrder.length,
    drivesComplete: cp.driveOrder.filter((x) => cp.drives[x]!.done).length,
    drivesUnsuccessful: driveKeys.filter((k) => k in cp.unsuccessful).length,
    drivesTruncatedSites: cp.drivesTruncatedSites.length,
    budgetFiles: cp.budget.maxFiles,
    budgetVersionPages: cp.budget.versionPages,
    filesDiscovered: cp.filesDiscovered,
    filesCapped: cp.filesCapped,
    ...(cp.filesCapped ? { truncatedAt: cp.budget.maxFiles } : {}),
    targets: cp.filesDiscovered,
    succeeded: okFiles,
    pending: pendingAll,
    unsuccessful: unsuccessfulCount,
    failureCategories,
    versionsTruncated: truncatedVersions,
  });

  const halt = run.stop;
  if (halt?.reason === "authorization_failed" && lastAuthError && okFiles === 0) throw lastAuthError;
  if (pendingAll) {
    const reason = halt?.reason ?? "transient_failures";
    return {
      status: "partial",
      reason,
      continuation: {
        reason,
        afterMs: reason === "transient_failures" ? L.transientRetryMs : Math.max(halt?.afterMs ?? 0, 1000),
      },
    };
  }
  if (unsuccessfulCount) return { status: "partial", reason: "unsuccessful_targets" };
  if (cp.filesCapped) return { status: "partial", reason: "target_limit" };
  if (cp.drivesTruncatedSites.length || truncatedVersions || cp.rejectedSites)
    return { status: "partial", reason: "capped" };
  // Complete for the selected sites only: records of other sites are never marked missing.
  return { status: "complete", scopePrefixes: cp.sites.map((x) => `${x.id}|`) };
};

// ------------------------------------------------------------------------------------------
// Experimental: site recycle bin (beta)
// ------------------------------------------------------------------------------------------

type RecycleCp = {
  v: 1;
  sites: SiteMeta[];
  rejectedSites: number;
  listed: string[];
  next: Record<string, string | null>;
  items: Record<string, number>;
  truncated: string[];
  unsuccessful: Record<string, string>;
  transient: Record<string, number>;
  lastError: Record<string, string>;
};

/** How a site's recycle bin read ended, for presentation separate from "zero items". */
export function recycleSiteState(cat: string): "inaccessible" | "unsupported" | "failed" {
  if (cat === "unauthorized" || cat === "forbidden") return "inaccessible";
  if (cat === "not_found" || cat === "rejected" || cat === "request_invalid" || cat === "malformed_response")
    return "unsupported";
  return "failed";
}

/**
 * GET /beta/sites/{id}/recycleBin/items. Beta APIs can change and are not supported for
 * production use; the read is opt-in per scan and never part of a refresh. The documented
 * recycleBinItem has no recycle bin stage, so stage coverage is always "not reported": an empty
 * result does not show that the first and second stage are empty. Not the SharePoint Embedded
 * container API. No fallback to PnP and no broader permission after 401/403.
 */
export const recycleBinBeta: Collector = async (ctx) => {
  if (!ctx.experimentalAck) {
    ctx.coverage.scope = "selected_sites";
    return { status: "partial", outcome: "skipped", reason: "experimental_not_enabled" };
  }
  const g = graphOf(ctx);
  const prior = ctx.checkpoint?.v === 1 ? (ctx.checkpoint as unknown as RecycleCp) : null;
  let cp: RecycleCp;
  if (prior) cp = prior;
  else {
    const scope = await scopedSites(ctx);
    if (!scope.sites.length) {
      ctx.coverage.scope = "selected_sites";
      ctx.coverage.rejectedSites = scope.rejected;
      return { status: "partial", outcome: "skipped", reason: "scope_invalid" };
    }
    cp = {
      v: 1,
      sites: scope.sites,
      rejectedSites: scope.rejected,
      listed: [],
      next: {},
      items: {},
      truncated: [],
      unsuccessful: {},
      transient: {},
      lastError: {},
    };
    await ctx.saveCheckpoint(cp as unknown as Record<string, unknown>);
  }
  const save = () => ctx.saveCheckpoint(cp as unknown as Record<string, unknown>);
  const deadline = g.now() + L.runBudgetMs;
  let stop: { reason: string; afterMs: number } | null = null;
  let lastAuthError: GraphError | null = null;
  for (const site of cp.sites) {
    if (stop) break;
    if (cp.listed.includes(site.id) || site.id in cp.unsuccessful) continue;
    const expected: ReadPath = { kind: "recycle", siteId: site.id };
    let pages = 0;
    while (!stop) {
      ctx.signal.throwIfAborted();
      if (g.now() >= deadline) {
        stop = { reason: "run_budget", afterMs: 0 };
        break;
      }
      try {
        const url =
          cp.next[site.id] ?? readUrl(expected, "$select=id,name,size,deletedDateTime,deletedFromLocation");
        const page = await readPage(g, url, expected, deadline);
        pages++;
        const records: InventoryRecord[] = [];
        for (const it of page.items) {
          if (typeof it.id !== "string") continue;
          if ((cp.items[site.id] ?? 0) >= L.recycleMaxItemsPerSite) break;
          cp.items[site.id] = (cp.items[site.id] ?? 0) + 1;
          records.push({
            externalId: `${site.id}|${it.id}`,
            data: {
              siteId: site.id,
              siteUrl: site.url,
              siteName: site.name,
              itemId: it.id,
              name: s(it.name),
              size: num(it.size),
              deletedDateTime: s(it.deletedDateTime),
              deletedFromLocation: s(it.deletedFromLocation),
              // Not part of the documented beta resource: never inferred.
              stage: null,
            },
          });
        }
        await ctx.emit(records);
        delete cp.lastError[site.id];
        const capped =
          (cp.items[site.id] ?? 0) >= L.recycleMaxItemsPerSite || pages >= L.recycleMaxPagesPerSite;
        if (!page.next || capped) {
          if (page.next && capped) cp.truncated.push(site.id);
          cp.next[site.id] = null;
          cp.listed.push(site.id);
          await save();
          break;
        }
        cp.next[site.id] = page.next;
        await save();
      } catch (e) {
        if (e instanceof GraphDeferredError) {
          stop = { reason: "retry_after", afterMs: e.waitMs };
          break;
        }
        if (!(e instanceof GraphError)) throw e;
        const cat = recordFailure(e, site.id, cp);
        if (cat === "unauthorized" || cat === "forbidden") lastAuthError = e;
        await save();
        break;
      }
    }
  }
  const pending = cp.sites.filter((x) => !cp.listed.includes(x.id) && !(x.id in cp.unsuccessful));
  const states = Object.values(cp.unsuccessful).map(recycleSiteState);
  Object.assign(ctx.coverage, {
    scope: "selected_sites",
    sites: cp.sites.length,
    sitesListed: cp.listed.length,
    sitesEmpty: cp.listed.filter((x) => !cp.items[x]).length,
    sitesInaccessible: states.filter((x) => x === "inaccessible").length,
    sitesUnsupported: states.filter((x) => x === "unsupported").length,
    sitesFailed: states.filter((x) => x === "failed").length,
    rejectedSites: cp.rejectedSites,
    itemsRead: Object.values(cp.items).reduce((a, b) => a + b, 0),
    recycleTruncatedSites: cp.truncated.length,
    stageCoverage: "not_reported",
    pending: pending.length,
    unsuccessful: Object.keys(cp.unsuccessful).length,
    failureCategories: countBy(cp.unsuccessful),
  });
  // Every site refused authorization: a source failure for the existing classifier.
  if (
    lastAuthError &&
    cp.listed.length === 0 &&
    pending.length === 0 &&
    states.every((x) => x === "inaccessible")
  )
    throw lastAuthError;
  if (pending.length) {
    const reason = stop?.reason ?? "transient_failures";
    return {
      status: "partial",
      reason,
      continuation: {
        reason,
        afterMs: reason === "transient_failures" ? L.transientRetryMs : Math.max(stop?.afterMs ?? 0, 1000),
      },
    };
  }
  if (Object.keys(cp.unsuccessful).length) return { status: "partial", reason: "unsuccessful_targets" };
  if (cp.truncated.length || cp.rejectedSites) return { status: "partial", reason: "capped" };
  return { status: "complete", scopePrefixes: cp.listed.map((x) => `${x}|`) };
};

// ------------------------------------------------------------------------------------------
// Library metadata (v1.0, read app)
// ------------------------------------------------------------------------------------------

/** Sites per library metadata scan (one drive listing per site). */
export const LIBRARY_SCAN_MAX_SITES = 50;

type LibraryCp = {
  v: 1;
  sites: SiteMeta[];
  rejectedSites: number;
  listed: string[];
  truncated: string[];
  unsuccessful: Record<string, string>;
  transient: Record<string, number>;
  lastError: Record<string, string>;
};

/**
 * Document libraries of selected sites from GET /sites/{id}/drives (Sites.Read.All): name, dates
 * and the drive quota exactly as reported. Graph documents quota per drive and does not state what
 * it covers for SharePoint libraries, so it is shown as reported and never joined into site
 * storage or summed. Versioning settings are not in Graph v1.0 (they stay on the PnP source).
 */
export const libraryMetadata: Collector = async (ctx) => {
  const g = graphOf(ctx);
  const prior = ctx.checkpoint?.v === 1 ? (ctx.checkpoint as unknown as LibraryCp) : null;
  let cp: LibraryCp;
  if (prior) cp = prior;
  else {
    const scope = await scopedSites(ctx, LIBRARY_SCAN_MAX_SITES);
    if (!scope.sites.length) {
      ctx.coverage.scope = "selected_sites";
      ctx.coverage.rejectedSites = scope.rejected;
      return { status: "partial", outcome: "skipped", reason: "scope_invalid" };
    }
    cp = {
      v: 1,
      sites: scope.sites,
      rejectedSites: scope.rejected,
      listed: [],
      truncated: [],
      unsuccessful: {},
      transient: {},
      lastError: {},
    };
    await ctx.saveCheckpoint(cp as unknown as Record<string, unknown>);
  }
  const deadline = g.now() + L.runBudgetMs;
  let stop: { reason: string; afterMs: number } | null = null;
  let lastAuthError: GraphError | null = null;
  for (const site of cp.sites) {
    if (stop) break;
    if (cp.listed.includes(site.id) || site.id in cp.unsuccessful) continue;
    if (g.now() >= deadline) {
      stop = { reason: "run_budget", afterMs: 0 };
      break;
    }
    ctx.signal.throwIfAborted();
    try {
      const expected: ReadPath = { kind: "drives", siteId: site.id };
      let url: string | null = readUrl(
        expected,
        "$select=id,name,driveType,createdDateTime,lastModifiedDateTime,quota",
      );
      const records: InventoryRecord[] = [];
      for (let pageNo = 0; url && pageNo < 5; pageNo++) {
        const page = await readPage(g, url, expected, deadline);
        for (const d of page.items) {
          if (d.driveType !== "documentLibrary" || typeof d.id !== "string") continue;
          const q = (d.quota ?? {}) as Record<string, unknown>;
          records.push({
            externalId: `${site.id}|${d.id}`,
            data: {
              siteId: site.id,
              siteUrl: site.url,
              siteName: site.name,
              driveId: d.id,
              name: s(d.name),
              createdDateTime: s(d.createdDateTime),
              lastModifiedDateTime: s(d.lastModifiedDateTime),
              quotaUsedBytes: num(q.used),
              quotaTotalBytes: num(q.total),
              quotaDeletedBytes: num(q.deleted),
              quotaState: s(q.state),
            },
          });
        }
        url = page.next;
      }
      await ctx.emit(records);
      if (url) cp.truncated.push(site.id);
      cp.listed.push(site.id);
      delete cp.lastError[site.id];
    } catch (e) {
      if (e instanceof GraphDeferredError) {
        stop = { reason: "retry_after", afterMs: e.waitMs };
        break;
      }
      if (!(e instanceof GraphError)) throw e;
      const cat = recordFailure(e, site.id, cp);
      if (cat === "unauthorized" || cat === "forbidden") lastAuthError = e;
    }
    await ctx.saveCheckpoint(cp as unknown as Record<string, unknown>);
  }
  const pending = cp.sites.filter((x) => !cp.listed.includes(x.id) && !(x.id in cp.unsuccessful)).length;
  Object.assign(ctx.coverage, {
    scope: "selected_sites",
    sites: cp.sites.length,
    sitesListed: cp.listed.length,
    sitesUnsuccessful: Object.keys(cp.unsuccessful).length,
    rejectedSites: cp.rejectedSites,
    pending,
    unsuccessful: Object.keys(cp.unsuccessful).length,
    failureCategories: countBy(cp.unsuccessful),
  });
  if (lastAuthError && cp.listed.length === 0 && pending === 0) throw lastAuthError;
  if (pending) {
    const reason = stop?.reason ?? "transient_failures";
    return {
      status: "partial",
      reason,
      continuation: {
        reason,
        afterMs: reason === "transient_failures" ? L.transientRetryMs : Math.max(stop?.afterMs ?? 0, 1000),
      },
    };
  }
  if (Object.keys(cp.unsuccessful).length) return { status: "partial", reason: "unsuccessful_targets" };
  if (cp.truncated.length || cp.rejectedSites) return { status: "partial", reason: "capped" };
  return { status: "complete", scopePrefixes: cp.listed.map((x) => `${x}|`) };
};
