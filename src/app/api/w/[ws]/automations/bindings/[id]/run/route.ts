import { z } from "zod";
import { api } from "@/server/http/api";
import { requestRun } from "@/server/automation/service";

/** Deliberate manual or test run of one allowlisted binding. No URL can be supplied here. */
export const POST = api(
  { auth: "user", body: z.unknown(), maxBody: 16 * 1024 },
  async ({ actor, param, body }) => requestRun(actor, await param("ws"), await param("id"), body),
);
