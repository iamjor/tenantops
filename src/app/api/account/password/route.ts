import { z } from "zod";
import { api } from "@/server/http/api";
import { changePassword } from "@/server/auth/service";
import { setSessionCookie } from "@/server/http/context";

export const POST = api(
  {
    auth: "user",
    body: z.object({ currentPassword: z.string().max(256), newPassword: z.string().max(256) }).strict(),
    maxBody: 2048,
  },
  async ({ body, actor }) => {
    const r = await changePassword(actor.session, actor.user, body.currentPassword, body.newPassword);
    await setSessionCookie(r.token, r.session.absoluteExpiresAt);
    return { ok: true };
  },
);
