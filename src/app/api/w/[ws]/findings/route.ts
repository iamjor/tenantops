import { api } from "@/server/http/api";
import { listFindings } from "@/server/findings/service";

export const GET = api({ auth: "user" }, async ({ req, actor, param }) =>
  listFindings(actor, await param("ws"), Object.fromEntries(req.nextUrl.searchParams)),
);
