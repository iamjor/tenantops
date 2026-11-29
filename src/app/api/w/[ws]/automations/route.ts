import { api } from "@/server/http/api";
import { automationOverview } from "@/server/automation/service";

export const GET = api({ auth: "user" }, async ({ actor, param }) =>
  automationOverview(actor, await param("ws")),
);
