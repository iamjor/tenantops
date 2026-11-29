import { handleMcp } from "@/server/mcp/server";

/** MCP Streamable HTTP endpoint. Bearer-token authenticated; no cookies are used. */
async function handler(req: Request, ctx: { params: Promise<{ ws: string }> }) {
  const { ws } = await ctx.params;
  const res = await handleMcp(req, ws);
  res.headers.set("Cache-Control", "no-store");
  return res;
}

export { handler as GET, handler as POST, handler as DELETE };
