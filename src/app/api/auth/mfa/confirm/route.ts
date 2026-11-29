import { z } from "zod";
import { api } from "@/server/http/api";
import { confirmTotpEnrollment } from "@/server/auth/service";
import { setSessionCookie } from "@/server/http/context";
import { DomainError } from "@/server/errors";

export const POST = api(
  { auth: "pending", body: z.object({ code: z.string().max(12) }).strict(), maxBody: 512 },
  async ({ body, rawSession }) => {
    if (rawSession!.session.state === "pending_mfa") throw new DomainError("mfa_required");
    const r = await confirmTotpEnrollment(rawSession!.session, rawSession!.user, body.code);
    await setSessionCookie(r.token, r.session.absoluteExpiresAt);
    return { recoveryCodes: r.recoveryCodes };
  },
);
