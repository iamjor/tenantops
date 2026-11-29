import type { GraphClient } from "../graph";
import type { PowerShellRunner } from "../../powershell/runner";
import type { InventoryRecord } from "../../inventory/store";
import type { ConnectionRow } from "../../workspace/service";
import type { effectiveSettings } from "../../workspace/service";

export type CollectorContext = {
  source: string;
  connection: ConnectionRow;
  settings: ReturnType<typeof effectiveSettings>;
  graph: GraphClient | null;
  ps: PowerShellRunner | null;
  /** PowerShell connection payload (paths only; no secret values). */
  psConnection: Record<string, unknown> | null;
  /** Optional separate credential for tenant-admin storage (null when not configured). */
  psAdminStorage?: Record<string, unknown> | null;
  signal: AbortSignal;
  correlationId: string;
  /** Explicit site scope for site-scoped sources. */
  siteUrls?: string[];
  /** Explicit Graph site ids for operator-selected deep scans (validated again by the collector). */
  siteIds?: string[];
  /** The operator acknowledged an experimental (beta) source for this scan. */
  experimentalAck?: boolean;
  /** Optional library scope (Graph drive ids) for a file version scan. */
  driveIds?: string[];
  /** Operator-chosen budget of a file version scan (validated when queued and again here). */
  scanBudget?: Record<string, unknown>;
  /** Snapshot this execution writes (stable across resumes and continuations). */
  snapshotId?: string;
  checkpoint: Record<string, unknown> | undefined;
  saveCheckpoint(cp: Record<string, unknown>): Promise<void>;
  emit(items: InventoryRecord[]): Promise<void>;
  coverage: Record<string, unknown>;
  log(level: "info" | "warn", message: string, data?: Record<string, unknown>): Promise<void>;
  now: Date;
};

export type CollectorResult = {
  /** "complete" only when every page/scope was read. "partial" keeps prior data authoritative. */
  status: "complete" | "partial";
  scopePrefixes?: string[];
  /** "skipped": nothing was collected because a prerequisite source is missing or incomplete. */
  outcome?: "skipped";
  /** Machine-readable reason for a partial or skipped result (see the read handler). */
  reason?: string;
  /**
   * Work remains and can continue in a later execution of the same job (same snapshot and
   * checkpoint). `afterMs` is the earliest permitted retry, for example a Retry-After wait.
   */
  continuation?: { afterMs: number; reason: string };
};

export type Collector = (ctx: CollectorContext) => Promise<CollectorResult>;
