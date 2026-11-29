import { z } from "zod";
import { api } from "@/server/http/api";
import { createMcpClient, listMcpClients, MCP_TOOLS } from "@/server/mcp/tokens";
import { resourceUrl } from "@/server/mcp/server";

export const GET = api({ auth: "user" }, async ({ actor, param }) => {
  const ws = await param("ws");
  return {
    items: await listMcpClients(actor, ws),
    tools: MCP_TOOLS,
    endpoint: resourceUrl(ws),
    // OAuth resource-server mode is not available in this release; only scoped tokens work.
    oauthAvailable: false,
  };
});
export const POST = api({ auth: "user", body: z.unknown() }, async ({ body, actor, param }) =>
  createMcpClient(actor, await param("ws"), body),
);
