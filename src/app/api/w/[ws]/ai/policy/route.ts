import { z } from "zod";
import { api } from "@/server/http/api";
import { setDataPolicy } from "@/server/ai/settings";

export const PUT = api({ auth: "user", body: z.unknown() }, async ({ body, actor, param }) =>
  setDataPolicy(actor, await param("ws"), body),
);
