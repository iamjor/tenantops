import { z } from "zod";
import { api } from "@/server/http/api";
import { importEntitlements } from "@/server/entitlements/service";

export const POST = api(
  { auth: "user", body: z.object({ csv: z.string().max(256 * 1024) }).strict(), maxBody: 300 * 1024 },
  async ({ body, actor, param }) => importEntitlements(actor, await param("ws"), body.csv),
);
