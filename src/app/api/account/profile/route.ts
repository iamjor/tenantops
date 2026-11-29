import { z } from "zod";
import { api } from "@/server/http/api";
import { updateDisplayName } from "@/server/auth/service";

export const POST = api(
  { auth: "user", body: z.object({ displayName: z.string().max(120) }).strict() },
  async ({ body, actor }) => {
    await updateDisplayName(actor.user, body.displayName);
    return { ok: true };
  },
);
