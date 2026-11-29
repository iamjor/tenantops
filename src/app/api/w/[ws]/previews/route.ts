import { z } from "zod";
import { api } from "@/server/http/api";
import { createPreview } from "@/server/operations/previews";

export const POST = api(
  { auth: "user", body: z.unknown(), maxBody: 64 * 1024 },
  async ({ body, actor, param }) => {
    const r = await createPreview(actor, await param("ws"), body);
    return { previewId: r.preview.id, jobId: r.jobId };
  },
);
