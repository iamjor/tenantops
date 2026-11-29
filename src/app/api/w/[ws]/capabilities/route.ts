import { api } from "@/server/http/api";
import { capabilityMatrix } from "@/server/microsoft/capabilities";
import { ACTIONS, SOURCES } from "@/server/microsoft/catalog";

export const GET = api({ auth: "user" }, async ({ actor, param }) => ({
  matrix: await capabilityMatrix(actor, await param("ws")),
  sources: SOURCES,
  actions: ACTIONS,
}));
