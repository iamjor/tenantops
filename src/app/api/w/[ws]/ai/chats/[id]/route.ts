import { api } from "@/server/http/api";
import { deleteChat, getChat } from "@/server/ai/assistant";

export const GET = api({ auth: "user" }, async ({ actor, param }) =>
  getChat(actor, await param("ws"), await param("id")),
);
export const DELETE = api({ auth: "user" }, async ({ actor, param }) => {
  await deleteChat(actor, await param("ws"), await param("id"));
  return { ok: true };
});
