import { z } from "zod";
import { api } from "@/server/http/api";
import { addProtected, listProtected } from "@/server/workspace/protection";

export const GET = api({ auth: "user" }, async ({ actor, param }) => ({
  items: await listProtected(actor, await param("ws")),
}));
export const POST = api({ auth: "user", body: z.unknown() }, async ({ body, actor, param }) =>
  addProtected(actor, await param("ws"), body),
);
