/**
 * A client of one upstream MCP server, built on the official MCP SDK (`Client` and the Streamable HTTP client
 * transport). The SDK does the protocol: version negotiation, JSON and SSE answers, the MCP session, and the types.
 * This file adds what the gateway needs around it: the credential headers of the person, one connected client for
 * each person (a new one when the credential changes), a timeout, and one reconnect when the upstream drops the
 * session. An upstream with `callerHeaders` gets one connected client for each person and set of caller facts (the
 * facts are headers of the connection, so each request carries the facts of its own caller).
 */
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import pkg from "../package.json" with { type: "json" };
import type { UpstreamConfig } from "./config.ts";

export type UpstreamTool = Tool;
export type ToolResult = CallToolResult;
export type Fetch = (input: string | URL, init?: RequestInit) => Promise<Response>;
/** The address and the fetch for one owner, in place of the upstream URL (an MCP host in a sandbox, hosts.ts). */
export type Route = (owner: string) => { url: URL; fetch: Fetch };

export class UpstreamError extends Error {
  constructor(readonly upstream: string, message: string) {
    super(message);
  }
}

interface Connection {
  owner: string;
  /** A hash of the credential headers: a new credential needs a new connection. */
  key: string;
  client: Promise<Client>;
}

export class UpstreamClient {
  private readonly connections = new Map<string, Connection>();

  constructor(
    readonly config: UpstreamConfig,
    private readonly fetchImpl?: Fetch,
    private readonly route?: Route,
  ) {}

  /**
   * `facts`: the caller-fact headers (`x-switchboard-*`) for an upstream that opted in, else empty. They are part of
   * the connection's identity, not only of its headers: two callers of one owner with other facts never share a
   * connection.
   */
  async listTools(owner: string, headers: Record<string, string>, facts: Record<string, string> = {}): Promise<UpstreamTool[]> {
    return this.run(owner, headers, facts, async (client) => {
      const tools: UpstreamTool[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const result = await client.listTools(cursor ? { cursor } : {}, { timeout: this.config.timeoutMs });
        tools.push(...result.tools);
        if (!result.nextCursor) break;
        cursor = result.nextCursor;
      }
      return tools;
    });
  }

  async callTool(owner: string, headers: Record<string, string>, name: string, args: Record<string, unknown>, facts: Record<string, string> = {}): Promise<ToolResult> {
    return this.run(owner, headers, facts, async (client) => {
      const result = await client.callTool({ name, arguments: args }, undefined, { timeout: this.config.timeoutMs });
      return result as ToolResult;
    });
  }

  /** Close the connections of this owner, for example when the credential is removed. */
  async forget(owner: string): Promise<void> {
    const sessions = [...this.connections].filter(([, connection]) => connection.owner === owner).map(([session]) => session);
    await Promise.all(sessions.map((session) => this.drop(session)));
  }

  /** Close every connection (the upstream left the configuration or changed). */
  async close(): Promise<void> {
    await Promise.all([...this.connections.keys()].map((session) => this.drop(session)));
  }

  private async drop(session: string): Promise<void> {
    const connection = this.connections.get(session);
    this.connections.delete(session);
    if (connection) await connection.client.then((client) => client.close()).catch(() => {});
  }

  /** Run on the person's connection; when it fails for a reason of the connection, open a new one and try once more. */
  private async run<T>(owner: string, headers: Record<string, string>, facts: Record<string, string>, work: (client: Client) => Promise<T>): Promise<T> {
    const entries = Object.entries(facts).sort();
    const session = entries.length > 0 ? `${owner}\u0000${JSON.stringify(entries)}` : owner;
    for (let attempt = 0; ; attempt++) {
      const client = await this.client(session, owner, { ...headers, ...facts });
      try {
        return await work(client);
      } catch (error) {
        if (attempt === 0 && reconnectable(error)) {
          await this.drop(session);
          continue;
        }
        throw this.wrap(error);
      }
    }
  }

  private client(session: string, owner: string, headers: Record<string, string>): Promise<Client> {
    const key = createHash("sha256").update(JSON.stringify(Object.entries(headers).sort())).digest("hex");
    const current = this.connections.get(session);
    if (current && current.key === key) return current.client;
    if (current) void this.drop(session);
    const client = this.connect(owner, headers);
    const connection = { owner, key, client };
    this.connections.set(session, connection);
    client.catch(() => {
      if (this.connections.get(session) === connection) this.connections.delete(session);
    });
    return client;
  }

  private async connect(owner: string, headers: Record<string, string>): Promise<Client> {
    const client = new Client({ name: "switchboard", version: pkg.version });
    try {
      const routed = this.route?.(owner);
      const fetchImpl = routed?.fetch ?? this.fetchImpl;
      const transport = new StreamableHTTPClientTransport(routed?.url ?? new URL(this.config.url), {
        requestInit: { headers, redirect: "manual" },
        ...(fetchImpl ? { fetch: fetchImpl } : {}),
      });
      await client.connect(transport, { timeout: this.config.timeoutMs });
    } catch (error) {
      await client.close().catch(() => {});
      throw this.wrap(error);
    }
    return client;
  }

  private wrap(error: unknown): UpstreamError {
    if (error instanceof UpstreamError) return error;
    const message = error instanceof Error ? error.message : "unknown error";
    // Keep the message short and free of addresses or headers.
    return new UpstreamError(this.config.name, message.split("\n")[0]!.slice(0, 200));
  }
}

/** A failure of the connection (a dropped session, a closed stream), not of the request itself. */
function reconnectable(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as { code?: unknown }).code;
  if (code === 404) return true;
  return /session|connection closed|not connected/i.test(error.message);
}
