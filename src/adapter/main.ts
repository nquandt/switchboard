/**
 * Start the MCP adapter (docs/adapter.md). Environment:
 * - MCP_ADAPTER_SPEC (JSON) or MCP_ADAPTER_SPEC_FILE (default /etc/mcp-adapter/spec.json): the spec.
 * - MCP_HOST (default 127.0.0.1), MCP_PORT (default 8090).
 * - MCP_ADAPTER_KEY: when set, each request must send it in the header x-mcp-adapter-key.
 * - MCP_ADAPTER_HOME (default /tmp/mcp-adapter): the HOME folders of the children.
 * - MCP_ADAPTER_UID_BASE (default 20000): when the adapter runs as root, child slot n runs as user base + n.
 *
 * No dependencies: `node src/adapter/main.ts` runs it with Node's type stripping.
 */
import { readFileSync } from "node:fs";
import { Adapter } from "./server.ts";
import { parseSpec, SpecError } from "./spec.ts";

function log(line: string): void {
  process.stderr.write(`${new Date().toISOString()} mcp-adapter: ${line}\n`);
}

function number(name: string, fallback: number): number {
  const text = process.env[name];
  if (text === undefined || text === "") return fallback;
  const value = Number(text);
  if (!Number.isInteger(value) || value < 0) throw new SpecError(`${name}: an integer`);
  return value;
}

try {
  const file = process.env.MCP_ADAPTER_SPEC_FILE || "/etc/mcp-adapter/spec.json";
  const spec = parseSpec(JSON.parse(process.env.MCP_ADAPTER_SPEC || readFileSync(file, "utf8")));
  const root = typeof process.getuid === "function" && process.getuid() === 0;
  const baseEnv: Record<string, string> = {};
  for (const name of ["PATH", "LANG", "LC_ALL", "TZ", "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"]) {
    const value = process.env[name];
    if (value) baseEnv[name] = value;
  }
  const adapter = new Adapter(spec, {
    ...(process.env.MCP_ADAPTER_KEY ? { key: process.env.MCP_ADAPTER_KEY } : {}),
    homeRoot: process.env.MCP_ADAPTER_HOME || "/tmp/mcp-adapter",
    ...(root ? { uidBase: number("MCP_ADAPTER_UID_BASE", 20_000) } : {}),
    baseEnv,
    log,
  });
  const host = process.env.MCP_HOST || "127.0.0.1";
  const port = await adapter.listen(number("MCP_PORT", 8090), host);
  log(`listening on ${host}:${port}, ${spec.command}, at most ${spec.maxChildren} children${root ? ", a user for each child" : ""}`);
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.once(signal, () => {
      log(`${signal}: stop`);
      void adapter.close().then(() => process.exit(0));
    });
  }
} catch (error) {
  log(`cannot start: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
