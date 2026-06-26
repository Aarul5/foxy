// Standalone stdio MCP server, spawned by `claude -p --mcp-config`. Runs under
// plain node (NOT Electron); imports NO native modules — data comes over HTTP.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { TOOL_DEFS, callTool, ToolCtx } from "./tools";

async function main() {
  const port = process.env.FOXY_HTTP_PORT;
  const token = process.env.FOXY_VOICE_TOKEN;
  if (!port || !token) {
    console.error("FOXY_HTTP_PORT and FOXY_VOICE_TOKEN required");
    process.exit(1);
  }

  const ctx: ToolCtx = {
    baseUrl: `http://127.0.0.1:${port}`,
    token,
    fetchFn: fetch,
  };

  const server = new McpServer({ name: "foxy", version: "1.0.0" });

  for (const def of TOOL_DEFS) {
    const inputSchema: Record<string, z.ZodTypeAny> =
      def.name === "meetings_upcoming" ? { hours: z.number().optional() } : {};
    server.registerTool(
      def.name,
      { description: def.description, inputSchema },
      async (args: any) => ({
        content: [{ type: "text", text: await callTool(def.name, args, ctx) }],
      }),
    );
  }

  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
