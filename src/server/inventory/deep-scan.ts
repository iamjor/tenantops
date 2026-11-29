import { eq } from "drizzle-orm";
import { db, schema } from "../db/client";
import { DomainError } from "../errors";
import { requireWorkspaceCap, type Actor } from "../rbac/access";
import { enqueueJob } from "../jobs/queue";
import { audit } from "../audit/audit";
import { currentItems } from "./store";
import {
  DEEP_SCAN_LIMITS,
  LIBRARY_SCAN_MAX_SITES,
  VERSION_SCAN_BUDGET,
  versionScanMaxAttempts,
} from "../microsoft/collectors/deep-scan";
import { SITE_ID } from "../microsoft/collectors/read-paths";

export const DEEP_SCAN_KINDS = {
  libraries: "sharepoint.libraries_graph",
  file_versions: "sharepoint.file_versions",
  recycle_beta: "sharepoint.recycle_bin_beta",
} as const;
export type DeepScanKind = keyof typeof DEEP_SCAN_KINDS;

/**
 * Queues an operator-selected deep scan for explicit Graph sites of this workspace's connection.
 * Sites must be current records of the connection's Graph site inventory (no other workspace or
 * connection, no URLs typed by hand). The experimental recycle bin read requires an explicit
 * acknowledgment of the beta limitation for each scan; it is off unless requested.
 */
export async function queueDeepScan(
  actor: Actor,
  workspaceId: string,
  input: {
    kind: DeepScanKind;
    siteIds: string[];
    acknowledgeExperimental?: boolean;
    /** File version scans: total file budget and version pages per file (validated ranges). */
    maxFiles?: number;
    versionPages?: number;
    /** File version scans: optional library scope (Graph drive ids of the selected sites). */
    driveIds?: string[];
  },
) {
  // Operator action from the web UI only: no assistant, MCP or system path queues a deep scan.
  if (actor.kind !== "user") throw new DomainError("forbidden", "user_session_required");
  await requireWorkspaceCap(actor, workspaceId, "scans.run");
  const source = DEEP_SCAN_KINDS[input.kind];
  if (!source) throw new DomainError("validation_failed", "unknown_scan_kind");
  if (input.kind === "recycle_beta" && input.acknowledgeExperimental !== true)
    throw new DomainError("validation_failed", "experimental_ack_required", {
      reason: "experimental_ack_required",
    });
  const ids = [...new Set(input.siteIds)];
  const maxSites = input.kind === "libraries" ? LIBRARY_SCAN_MAX_SITES : DEEP_SCAN_LIMITS.maxSites;
  if (!ids.length || ids.length > maxSites)
    throw new DomainError("validation_failed", "site_count", { reason: "site_count", max: maxSites });
  if (ids.some((id) => !SITE_ID.test(id))) throw new DomainError("validation_failed", "invalid_site_id");
  const B = VERSION_SCAN_BUDGET;
  const maxFiles = input.maxFiles ?? B.defaultFiles;
  const versionPages = input.versionPages ?? B.defaultVersionPages;
  if (!Number.isInteger(maxFiles) || maxFiles < B.minFiles || maxFiles > B.maxFiles)
    throw new DomainError("validation_failed", "scan_budget", { reason: "scan_budget", field: "maxFiles" });
  if (!Number.isInteger(versionPages) || versionPages < 1 || versionPages > B.maxVersionPages)
    throw new DomainError("validation_failed", "scan_budget", {
      reason: "scan_budget",
      field: "versionPages",
    });
  const driveIds = [...new Set(input.driveIds ?? [])];
  if (driveIds.length > 20 || driveIds.some((d) => !/^[A-Za-z0-9!_-]{1,200}$/.test(d)))
    throw new DomainError("validation_failed", "invalid_library_id");
  const [conn] = await db()
    .select()
    .from(schema.tenantConnections)
    .where(eq(schema.tenantConnections.workspaceId, workspaceId))
    .limit(1);
  if (!conn) throw new DomainError("not_found");
  const known = new Set(
    (await currentItems(conn.id, "sharepoint.sites"))
      .map((r) => r.data.id)
      .filter((x) => typeof x === "string"),
  );
  if (ids.some((id) => !known.has(id)))
    throw new DomainError("validation_failed", "site_not_in_inventory", { reason: "site_not_in_inventory" });
  const job = await enqueueJob({
    workspaceId,
    connectionId: conn.id,
    type: "inventory.refresh",
    requestedBy: actor.user.id,
    input: {
      sources: [source],
      siteIds: ids,
      ...(input.kind === "recycle_beta" ? { experimentalAck: true } : {}),
      ...(input.kind === "file_versions"
        ? { scanBudget: { maxFiles, versionPages }, ...(driveIds.length ? { driveIds } : {}) }
        : {}),
    },
    // One logical scan continues in the same job: executions follow the chosen budget.
    maxAttempts: input.kind === "file_versions" ? versionScanMaxAttempts(maxFiles) : 3,
  });
  await audit({
    actorType: "user",
    actorUserId: actor.user.id,
    workspaceId,
    action: "inventory.deep_scan_requested",
    targetType: "job",
    targetId: job.id,
    result: "success",
    detail: {
      source,
      sites: ids.length,
      experimental: input.kind === "recycle_beta",
      ...(input.kind === "file_versions" ? { maxFiles, versionPages, libraries: driveIds.length } : {}),
    },
  });
  return { jobId: job.id };
}
