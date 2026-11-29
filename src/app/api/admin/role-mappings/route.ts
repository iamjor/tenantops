import { z } from "zod";
import { api } from "@/server/http/api";
import { addRoleMapping, listRoleMappings } from "@/server/workspace/role-mappings";

export const GET = api({ auth: "user" }, async ({ actor }) => ({ items: await listRoleMappings(actor) }));
export const POST = api({ auth: "user", body: z.unknown() }, async ({ body, actor }) =>
  addRoleMapping(actor, body),
);
