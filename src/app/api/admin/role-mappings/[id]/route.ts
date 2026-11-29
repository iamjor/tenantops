import { api } from "@/server/http/api";
import { removeRoleMapping } from "@/server/workspace/role-mappings";

export const DELETE = api({ auth: "user" }, async ({ actor, param }) => {
  await removeRoleMapping(actor, await param("id"));
  return { ok: true };
});
