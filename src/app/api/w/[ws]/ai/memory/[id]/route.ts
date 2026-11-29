import { z } from "zod";
import { api } from "@/server/http/api";
import { deleteMemory, updateMemory } from "@/server/ai/memory";

export const PATCH = api(
  { auth: "user", body: z.unknown(), maxBody: 8 * 1024 },
  async ({ actor, param, body }) => updateMemory(actor, await param("ws"), await param("id"), body),
);
export const DELETE = api({ auth: "user" }, async ({ actor, param }) => {
  await deleteMemory(actor, await param("ws"), await param("id"));
  return { ok: true };
});
