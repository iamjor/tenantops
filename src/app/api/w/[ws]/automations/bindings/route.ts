import { z } from "zod";
import { api } from "@/server/http/api";
import { saveBinding } from "@/server/automation/service";

export const POST = api(
  { auth: "user", body: z.unknown(), maxBody: 16 * 1024 },
  async ({ actor, param, body }) => saveBinding(actor, await param("ws"), body),
);
