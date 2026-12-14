/**
 * An upstream MCP server for the tests, built with the official SDK (stateful Streamable HTTP), so the gateway is
 * tested against the same protocol code that real servers use. It records the method, the authorization header and
 * the `x-switchboard-*` headers of each JSON-RPC message.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";

export interface FakeUpstream {
  url: string;
  calls: { method: string; authorization: string | null; sessionId: string | null; params: unknown; switchboard: Record<string, string> }[];
  /** Forget every session, as an upstream that restarted. */
  dropSessions(): void;
  stop(): void;
}

const TOOLS: Tool[] = [
  { name: "search", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } },
  { name: "comment", inputSchema: { type: "object" }, annotations: { destructiveHint: false } },
  { name: "delete_repo", inputSchema: { type: "object" } },
];

export function fakeUpstream(options: { sse?: boolean } = {}): FakeUpstream {
  const calls: FakeUpstream["calls"] = [];
  let transports = new Map<string, WebStandardStreamableHTTPServerTransport>();

  async function open(): Promise<WebStandardStreamableHTTPServerTransport> {
    const server = new Server({ name: "fake", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
    server.setRequestHandler(CallToolRequestSchema, async (request) => ({
      content: [{ type: "text", text: `called ${request.params.name} ${JSON.stringify(request.params.arguments ?? {})}` }],
    }));
    const transport: WebStandardStreamableHTTPServerTransport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
      enableJsonResponse: !options.sse,
      onsessioninitialized: (id) => {
        transports.set(id, transport);
      },
    });
    await server.connect(transport);
    return transport;
  }

  const http = Bun.serve({
    port: 0,
    async fetch(request) {
      if (request.method !== "POST") return new Response(null, { status: 405 });
      const body = (await request.json()) as { method?: string; params?: unknown };
      const sessionId = request.headers.get("mcp-session-id");
      const switchboard: Record<string, string> = {};
      request.headers.forEach((value, name) => {
        if (name.toLowerCase().startsWith("x-switchboard-")) switchboard[name.toLowerCase()] = value;
      });
      calls.push({ method: body.method ?? "", authorization: request.headers.get("authorization"), sessionId, params: body.params, switchboard });
      let transport = sessionId ? transports.get(sessionId) : undefined;
      if (!transport) {
        if (sessionId) return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32001, message: "Session not found" } }, { status: 404 });
        transport = await open();
      }
      return transport.handleRequest(request, { parsedBody: body });
    },
  });
  return {
    url: `http://localhost:${http.port}/mcp`,
    calls,
    dropSessions: () => {
      transports = new Map();
    },
    stop: () => http.stop(true),
  };
}
