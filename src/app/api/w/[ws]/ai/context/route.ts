import { api } from "@/server/http/api";
import { contextPreview } from "@/server/ai/assistant";

export const GET = api({ auth: "user" }, async ({ actor, param }) =>
  contextPreview(actor, await param("ws")),
);
