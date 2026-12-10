/**
 * The HTTP side of the adapter (docs/adapter.md): stateless Streamable HTTP on `/mcp/<params>`, one stdio child for
 * each credential. Two requests share a child only when they have the same token and the same path parameters.
 *
 * - The key of a child is sha256(token, parameters). The adapter never keeps a token in a log or in a file.
 * - A child with no request for `idleSeconds` stops. A new token of the same subject (the `oid` or `sub` claim of a
 *   JWT, not verified: it is not used for access) retires the older child of that subject when it has no request.
 * - At `maxChildren`, the adapter stops the child that was not used for the longest time and has no request. When all
 *   children have requests, the answer is 503.
 * - When the adapter runs as root, each child runs as its own user (`uidBase + slot`) with its own empty HOME.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { chownSync, mkdirSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { Child, type JsonRpcId, type JsonRpcMessage } from "./child.ts";
import { fill, pathParams, type AdapterSpec } from "./spec.ts";

export const MAX_BODY_BYTES = 4 * 1024 * 1024;

export interface AdapterOptions {
  /** When set, each request must have this value in the header `x-mcp-adapter-key`. */
  key?: string;
  /** The folder for the HOME folders of the children. */
  homeRoot: string;
  /** When the adapter runs as root: the user id of the first child slot. */
  uidBase?: number;
  /** Values of the adapter environment that the children get (PATH, LANG). */
  baseEnv: Record<string, string>;
  log: (line: string) => void;
}

interface Entry {
  id: string;
  child: Child;
  subject: string | null;
  slot: number;
  retired: boolean;
}

/** The `oid` or `sub` claim of a JWT and the parameters, or null. The signature is not checked. */
export function tokenSubject(token: string | null, values: Record<string, string>): string | null {
  if (!token) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
    const subject = typeof claims.oid === "string" ? claims.oid : typeof claims.sub === "string" ? claims.sub : null;
    return subject === null ? null : `${subject}\u0000${JSON.stringify(values)}`;
  } catch {
    return null;
  }
}

function sha256(text: string): Buffer {
  return createHash("sha256").update(text).digest();
}

function sameKey(expected: string, given: string | undefined): boolean {
  return given !== undefined && timingSafeEqual(sha256(expected), sha256(given));
}

function send(response: ServerResponse, status: number, body?: unknown, headers: Record<string, string> = {}): void {
  if (body === undefined) {
    response.writeHead(status, headers).end();
    return;
  }
  response.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
}

function rpcError(id: JsonRpcId | null, code: number, message: string): JsonRpcMessage {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

function readBody(request: IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    request.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        resolve(null);
        request.destroy();
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    request.on("error", reject);
  });
}

export class Adapter {
  private readonly spec: AdapterSpec;
  private readonly options: AdapterOptions;
  private readonly children = new Map<string, Entry>();
  private readonly freeSlots: number[];
  private readonly sweeper: ReturnType<typeof setInterval>;
  private started = 0;
  readonly server: Server;

  constructor(spec: AdapterSpec, options: AdapterOptions) {
    this.spec = spec;
    this.options = options;
    // Other users (the children) may pass through the folder, but not list it.
    mkdirSync(options.homeRoot, { recursive: true, mode: 0o711 });
    this.freeSlots = Array.from({ length: spec.maxChildren }, (_, index) => spec.maxChildren - 1 - index);
    this.server = createServer((request, response) => {
      this.handle(request, response).catch((error: unknown) => {
        options.log(`request failed: ${error instanceof Error ? error.message : String(error)}`);
        if (!response.headersSent) send(response, 500, { error: "internal error" });
        else response.end();
      });
    });
    this.sweeper = setInterval(() => this.sweep(), Math.min(30, spec.idleSeconds) * 1000);
    this.sweeper.unref();
  }

  /** The number of running children. */
  get size(): number {
    return this.children.size;
  }

  /** The process ids of the running children (for tests and `/healthz`). */
  pids(): number[] {
    return [...this.children.values()].flatMap((entry) => (entry.child.pid === undefined ? [] : [entry.child.pid]));
  }

  listen(port: number, host: string): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(port, host, () => {
        const address = this.server.address();
        resolve(typeof address === "object" && address ? address.port : port);
      });
    });
  }

  /** Stop the server and all children. */
  async close(): Promise<void> {
    clearInterval(this.sweeper);
    for (const entry of [...this.children.values()]) this.remove(entry);
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** Stop idle children and retired children that have no request. */
  sweep(now = Date.now()): void {
    for (const entry of [...this.children.values()]) {
      if (entry.child.busy > 0) continue;
      if (entry.retired || now - entry.child.lastUsed >= this.spec.idleSeconds * 1000) {
        this.options.log(`child ${entry.id}: ${entry.retired ? "retired" : "idle"}, stop`);
        this.remove(entry);
      }
    }
  }

  private remove(entry: Entry): void {
    if (this.children.get(entry.id) !== entry) return;
    this.children.delete(entry.id);
    entry.child.close();
    this.freeSlots.push(entry.slot);
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = new URL(request.url ?? "/", "http://adapter");
    if (url.pathname === "/healthz") {
      send(response, 200, { ok: true, children: this.children.size });
      return;
    }
    const target = pathParams(this.spec, url.pathname);
    if ("error" in target) {
      send(response, target.status, { error: target.error });
      return;
    }
    if (this.options.key !== undefined && !sameKey(this.options.key, request.headers["x-mcp-adapter-key"] as string | undefined)) {
      send(response, 401, { error: "the adapter key is not correct" });
      return;
    }
    if (request.method !== "POST") {
      // Stateless: no stream for server messages (GET) and no session to end (DELETE).
      send(response, 405, { error: "use POST" }, { allow: "POST" });
      return;
    }
    const authorization = request.headers.authorization ?? "";
    const bearer = /^Bearer\s+(\S+)\s*$/i.exec(authorization)?.[1] ?? null;
    if (this.spec.token === "required" && !bearer) {
      send(response, 401, { error: "a bearer token is necessary" }, { "www-authenticate": "Bearer" });
      return;
    }
    const token = this.spec.token === "required" ? bearer : null;
    const text = await readBody(request);
    if (text === null) {
      send(response, 413, { error: `the body is more than ${MAX_BODY_BYTES} bytes` });
      return;
    }
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      send(response, 400, rpcError(null, -32700, "the body is not JSON"));
      return;
    }
    const batch = Array.isArray(body);
    const messages = (batch ? body : [body]) as unknown[];
    if (messages.length === 0) {
      send(response, 400, rpcError(null, -32600, "an empty batch"));
      return;
    }
    const answers: Array<Promise<JsonRpcMessage>> = [];
    for (const raw of messages) {
      const message = raw as JsonRpcMessage | null;
      if (typeof message !== "object" || message === null || message.jsonrpc !== "2.0") {
        answers.push(Promise.resolve(rpcError(null, -32600, "not a JSON-RPC 2.0 message")));
        continue;
      }
      // Answers of the caller and notifications: the child gets none of them (see docs/adapter.md).
      if (typeof message.method !== "string" || message.id === undefined || message.id === null) continue;
      answers.push(this.call(message.id, message.method, message.params, token, target.values));
    }
    if (answers.length === 0) {
      send(response, 202);
      return;
    }
    const results = await Promise.all(answers);
    send(response, 200, batch ? results : results[0]);
  }

  private async call(id: JsonRpcId, method: string, params: unknown, token: string | null, values: Record<string, string>): Promise<JsonRpcMessage> {
    if (method === "ping") return { jsonrpc: "2.0", id, result: {} };
    const entry = this.child(token, values);
    if ("error" in entry) return rpcError(id, -32000, entry.error);
    try {
      if (method === "initialize") return { jsonrpc: "2.0", id, result: await entry.child.start() };
      const answer = await entry.child.request(method, params);
      return answer.error ? { jsonrpc: "2.0", id, error: answer.error } : { jsonrpc: "2.0", id, result: answer.result };
    } catch (error) {
      this.remove(entry);
      return rpcError(id, -32603, error instanceof Error ? error.message : String(error));
    }
  }

  /** The child of this token and these parameters; start one when there is none. */
  private child(token: string | null, values: Record<string, string>): Entry | { error: string } {
    const id = sha256(`${token ?? ""}\u0000${JSON.stringify(values)}`).toString("hex").slice(0, 16);
    const found = this.children.get(id);
    if (found && found.child.alive) {
      found.child.lastUsed = Date.now();
      return found;
    }
    if (found) this.remove(found);
    const subject = tokenSubject(token, values);
    if (subject !== null) {
      for (const other of this.children.values()) if (other.subject === subject) other.retired = true;
      this.sweep();
    }
    if (this.children.size >= this.spec.maxChildren) {
      const idle = [...this.children.values()].filter((entry) => entry.child.busy === 0).sort((a, b) => a.child.lastUsed - b.child.lastUsed)[0];
      if (!idle) return { error: `the adapter runs ${this.spec.maxChildren} MCP servers that all have requests; try again later` };
      this.options.log(`child ${idle.id}: the oldest idle child, stop for a new one`);
      this.remove(idle);
    }
    const slot = this.freeSlots.pop()!;
    // A new folder for each child: the process of the last child of this slot can still run for some time.
    const home = join(this.options.homeRoot, `${slot}-${++this.started}`);
    const uid = this.options.uidBase === undefined ? undefined : this.options.uidBase + slot;
    mkdirSync(home, { recursive: true, mode: 0o700 });
    if (uid !== undefined) chownSync(home, uid, uid);
    const env: Record<string, string> = { ...this.options.baseEnv, HOME: home };
    for (const [name, value] of Object.entries(this.spec.env)) env[name] = fill(value, token, values);
    const entry: Entry = { id, subject, slot, retired: false, child: undefined as unknown as Child };
    entry.child = new Child({
      command: this.spec.command,
      args: this.spec.args.map((arg) => fill(arg, token, values)),
      env,
      cwd: home,
      ...(uid !== undefined ? { uid, gid: uid } : {}),
      startTimeoutMs: this.spec.startTimeoutSeconds * 1000,
      requestTimeoutMs: this.spec.requestTimeoutSeconds * 1000,
      log: (line) => this.options.log(`child ${id}: ${line}`),
      onExit: () => {
        this.remove(entry);
        try {
          rmSync(home, { recursive: true, force: true, maxRetries: 3 });
        } catch (error) {
          this.options.log(`child ${id}: cannot remove its HOME: ${error instanceof Error ? error.message : String(error)}`);
        }
      },
    });
    this.children.set(id, entry);
    this.options.log(`child ${id}: start (slot ${slot}${uid !== undefined ? `, uid ${uid}` : ""})`);
    return entry;
  }
}
