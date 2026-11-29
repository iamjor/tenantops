import { api } from "@/server/http/api";
import { listAllUsers } from "@/server/workspace/service";

export const GET = api({ auth: "user" }, async ({ actor }) => ({ items: await listAllUsers(actor) }));
