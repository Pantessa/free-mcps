// MCP endpoint on a CLEAN path: `/mcp` (Streamable HTTP) and `/sse`.
import { createCleanMcpHandler } from "@yeetful/mcp-kit";
import { registerBasenamesTools } from "@/lib/tools";

const handler = createCleanMcpHandler((server) => {
  registerBasenamesTools(server);
});

export { handler as GET, handler as POST, handler as DELETE };
