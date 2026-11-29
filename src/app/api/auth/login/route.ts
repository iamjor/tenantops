import { z } from "zod";
import { api } from "@/server/http/api";
import { loginWithPassword } from "@/server/auth/service";
import { setSessionCookie } from "@/server/http/context";

export const POST = api(
  {
    auth: "none",
    body: z.object({ email: z.string().max(254), password: z.string().max(256) }).strict(),
    maxBody: 4096,
  },
  async ({ body, meta }) => {
    const { token, session } = await loginWithPassword(body.email, body.password, meta);
    await setSessionCookie(token, session.absoluteExpiresAt);
    return { state: session.state };
  },
);
