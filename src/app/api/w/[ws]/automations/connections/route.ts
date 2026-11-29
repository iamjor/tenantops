import { z } from "zod";
import { api } from "@/server/http/api";
import { saveConnection } from "@/server/automation/service";

/** Create or update a connection. The webhook secret is write-only and never returned. */
export const POST = api(
  { auth: "user", body: z.unknown(), maxBody: 8 * 1024 },
  async ({ actor, param, body }) => saveConnection(actor, await param("ws"), body),
);
