import { z } from "zod";
import { api } from "@/server/http/api";
import { setFindingStatus } from "@/server/findings/service";

export const PATCH = api(
  { auth: "user", body: z.object({ status: z.enum(["open", "acknowledged"]) }).strict() },
  async ({ body, actor, param }) => {
    await setFindingStatus(actor, await param("ws"), await param("id"), body.status);
    return { ok: true };
  },
);
