import { api } from "@/server/http/api";
import { removeProtected } from "@/server/workspace/protection";

export const DELETE = api({ auth: "user" }, async ({ actor, param }) => {
  await removeProtected(actor, await param("ws"), await param("id"));
  return { ok: true };
});
