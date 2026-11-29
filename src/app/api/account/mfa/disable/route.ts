import { api } from "@/server/http/api";
import { disableTotp } from "@/server/auth/service";

export const POST = api({ auth: "user" }, async ({ actor }) => {
  await disableTotp(actor.session, actor.user);
  return { ok: true };
});
