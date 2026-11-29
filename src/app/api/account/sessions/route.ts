import { api } from "@/server/http/api";
import { revokeUserSessions } from "@/server/auth/sessions";
import { audit } from "@/server/audit/audit";

export const POST = api({ auth: "user" }, async ({ actor }) => {
  const n = await revokeUserSessions(actor.user.id, { exceptSessionId: actor.session.id });
  await audit({
    actorType: "user",
    actorUserId: actor.user.id,
    action: "auth.sessions_revoked",
    result: "success",
    detail: { count: n },
  });
  return { revoked: n };
});
