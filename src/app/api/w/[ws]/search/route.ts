import { api } from "@/server/http/api";
import { listInventory } from "@/server/inventory/store";
import { workspaceAccess } from "@/server/rbac/access";
import { DomainError } from "@/server/errors";

const SEARCHABLE = [
  "m365.users",
  "sharepoint.storage",
  "intune.managed_devices",
  "groups.groups",
  "apps.applications",
  "exchange.shared_mailboxes",
];

/** Global search across a fixed set of authorized inventory sources. */
export const GET = api({ auth: "user" }, async ({ req, actor, param }) => {
  const ws = await param("ws");
  const q = (req.nextUrl.searchParams.get("q") ?? "").trim();
  if (q.length < 2 || q.length > 100) throw new DomainError("validation_failed", "query_length");
  const access = await workspaceAccess(actor, ws);
  if (!access.capabilities.has("tenant.read")) throw new DomainError("forbidden");
  const results = await Promise.all(
    SEARCHABLE.map(async (s) => ({
      source: s,
      ...(await listInventory(actor, ws, s, { q, pageSize: 10 }).catch(() => ({ items: [], total: 0 }))),
    })),
  );
  return {
    results: results.map((r) => ({
      source: r.source,
      total: r.total,
      items: r.items.map((i) => ({ externalId: i.externalId, data: i.data })),
    })),
  };
});
