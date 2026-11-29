import { api } from "@/server/http/api";
import { listReportRows } from "@/server/inventory/store";
import { requireWorkspaceCap } from "@/server/rbac/access";
import { toCsv } from "@/server/export/csv";
import { audit } from "@/server/audit/audit";
import { enforce } from "@/server/ratelimit";

/** CSV of snapshot-scoped report rows (row numbers are local to the snapshot, not entity ids). */
const FIELDS: Record<string, string[]> = {
  "sharepoint.site_usage": [
    "siteUrl",
    "urlConcealed",
    "isDeleted",
    "lastActivityDate",
    "fileCount",
    "activeFileCount",
    "storageUsedBytes",
    "storageAllocatedBytes",
    "rootWebTemplate",
    "reportRefreshDate",
  ],
  "groups.teams_activity": [
    "teamName",
    "teamType",
    "lastActivityDate",
    "isDeleted",
    "activeUsers",
    "activeChannels",
    "guests",
    "reportRefreshDate",
  ],
  "m365.office_activations": ["productType", "lastActivatedDate", "windows", "mac", "reportRefreshDate"],
};

export const GET = api({ auth: "user" }, async ({ req, actor, param }) => {
  const ws = await param("ws");
  const source = await param("source");
  await requireWorkspaceCap(actor, ws, "exports.run");
  await enforce(`export:${actor.user.id}`, 20, 3600);
  const fields = FIELDS[source] ?? [];
  const sp = req.nextUrl.searchParams;
  const rows: unknown[][] = [];
  let snapshotAt: string | null = null;
  for (let page = 1; page <= 50; page++) {
    const r = await listReportRows(actor, ws, source, {
      q: sp.get("q") ?? undefined,
      reason: sp.get("f.reason") ?? undefined,
      page,
      pageSize: 200,
    });
    snapshotAt = r.snapshot ? new Date(r.snapshot.startedAt).toISOString() : null;
    for (const it of r.items)
      rows.push([snapshotAt, it.rowNo, it.reason, ...fields.map((f) => it.data[f] ?? null)]);
    if (!r.hasMore) break;
  }
  await audit({
    actorType: "user",
    actorUserId: actor.user.id,
    workspaceId: ws,
    action: "export.csv",
    targetType: "report_rows",
    targetId: source,
    result: "success",
    detail: { rows: rows.length },
  });
  return new Response(toCsv(["snapshotStartedAt", "snapshotRow", "reason", ...fields], rows), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="tenantops-report-rows-${source.replace(/[^a-z0-9.]/gi, "_")}.csv"`,
      "X-Content-Type-Options": "nosniff",
    },
  });
});
