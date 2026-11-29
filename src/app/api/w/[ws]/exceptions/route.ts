import { z } from "zod";
import { api } from "@/server/http/api";
import { addReviewException, listReviewExceptions } from "@/server/workspace/protection";

export const GET = api({ auth: "user" }, async ({ actor, param }) => ({
  items: await listReviewExceptions(actor, await param("ws")),
}));
export const POST = api({ auth: "user", body: z.unknown() }, async ({ body, actor, param }) => {
  await addReviewException(actor, await param("ws"), body);
  return { ok: true };
});
