import { api } from "@/server/http/api";
import { createChat, listChats } from "@/server/ai/assistant";

export const GET = api({ auth: "user" }, async ({ actor, param }) => ({
  items: await listChats(actor, await param("ws")),
}));
export const POST = api({ auth: "user" }, async ({ actor, param }) => {
  const c = await createChat(actor, await param("ws"));
  return { id: c.id, title: c.title };
});
