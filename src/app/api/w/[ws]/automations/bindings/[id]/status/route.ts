import { z } from "zod";
import { api } from "@/server/http/api";
import { setBindingStatus } from "@/server/automation/service";

export const POST = api({ auth: "user", body: z.unknown() }, async ({ actor, param, body }) =>
  setBindingStatus(actor, await param("ws"), await param("id"), body),
);
