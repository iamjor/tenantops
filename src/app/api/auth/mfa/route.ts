import { z } from "zod";
import { api } from "@/server/http/api";
import { completeMfaLogin } from "@/server/auth/service";
import { setSessionCookie } from "@/server/http/context";

export const POST = api(
  {
    auth: "pending",
    body: z
      .object({ code: z.string().max(12).optional(), recoveryCode: z.string().max(20).optional() })
      .strict(),
    maxBody: 1024,
  },
  async ({ body, rawSession }) => {
    const { token, session } = await completeMfaLogin(rawSession!.session, rawSession!.user, body);
    await setSessionCookie(token, session.absoluteExpiresAt);
    return { state: session.state };
  },
);
