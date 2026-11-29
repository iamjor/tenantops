import { z } from "zod";
import { api } from "@/server/http/api";
import { listMembers, upsertMembership } from "@/server/workspace/service";

export const GET = api({ auth: "user" }, async ({ actor, param }) => ({
  items: await listMembers(actor, await param("ws")),
}));
export const POST = api(
  {
    auth: "user",
    body: z.object({ userId: z.uuid(), capabilities: z.array(z.string().max(40)).max(30) }).strict(),
  },
  async ({ body, actor, param }) => {
    await upsertMembership(actor, await param("ws"), body.userId, body.capabilities);
    return { ok: true };
  },
);
