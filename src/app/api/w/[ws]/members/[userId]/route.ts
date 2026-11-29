import { api } from "@/server/http/api";
import { removeMembership } from "@/server/workspace/service";

export const DELETE = api({ auth: "user" }, async ({ actor, param }) => {
  await removeMembership(actor, await param("ws"), await param("userId"));
  return { ok: true };
});
