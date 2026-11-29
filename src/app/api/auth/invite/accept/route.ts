import { z } from "zod";
import { api } from "@/server/http/api";
import { acceptLocalInvitation } from "@/server/auth/service";

export const POST = api(
  {
    auth: "none",
    body: z.object({ token: z.string().max(200), password: z.string().max(256) }).strict(),
    maxBody: 2048,
  },
  async ({ body, meta }) => {
    await acceptLocalInvitation(body.token, body.password, meta);
    return { ok: true };
  },
);
