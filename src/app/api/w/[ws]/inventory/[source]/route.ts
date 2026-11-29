import { api } from "@/server/http/api";
import { listInventory } from "@/server/inventory/store";
import { SOURCES } from "@/server/microsoft/catalog";
import { DomainError } from "@/server/errors";

export const GET = api({ auth: "user" }, async ({ req, actor, param }) => {
  const ws = await param("ws");
  const source = await param("source");
  if (!SOURCES.some((s) => s.key === source) && source !== "sharepoint.version_analysis")
    throw new DomainError("not_found");
  const sp = req.nextUrl.searchParams;
  const filters: Record<string, string> = {};
  for (const [k, v] of sp) if (k.startsWith("f.") && v) filters[k.slice(2)] = v;
  return listInventory(actor, ws, source, {
    q: sp.get("q") ?? undefined,
    sort: sp.get("sort") ?? undefined,
    dir: sp.get("dir") === "desc" ? "desc" : "asc",
    page: Number(sp.get("page") ?? 1) || 1,
    pageSize: Number(sp.get("pageSize") ?? 25) || 25,
    filters,
    scopePrefix: sp.get("scope") ?? undefined,
  });
});
