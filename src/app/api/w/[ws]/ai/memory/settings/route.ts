import { z } from "zod";
import { api } from "@/server/http/api";
import { setMemorySettings } from "@/server/ai/memory";

export const POST = api({ auth: "user", body: z.unknown() }, async ({ actor, param, body }) =>
  setMemorySettings(actor, await param("ws"), body),
);
