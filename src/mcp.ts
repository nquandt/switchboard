/**
 * The MCP endpoint of the gateway, the same for every interface, built on the official MCP SDK (`Server` and the
 * Web Standard Streamable HTTP server transport) in its stateless mode: no MCP session and JSON answers, so any
 * replica (or a replica that just woke up) can serve any request. The SDK does the protocol: version negotiation,
 * `initialize`, `ping`, notifications, the JSON-RPC errors and the types. This file adds the caller check before
 * the SDK sees the request, and the two handlers that call the gateway.
 *
 * A 401 carries `WWW-Authenticate` with the protected resource metadata (RFC 9728) when it is configured, so that a
 * harness can find the Entra sign-in by itself (MCP authorization).
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { AuthError, type Authenticators, type Caller } from "./auth.ts";
import { toolError, type Gateway, type GatewayTool } from "./gateway.ts";
import { CALL_TOOL, META_TOOLS, SEARCH_TOOL, loadPatterns, loadedTools, searchLimit, searchTools } from "./toolbox.ts";
import { limitsText } from "./policy.ts";

const MAX_BODY_BYTES = 1024 * 1024;
const INSTRUCTIONS =
  "Tools are named <server>__<tool>. Your tool list has only some of the tools of the gateway: " +
  `use ${SEARCH_TOOL} to find the other tools, and ${CALL_TOOL} to call one. ` +
  "A gateway error is a tool result with structuredContent {code, message}.";

export interface McpHandlerOptions {
  auth: Authenticators;
  gateway: Gateway;
  version: string;
  /** The address of the protected resource metadata, for the `WWW-Authenticate` header of a 401. */
  resourceMetadataUrl?: string;
  /** The public address of switchboard: the base of the connect link in a `credential_missing` result. */
  appUrl?: string;
}

export function mcpHandler(options: McpHandlerOptions): (request: Request, profile: string | null) => Promise<Response> {
  return async (request, profile) => {
    if (request.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
    let caller: Caller;
    try {
      caller = await options.auth.authenticate(request, profile);
    } catch (error) {
      if (!(error instanceof AuthError)) throw error;
      const headers: Record<string, string> = {};
      if (error.status === 401 && options.resourceMetadataUrl) {
        headers["www-authenticate"] = `Bearer resource_metadata="${options.resourceMetadataUrl}"`;
      }
      if (error.refusal) {
        options.gateway.recordRefusal(error.refusal);
        return Response.json({ error: error.message, reason: error.refusal.reason }, { status: error.status, headers });
      }
      return Response.json({ error: error.message }, { status: error.status, headers });
    }
    const length = Number(request.headers.get("content-length") ?? "0");
    if (length > MAX_BODY_BYTES) return Response.json({ error: "the body is too large" }, { status: 413 });
    const text = await request.text();
    if (text.length > MAX_BODY_BYTES) return Response.json({ error: "the body is too large" }, { status: 413 });
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      return Response.json({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } }, { status: 400 });
    }

    // Stateless: one server and one transport for each request, for this caller only.
    const server = serverFor(caller, loadPatterns(new URL(request.url)), options);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    try {
      return await transport.handleRequest(request, { parsedBody: body });
    } finally {
      await server.close();
    }
  };
}

function withTier({ tier, limits, ...tool }: GatewayTool) {
  const text = limits ? limitsText(limits) : null;
  return {
    ...tool,
    ...(text ? { description: tool.description ? `${tool.description}

${text}` : text } : {}),
    _meta: { ...tool._meta, "switchboard/tier": tier },
  };
}

/** The tools/list of the toolbox: the tools of the `load` patterns, then the meta-tools. See toolbox.ts. */
function serverFor(caller: Caller, patterns: string[], options: McpHandlerOptions): Server {
  const server = new Server(
    { name: "switchboard", version: options.version },
    { capabilities: { tools: { listChanged: false } }, instructions: INSTRUCTIONS },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const loaded = patterns.length > 0 ? loadedTools(await options.gateway.listTools(caller), patterns) : [];
    return { tools: [...loaded.map(withTier), ...META_TOOLS] };
  });
  const callOptions = options.appUrl ? { appUrl: options.appUrl } : {};
  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const args = request.params.arguments ?? {};
    if (request.params.name === SEARCH_TOOL) {
      const query = typeof args.query === "string" ? args.query : "";
      const found = searchTools(await options.gateway.listTools(caller), query, searchLimit(args.limit)).map(withTier);
      const text = found.length === 0 ? `No tool matches "${query}".` : JSON.stringify(found);
      return { content: [{ type: "text", text }], structuredContent: { tools: found } };
    }
    if (request.params.name === CALL_TOOL) {
      if (typeof args.name !== "string" || args.name === SEARCH_TOOL || args.name === CALL_TOOL) {
        return toolError("invalid_arguments", `${CALL_TOOL} needs the name of a tool that ${SEARCH_TOOL} found.`);
      }
      const toolArgs = args.arguments;
      if (toolArgs !== undefined && (typeof toolArgs !== "object" || toolArgs === null || Array.isArray(toolArgs))) {
        return toolError("invalid_arguments", `The arguments of ${CALL_TOOL} must be an object.`);
      }
      return options.gateway.callTool(caller, args.name, (toolArgs as Record<string, unknown> | undefined) ?? {}, callOptions);
    }
    return options.gateway.callTool(caller, request.params.name, args, callOptions);
  });
  return server;
}
