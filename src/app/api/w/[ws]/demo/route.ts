import { api } from "@/server/http/api";
import { requireWorkspaceCap } from "@/server/rbac/access";
import { loadDemoData } from "@/server/demo/load";

export const POST = api({ auth: "user" }, async ({ actor, param }) => {
  const ws = await param("ws");
  await requireWorkspaceCap(actor, ws, "scans.run");
  return loadDemoData(ws, { inline: false, requestedBy: actor.user.id });
});
