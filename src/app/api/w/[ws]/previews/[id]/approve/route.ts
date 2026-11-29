import { z } from "zod";
import { api } from "@/server/http/api";
import { approvePreview } from "@/server/operations/previews";

export const POST = api(
  {
    auth: "user",
    body: z.object({ previewHash: z.string().regex(/^[0-9a-f]{64}$/), confirm: z.literal(true) }).strict(),
  },
  async ({ body, actor, param }) =>
    approvePreview(actor, await param("ws"), await param("id"), body.previewHash),
);
