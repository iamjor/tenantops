import { api } from "@/server/http/api";
import { listAudit } from "@/server/audit/query";

export const GET = api({ auth: "user" }, async ({ req, actor, param }) => ({
  items: await listAudit(actor, await param("ws"), Object.fromEntries(req.nextUrl.searchParams)),
}));
