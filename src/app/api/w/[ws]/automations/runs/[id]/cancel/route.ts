import { api } from "@/server/http/api";
import { cancelRun } from "@/server/automation/service";

export const POST = api({ auth: "user" }, async ({ actor, param }) =>
  cancelRun(actor, await param("ws"), await param("id")),
);
