import { z } from "zod";
import { eq } from "drizzle-orm";
import { api } from "@/server/http/api";
import { requireWorkspaceCap } from "@/server/rbac/access";
import { enqueueJob } from "@/server/jobs/queue";
import { db, schema } from "@/server/db/client";
import { DomainError } from "@/server/errors";

export const POST = api(
  {
    auth: "user",
    body: z
      .object({
        siteUrl: z.string().url().max(400),
        libraryId: z.uuid().nullish(),
        policies: z.array(z.record(z.string(), z.unknown())).max(5).optional(),
        /** The operator confirmed that Microsoft writes a CSV file into the report library. */
        acknowledgeRemoteWrite: z.literal(true),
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
    // The report job writes into SharePoint: it needs the separate write app, never the read connector.
    if (
      access.workspace.mode === "live" &&
      (!conn.writesEnabled || !conn.writeClientId || !conn.writeCertRef)
    )
      throw new DomainError("capability_unavailable", "write_capability_required", {
        reason: "write_capability_required",
      });
    if (access.workspace.mode === "live" && !conn.versionReportLocation)
      throw new DomainError("capability_unavailable", "report_location_not_configured", {
        reason: "report_location_not_configured",
      });
    const u = new URL(body.siteUrl);
    if (u.hostname !== conn.sharepointHost)
      throw new DomainError("validation_failed", "site_host_mismatch", { field: "siteUrl" });
    const job = await enqueueJob({
      workspaceId: ws,
      connectionId: conn.id,
      type: "sp.version_report",
      requestedBy: actor.user.id,
      input: {
        siteUrl: `https://${u.hostname}${u.pathname.replace(/\/$/, "")}`,
        libraryId: body.libraryId ?? null,
        ...(body.policies ? { policies: body.policies } : {}),
      },
      scopeKey: `report:${conn.id}:${u.pathname}:${body.libraryId ?? ""}`,
    });
    return { jobId: job.id };
  },
);
