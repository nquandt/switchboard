/**
 * A stdio MCP server for the adapter tests, built with the official SDK. The tool `whoami` gives the token of the
 * environment, the arguments and the process id; the tool `hang` says "hang: started" on stderr and never answers.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const server = new Server({ name: "fake-stdio", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    { name: "whoami", inputSchema: { type: "object" } },
    { name: "hang", inputSchema: { type: "object" } },
  ],
}));
server.setRequestHandler(CallToolRequestSchema, async (request) => {
  if (request.params.name === "hang") {
    console.error("hang: started");
    await new Promise(() => {});
  }
  const text = JSON.stringify({ token: process.env.FAKE_TOKEN ?? null, args: process.argv.slice(2), pid: process.pid, home: process.env.HOME ?? null, secret: process.env.MCP_ADAPTER_KEY ?? null });
  return { content: [{ type: "text", text }] };
});
await server.connect(new StdioServerTransport());
