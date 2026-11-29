import { z } from "zod";
import { api } from "@/server/http/api";
import { listMemory, rememberThis } from "@/server/ai/memory";

/** The signed-in user's own memory in this workspace. Never another user's. */
export const GET = api({ auth: "user" }, async ({ actor, param }) => listMemory(actor, await param("ws")));
export const POST = api(
  { auth: "user", body: z.unknown(), maxBody: 8 * 1024 },
  async ({ actor, param, body }) => rememberThis(actor, await param("ws"), body),
);
