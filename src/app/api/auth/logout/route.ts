import { api } from "@/server/http/api";
import { revokeSession } from "@/server/auth/sessions";
import { clearSessionCookie } from "@/server/http/context";
import { audit } from "@/server/audit/audit";

export const POST = api({ auth: "pending" }, async ({ rawSession }) => {
  if (rawSession) {
    await revokeSession(rawSession.session.id);
    await audit({
      actorType: "user",
      actorUserId: rawSession.user.id,
      action: "auth.logout",
      result: "success",
    });
  }
  await clearSessionCookie();
  return { ok: true };
});
