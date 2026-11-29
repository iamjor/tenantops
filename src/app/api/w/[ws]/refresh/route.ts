import { z } from "zod";
import { eq } from "drizzle-orm";
import { api } from "@/server/http/api";
import { requireWorkspaceCap } from "@/server/rbac/access";
import { enqueueJob } from "@/server/jobs/queue";
import {
  refreshableSources,
  refreshMaxAttempts,
  SOURCES,
  withoutUnconfiguredOptional,
  type Module,
} from "@/server/microsoft/catalog";
import { db, schema } from "@/server/db/client";
import { DomainError } from "@/server/errors";
import { audit } from "@/server/audit/audit";

const MODULES = [
  "overview",
  "licensing",
  "sharepoint",
  "intune",
  "entra",
  "groups",
  "exchange",
  "apps",
  "defender",
] as const;

/** Queues a read-only refresh. Site-scoped sources need explicit site URLs on the connection host. */
export const POST = api(
  {
    auth: "user",
    body: z
      .object({
        module: z.enum(MODULES).optional(),
        sources: z.array(z.string().max(60)).max(40).optional(),
        siteUrls: z.array(z.string().url().max(400)).max(50).optional(),
      })
      .strict(),
  },
  async ({ body, actor, param }) => {
    const ws = await param("ws");
    const access = await requireWorkspaceCap(actor, ws, "scans.run");
    const [conn] = await db()
      .select()
      .from(schema.tenantConnections)
      .where(eq(schema.tenantConnections.workspaceId, ws))
      .limit(1);
    if (!conn) throw new DomainError("not_found");
    // A module refresh leaves out optional providers that are not configured; an explicit source
    // list is kept so the step reports "optional provider not configured".
    let sources =
      body.sources ??
      withoutUnconfiguredOptional(
        body.module ? refreshableSources(body.module as Module) : refreshableSources(),
        conn,
        access.workspace.mode,
      );
    const known = new Map(SOURCES.map((s) => [s.key, s]));
    if (sources.some((s) => !known.has(s))) throw new DomainError("validation_failed", "unknown_source");
    // Deep scans need explicit Graph site ids and limits; they are queued only by /deep-scan.
    if (sources.some((s) => known.get(s)!.deepScan))
      throw new DomainError("validation_failed", "deep_scan_route_required", {
        reason: "deep_scan_route_required",
      });
    const scoped = sources.filter((s) => known.get(s)!.scope === "selected-sites");
    if (scoped.length && !body.siteUrls?.length)
      throw new DomainError("validation_failed", "site_scope_required", { reason: "site_scope_required" });
    const siteUrls = body.siteUrls?.map((u) => {
      const x = new URL(u);
      if (x.protocol !== "https:" || x.hostname !== conn.sharepointHost)
        throw new DomainError("validation_failed", "site_host_mismatch", { field: "siteUrls" });
      return `https://${x.hostname}${x.pathname.replace(/\/$/, "")}`;
    });
    sources = [...new Set(sources)];
    const job = await enqueueJob({
      workspaceId: ws,
      connectionId: conn.id,
      type: "inventory.refresh",
      requestedBy: actor.user.id,
      input: { sources, ...(siteUrls ? { siteUrls } : {}) },
      maxAttempts: refreshMaxAttempts(sources),
    });
    await audit({
      actorType: "user",
      actorUserId: actor.user.id,
      workspaceId: ws,
      action: "inventory.refresh_requested",
      targetType: "job",
      targetId: job.id,
      result: "success",
      detail: { sources: sources.length, sites: siteUrls?.length ?? 0 },
    });
    return { jobId: job.id };
  },
);
