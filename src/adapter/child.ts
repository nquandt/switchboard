/**
 * One stdio MCP server process of the adapter. The adapter sends `initialize` once when the child starts and keeps
 * the answer; the HTTP callers get that answer for their own `initialize`. Each request of a caller gets a new id on
 * the child, so two callers can use the same id. A request from the child (sampling, roots, elicitation) gets the error
 * "method not found": a stateless HTTP caller cannot answer it. `ping` gets an empty answer.
 *
 * Stdio framing: one JSON-RPC message on each line, as the MCP stdio transport specifies.
 */
import { spawn, type ChildProcess } from "node:child_process";

export type JsonRpcId = string | number;
export interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: JsonRpcId | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export const PROTOCOL_VERSION = "2025-06-18";

export interface ChildOptions {
  command: string;
  args: string[];
  env: Record<string, string>;
  /** Run as this user and group (the adapter must run as root). */
  uid?: number;
  gid?: number;
  cwd?: string;
  startTimeoutMs: number;
  requestTimeoutMs: number;
  /** A line of the child's stderr, or an event of the adapter. Never a token. */
  log: (line: string) => void;
  /** The process stopped (each child calls it one time). */
  onExit?: () => void;
}

interface Pending {
  resolve: (message: JsonRpcMessage) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class ChildError extends Error {}

export class Child {
  private readonly options: ChildOptions;
  private process: ChildProcess | null = null;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  private buffer = "";
  private exited = false;
  private initialize: Promise<unknown> | null = null;
  lastUsed = Date.now();

  constructor(options: ChildOptions) {
    this.options = options;
  }

  /** The number of requests that wait for an answer. */
  get busy(): number {
    return this.pending.size;
  }

  get alive(): boolean {
    return !this.exited;
  }

  get pid(): number | undefined {
    return this.process?.pid;
  }

  /** Start the process and send `initialize`. The result is the child's answer (its `result`). */
  start(): Promise<unknown> {
    this.initialize ??= this.begin();
    return this.initialize;
  }

  private async begin(): Promise<unknown> {
    const child = spawn(this.options.command, this.options.args, {
      env: this.options.env,
      stdio: ["pipe", "pipe", "pipe"],
      ...(this.options.uid !== undefined ? { uid: this.options.uid, gid: this.options.gid ?? this.options.uid } : {}),
      ...(this.options.cwd ? { cwd: this.options.cwd } : {}),
    });
    this.process = child;
    child.stdout!.setEncoding("utf8");
    child.stdout!.on("data", (chunk: string) => this.read(chunk));
    child.stderr!.setEncoding("utf8");
    child.stderr!.on("data", (chunk: string) => {
      for (const line of chunk.split("\n")) if (line.trim()) this.options.log(`stderr: ${line.slice(0, 500)}`);
    });
    child.stdin!.on("error", () => {});
    const exit = new Promise<never>((_resolve, reject) => {
      let failed = false;
      const fail = (reason: string) => {
        if (failed) return;
        failed = true;
        this.exited = true;
        for (const [id, entry] of this.pending) {
          clearTimeout(entry.timer);
          entry.resolve({ jsonrpc: "2.0", id, error: { code: -32603, message: `The MCP server stopped (${reason}).` } });
        }
        this.pending.clear();
        reject(new ChildError(`the MCP server stopped (${reason})`));
        this.options.log(`stopped (${reason})`);
        this.options.onExit?.();
      };
      child.on("error", (error) => fail(error.message));
      child.on("exit", (code, signal) => fail(signal ? `signal ${signal}` : `exit code ${code}`));
    });
    exit.catch(() => {});
    const answer = await Promise.race([
      this.send({ method: "initialize", params: { protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "switchboard-mcp-adapter", version: "1" } } }, this.options.startTimeoutMs),
      exit,
    ]);
    if (answer.error) {
      this.close();
      throw new ChildError(`initialize failed: ${answer.error.message}`);
    }
    this.write({ jsonrpc: "2.0", method: "notifications/initialized" });
    return answer.result;
  }

  /** Send a request to the child and wait for its answer. The answer has the child's id: the caller maps it back. */
  async request(method: string, params: unknown): Promise<JsonRpcMessage> {
    await this.start();
    this.lastUsed = Date.now();
    try {
      return await this.send({ method, params }, this.options.requestTimeoutMs);
    } finally {
      this.lastUsed = Date.now();
    }
  }

  /** Send a notification to the child. */
  notify(method: string, params: unknown): void {
    if (!this.exited) this.write({ jsonrpc: "2.0", method, ...(params !== undefined ? { params } : {}) });
  }

  /** Stop the process. */
  close(): void {
    if (this.exited || !this.process) return;
    this.exited = true;
    this.process.stdin?.end();
    this.process.kill("SIGTERM");
    const process = this.process;
    setTimeout(() => {
      if (process.exitCode === null && process.signalCode === null) process.kill("SIGKILL");
    }, 5000).unref();
  }

  private send(message: { method: string; params?: unknown }, timeoutMs: number): Promise<JsonRpcMessage> {
    const id = this.nextId++;
    if (this.exited) return Promise.resolve({ jsonrpc: "2.0", id, error: { code: -32603, message: "The MCP server stopped." } });
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ jsonrpc: "2.0", id, error: { code: -32001, message: `The MCP server did not answer ${message.method} in ${Math.round(timeoutMs / 1000)} s.` } });
      }, timeoutMs);
      this.pending.set(id, { resolve, timer });
      this.write({ jsonrpc: "2.0", id, method: message.method, ...(message.params !== undefined ? { params: message.params } : {}) });
    });
  }

  private write(message: JsonRpcMessage): void {
    this.process?.stdin?.write(`${JSON.stringify(message)}\n`);
  }

  private read(chunk: string): void {
    this.buffer += chunk;
    let end: number;
    while ((end = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, end).trim();
      this.buffer = this.buffer.slice(end + 1);
      if (line) this.receive(line);
    }
    if (this.buffer.length > 16 * 1024 * 1024) {
      this.options.log("a line of more than 16 MB: the adapter stops the server");
      this.close();
    }
  }

  private receive(line: string): void {
    let message: JsonRpcMessage;
    try {
      message = JSON.parse(line) as JsonRpcMessage;
    } catch {
      this.options.log(`stdout (not JSON): ${line.slice(0, 200)}`);
      return;
    }
    if (typeof message !== "object" || message === null) return;
    if (message.method !== undefined) {
      // A request or a notification of the server.
      if (message.id === undefined || message.id === null) return;
      if (message.method === "ping") this.write({ jsonrpc: "2.0", id: message.id, result: {} });
      else this.write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `${message.method} is not supported by the adapter.` } });
      return;
    }
    if (typeof message.id !== "number") return;
    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    clearTimeout(entry.timer);
    entry.resolve(message);
  }
}
