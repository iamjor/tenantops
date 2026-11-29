import { api } from "@/server/http/api";
import { revokeMcpClient } from "@/server/mcp/tokens";

export const DELETE = api({ auth: "user" }, async ({ actor, param }) => {
  await revokeMcpClient(actor, await param("ws"), await param("id"));
  return { ok: true };
});
