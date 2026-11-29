import { api } from "@/server/http/api";
import { acknowledgeRun } from "@/server/automation/service";

export const POST = api({ auth: "user" }, async ({ actor, param }) =>
  acknowledgeRun(actor, await param("ws"), await param("id")),
);
