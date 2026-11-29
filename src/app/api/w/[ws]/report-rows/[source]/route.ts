import { api } from "@/server/http/api";
import { listReportRows } from "@/server/inventory/store";

/**
 * Snapshot-scoped report rows without entity identity, in the shape of the inventory list so the
 * same table can show them. External ids here are row numbers local to the snapshot.
 */
export const GET = api({ auth: "user" }, async ({ req, actor, param }) => {
  const ws = await param("ws");
  const source = await param("source");
  const sp = req.nextUrl.searchParams;
  const r = await listReportRows(actor, ws, source, {
    q: sp.get("q") ?? undefined,
    reason: sp.get("f.reason") ?? undefined,
    page: Number(sp.get("page") ?? 1) || 1,
    pageSize: Number(sp.get("pageSize") ?? 25) || 25,
  });
  const at = r.snapshot?.startedAt ?? null;
  return {
    items: r.items.map((i) => ({
      externalId: `row-${i.rowNo}`,
      data: { ...i.data, rowNo: i.rowNo, reason: i.reason },
      lastSeenAt: at,
      missingSince: null,
    })),
    hasMore: r.hasMore,
    total: r.total,
    page: r.page,
    pageSize: r.pageSize,
    freshness: {
      lastSuccessAt: null,
      lastAttemptAt: at,
      lastStatus: r.snapshot?.status ?? null,
    },
    snapshot: r.snapshot,
  };
});
