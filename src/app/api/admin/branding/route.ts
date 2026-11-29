import { z } from "zod";
import { api } from "@/server/http/api";
import { setBranding } from "@/server/branding/service";

export const POST = api({ auth: "user", body: z.unknown() }, async ({ body, actor }) => {
  await setBranding(actor, body);
  return { ok: true };
});
