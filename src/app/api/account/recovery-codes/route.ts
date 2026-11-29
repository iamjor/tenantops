import { api } from "@/server/http/api";
import { regenerateRecoveryCodes } from "@/server/auth/service";

export const POST = api({ auth: "user" }, async ({ actor }) => ({
  recoveryCodes: await regenerateRecoveryCodes(actor.session, actor.user),
}));
