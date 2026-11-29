import { eq } from "drizzle-orm";
import { db, schema } from "../db/client";
import { DomainError, notFound } from "../errors";
import { enqueueJob } from "../jobs/queue";
import { runJobsInline } from "../jobs/inline";
import { refreshableSources, refreshMaxAttempts } from "../microsoft/catalog";
import { DEMO_EXO_ORG, DEMO_SITES, DEMO_SP_HOST, DEMO_TENANT_ID } from "./dataset";
import { audit } from "../audit/audit";

export const DEMO_SITE_URLS = DEMO_SITES.map((s) => `https://${DEMO_SP_HOST}${s.path}`);

/**
 * Configures the synthetic connection of a demo workspace and queues discovery, a full read-only
 * refresh and scoped SharePoint scans. Refuses live workspaces: demo data never mixes with live data.
 */
export async function loadDemoData(
  workspaceId: string,
  opts: { inline?: boolean; requestedBy?: string | null } = { inline: true },
) {
  const [ws] = await db()
    .select()
    .from(schema.workspaces)
    .where(eq(schema.workspaces.id, workspaceId))
    .limit(1);
  if (!ws) throw notFound();
  if (ws.mode !== "demo")
    throw new DomainError("conflict", "not_a_demo_workspace", { reason: "not_a_demo_workspace" });
  const [conn] = await db()
    .update(schema.tenantConnections)
    .set({
      tenantId: DEMO_TENANT_ID,
      sharepointHost: DEMO_SP_HOST,
      exchangeOrganization: DEMO_EXO_ORG,
      displayName: "Synthetic demo tenant",
      writesEnabled: true,
      versionReportLocation: `https://${DEMO_SP_HOST}/sites/IT/Reports`,
      updatedAt: new Date(),
    })
    .where(eq(schema.tenantConnections.workspaceId, workspaceId))
    .returning();
  if (!conn) throw notFound();
  const by = opts.requestedBy ?? null;
  const probe = await enqueueJob({
    workspaceId,
    connectionId: conn.id,
    type: "capability.probe",
    requestedBy: by,
    requestedVia: by ? "user" : "system",
    input: {},
  });
  const refresh = await enqueueJob({
    workspaceId,
    connectionId: conn.id,
    type: "inventory.refresh",
    requestedBy: by,
    requestedVia: by ? "user" : "system",
    input: { sources: refreshableSources() },
    maxAttempts: refreshMaxAttempts(refreshableSources()),
  });
  const scan = await enqueueJob({
    workspaceId,
    connectionId: conn.id,
    type: "inventory.refresh",
    requestedBy: by,
    requestedVia: by ? "user" : "system",
    input: {
      sources: ["sharepoint.libraries", "sharepoint.recycle_bin", "sharepoint.retention_evidence"],
      siteUrls: DEMO_SITE_URLS,
    },
  });
  await audit({
    actorType: by ? "user" : "cli",
    actorUserId: by,
    workspaceId,
    action: "demo.load",
    result: "success",
  });
  if (opts.inline) await runJobsInline([probe.id, refresh.id, scan.id]);
  return { jobIds: [probe.id, refresh.id, scan.id] };
}
