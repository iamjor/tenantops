import { api } from "@/server/http/api";
import { testConnection } from "@/server/automation/service";

/** Read-only reachability check (health endpoint, no secret, no workflow run). */
export const POST = api({ auth: "user" }, async ({ actor, param }) =>
  testConnection(actor, await param("ws"), await param("id")),
);
