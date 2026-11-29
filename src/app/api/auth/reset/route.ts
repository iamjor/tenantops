import { z } from "zod";
import { api } from "@/server/http/api";
import { resetPassword } from "@/server/auth/service";
import { clearSessionCookie } from "@/server/http/context";

export const POST = api(
  {
    auth: "none",
    body: z.object({ token: z.string().max(200), password: z.string().max(256) }).strict(),
    maxBody: 2048,
  },
  async ({ body, meta }) => {
    await resetPassword(body.token, body.password, meta);
    await clearSessionCookie();
    return { ok: true };
  },
);
