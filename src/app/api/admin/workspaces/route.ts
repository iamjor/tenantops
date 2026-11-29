import { z } from "zod";
import { api } from "@/server/http/api";
import { createWorkspace } from "@/server/workspace/service";

export const POST = api(
  { auth: "user", body: z.object({ name: z.string().max(80), mode: z.enum(["demo", "live"]) }).strict() },
  async ({ body, actor }) => {
    const ws = await createWorkspace(actor, body);
    return { id: ws.id };
  },
);
