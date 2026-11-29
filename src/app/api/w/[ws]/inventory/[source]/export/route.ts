import { api } from "@/server/http/api";
import { listInventory, QUERY_FIELDS } from "@/server/inventory/store";
import { requireWorkspaceCap } from "@/server/rbac/access";
import { toCsv } from "@/server/export/csv";
import { audit } from "@/server/audit/audit";
import { enforce } from "@/server/ratelimit";
import { DomainError } from "@/server/errors";
import { SITE_EXPORT_FIELDS } from "@/server/inventory/sites";

/** Bounded, authorized CSV export of whitelisted fields (formula injection neutralized). */
export const GET = api({ auth: "user" }, async ({ req, actor, param }) => {
  const ws = await param("ws");
  const source = await param("source");
  await requireWorkspaceCap(actor, ws, "exports.run");
  await enforce(`export:${actor.user.id}`, 20, 3600);
  const fields = QUERY_FIELDS[source];
  if (!fields) throw new DomainError("not_found");
  // Derived columns (storage detail joined from another source, with its source and time).
  const extra = source === "sharepoint.sites" ? SITE_EXPORT_FIELDS : [];
  const sp = req.nextUrl.searchParams;
  const filters: Record<string, string> = {};
  for (const [k, v] of sp) if (k.startsWith("f.") && v) filters[k.slice(2)] = v;
  const rows: unknown[][] = [];
  for (let page = 1; page <= 25; page++) {
    const r = await listInventory(actor, ws, source, {
      q: sp.get("q") ?? undefined,
      filters,
      page,
      pageSize: 200,
      scopePrefix: sp.get("scope") ?? undefined,
    });
    for (const it of r.items)
      rows.push([
        it.externalId,
        ...fields.map((f) =>
          f.path.reduce<unknown>(
            (o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined),
            it.data,
          ),
        ),
        ...extra.map((x) => x.get(it.data)),
      ]);
    if (!r.hasMore) break;
  }
  await audit({
    actorType: "user",
    actorUserId: actor.user.id,
    workspaceId: ws,
    action: "export.csv",
    targetType: "source",
    targetId: source,
    result: "success",
    detail: { rows: rows.length },
  });
  return new Response(toCsv(["id", ...fields.map((f) => f.key), ...extra.map((x) => x.key)], rows), {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="tenantops-${source.replace(/[^a-z0-9.]/gi, "_")}.csv"`,
      "X-Content-Type-Options": "nosniff",
    },
  });
});
