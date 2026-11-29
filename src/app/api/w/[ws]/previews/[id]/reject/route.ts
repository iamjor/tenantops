import { api } from "@/server/http/api";
import { rejectPreview } from "@/server/operations/previews";

export const POST = api({ auth: "user" }, async ({ actor, param }) => {
  await rejectPreview(actor, await param("ws"), await param("id"));
  return { ok: true };
});
