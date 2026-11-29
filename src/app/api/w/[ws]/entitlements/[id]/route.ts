import { z } from "zod";
import { api } from "@/server/http/api";
import { deleteEntitlement, updateEntitlement } from "@/server/entitlements/service";

export const PATCH = api({ auth: "user", body: z.unknown() }, async ({ body, actor, param }) =>
  updateEntitlement(actor, await param("ws"), await param("id"), body),
);
export const DELETE = api({ auth: "user" }, async ({ actor, param }) => {
  await deleteEntitlement(actor, await param("ws"), await param("id"));
  return { ok: true };
});
