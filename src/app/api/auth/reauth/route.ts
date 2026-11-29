import { z } from "zod";
import { api } from "@/server/http/api";
import { reauthenticateLocal } from "@/server/auth/service";

export const POST = api(
  {
    auth: "user",
    body: z
      .object({
        password: z.string().max(256),
        code: z.string().max(12).optional(),
        recoveryCode: z.string().max(20).optional(),
      })
      .strict(),
    maxBody: 2048,
  },
  async ({ body, actor }) => {
    await reauthenticateLocal(actor.session, actor.user, body);
    return { ok: true };
  },
);
