import { api } from "@/server/http/api";
import { getPreview } from "@/server/operations/previews";

export const GET = api({ auth: "user" }, async ({ actor, param }) =>
  getPreview(actor, await param("ws"), await param("id")),
);
