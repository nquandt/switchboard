import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Adapter, tokenSubject } from "../src/adapter/server.ts";
import { parseSpec, pathParams, SpecError } from "../src/adapter/spec.ts";

const FIXTURE = join(import.meta.dir, "fake-stdio-server.ts");
const adapters: Adapter[] = [];

/**
 * An adapter on a free port. `logged(text)` resolves when the adapter logs a line with `text` (or at once if it did):
 * a child's stderr line comes as "child <id>: stderr: <line>", its end as "child <id>: stopped (<reason>)".
 */
async function start(spec: Record<string, unknown> = {}, key?: string): Promise<{ adapter: Adapter; base: string; logged: (text: string) => Promise<void> }> {
  const logs: string[] = [];
  const watchers: { text: string; resolve: () => void }[] = [];
  const log = (line: string) => {
    logs.push(line);
    for (const watcher of watchers.filter((w) => line.includes(w.text))) {
      watchers.splice(watchers.indexOf(watcher), 1);
      watcher.resolve();
    }
  };
  const logged = (text: string) =>
    logs.some((line) => line.includes(text)) ? Promise.resolve() : new Promise<void>((resolve) => watchers.push({ text, resolve }));
  const adapter = new Adapter(
    parseSpec({
      command: process.execPath,
      args: [FIXTURE, "{{param.organization}}"],
      env: { FAKE_TOKEN: "{{token}}" },
      params: [{ name: "organization", pattern: "[a-z]+" }],
      ...spec,
    }),
    { homeRoot: mkdtempSync(join(tmpdir(), "mcp-adapter-")), baseEnv: { PATH: process.env.PATH ?? "" }, log, ...(key ? { key } : {}) },
  );
  adapters.push(adapter);
  const port = await adapter.listen(0, "127.0.0.1");
  return { adapter, base: `http://127.0.0.1:${port}`, logged };
}

async function whoami(url: string, token: string, tool = "whoami", args: Record<string, unknown> = {}): Promise<{ token: string; args: string[]; pid: number; home: string; secret: string | null }> {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${token}`, "x-mcp-adapter-key": "k" } } }));
  try {
    const result = await client.callTool({ name: tool, arguments: args });
    return JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
  } finally {
    await client.close();
  }
}

function jwt(claims: Record<string, unknown>): string {
  return ["e30", Buffer.from(JSON.stringify(claims)).toString("base64url"), "sig"].join(".");
}

afterEach(async () => {
  for (const adapter of adapters.splice(0)) await adapter.close();
});

describe("adapter spec", () => {
  test("defaults and templates", () => {
    const spec = parseSpec({ command: "node", args: ["{{param.org}}"], env: { T: "{{token}}" }, params: [{ name: "org", pattern: "[a-z]+" }] });
    expect(spec.token).toBe("required");
    expect(spec.idleSeconds).toBe(600);
    expect(pathParams(spec, "/mcp/acme")).toEqual({ values: { org: "acme" } });
    expect(pathParams(spec, "/mcp/Acme")).toEqual({ status: 400, error: "org is not valid" });
    expect(pathParams(spec, "/mcp")).toEqual({ status: 404, error: "use the path /mcp/<org>" });
  });

  test("refuses a token in args, unknown templates and unknown keys", () => {
    expect(() => parseSpec({ command: "x", args: ["--token={{token}}"] })).toThrow(SpecError);
    expect(() => parseSpec({ command: "x", args: ["{{param.org}}"] })).toThrow("unknown template");
    expect(() => parseSpec({ command: "x", env: { T: "{{token}}" }, token: "none" })).toThrow(SpecError);
    expect(() => parseSpec({ command: "x", image: "y" })).toThrow("unknown image");
  });

  test("the spec of the Azure DevOps image", () => {
    const spec = parseSpec(JSON.parse(readFileSync(join(import.meta.dir, "..", "images", "azure-devops-mcp", "spec.json"), "utf8")));
    expect(spec.env.ADO_MCP_AUTH_TOKEN).toBe("{{token}}");
    expect(pathParams(spec, "/mcp/nquandt")).toEqual({ values: { organization: "nquandt" } });
    expect(pathParams(spec, "/mcp/-bad")).toEqual({ status: 400, error: "organization is not valid" });
  });

  test("the subject of a JWT, without a check of the signature", () => {
    expect(tokenSubject(jwt({ oid: "o1", sub: "s1" }), { a: "b" })).toBe(`o1\u0000{"a":"b"}`);
    expect(tokenSubject(jwt({ sub: "s1" }), {})).toBe("s1\u0000{}");
    expect(tokenSubject("opaque", {})).toBeNull();
  });
});

describe("adapter", () => {
  test("one child for each token, shared by requests with the same token", async () => {
    const { adapter, base } = await start({}, "k");
    const first = await whoami(`${base}/mcp/acme`, "token-a");
    expect(first.token).toBe("token-a");
    expect(first.args).toEqual(["acme"]);
    expect(first.secret).toBeNull();
    const again = await whoami(`${base}/mcp/acme`, "token-a");
    expect(again.pid).toBe(first.pid);
    const other = await whoami(`${base}/mcp/acme`, "token-b");
    expect(other.token).toBe("token-b");
    expect(other.pid).not.toBe(first.pid);
    expect(other.home).not.toBe(first.home);
    const org = await whoami(`${base}/mcp/other`, "token-a");
    expect(org.pid).not.toBe(first.pid);
    expect(adapter.size).toBe(3);
  }, 30_000);

  test("checks the key, the token, the path and the method", async () => {
    const { base } = await start({}, "k");
    const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
    const post = (path: string, headers: Record<string, string>) => fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: init });
    expect((await post("/mcp/acme", { authorization: "Bearer t" })).status).toBe(401);
    expect((await post("/mcp/acme", { "x-mcp-adapter-key": "k" })).status).toBe(401);
    expect((await post("/mcp/ACME", { "x-mcp-adapter-key": "k", authorization: "Bearer t" })).status).toBe(400);
    expect((await post("/mcp", { "x-mcp-adapter-key": "k", authorization: "Bearer t" })).status).toBe(404);
    const ok = await post("/mcp/acme", { "x-mcp-adapter-key": "k", authorization: "Bearer t" });
    expect(await ok.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    expect((await fetch(`${base}/mcp/acme`, { headers: { "x-mcp-adapter-key": "k" } })).status).toBe(405);
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
  });

  test("a batch, and notifications only", async () => {
    const { base } = await start();
    const headers = { "content-type": "application/json", authorization: "Bearer t" };
    const batch = await fetch(`${base}/mcp/acme`, {
      method: "POST",
      headers,
      body: JSON.stringify([{ jsonrpc: "2.0", id: "a", method: "ping" }, { jsonrpc: "2.0", method: "notifications/initialized" }, { jsonrpc: "2.0", id: 7, method: "tools/list" }]),
    });
    const answers = (await batch.json()) as Array<{ id: unknown; result: { tools?: unknown[] } }>;
    expect(answers.map((answer) => answer.id)).toEqual(["a", 7]);
    expect(answers[1]!.result.tools).toHaveLength(2);
    const note = await fetch(`${base}/mcp/acme`, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
    expect(note.status).toBe(202);
  }, 30_000);

  test("stops idle children and the oldest idle child at maxChildren", async () => {
    const { adapter, base } = await start({ maxChildren: 1 });
    const first = await whoami(`${base}/mcp/acme`, "a");
    await whoami(`${base}/mcp/acme`, "b");
    expect(adapter.size).toBe(1);
    expect(adapter.pids()).not.toContain(first.pid);
    adapter.sweep(Date.now() + 601_000);
    expect(adapter.size).toBe(0);
  }, 30_000);

  test("503 when all children have requests", async () => {
    const { adapter, base, logged } = await start({ maxChildren: 1 });
    // The only child has a request that never ends: the adapter sent it before the child said "hang: started".
    const slow = whoami(`${base}/mcp/acme`, "a", "hang").then(
      () => "answered",
      () => "failed",
    );
    await logged("stderr: hang: started");
    const answer = await fetch(`${base}/mcp/acme`, { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer b" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    expect(((await answer.json()) as { error: { message: string } }).error.message).toContain("try again later");
    // A stop of the child ends its request with an error.
    for (const pid of adapter.pids()) process.kill(pid);
    expect(await slow).toBe("failed");
  }, 30_000);

  test("a new token of the same subject retires the old child", async () => {
    const { adapter, base } = await start();
    const old = await whoami(`${base}/mcp/acme`, jwt({ oid: "agent", n: 1 }));
    const fresh = await whoami(`${base}/mcp/acme`, jwt({ oid: "agent", n: 2 }));
    expect(fresh.pid).not.toBe(old.pid);
    expect(adapter.pids()).toEqual([fresh.pid]);
  }, 30_000);

  test("a child that stops is removed, and the next request starts a new one", async () => {
    const { adapter, base, logged } = await start();
    const first = await whoami(`${base}/mcp/acme`, "a");
    process.kill(first.pid);
    // The adapter removes the child in the same turn as it logs that the child stopped.
    await logged("stopped (");
    expect(adapter.size).toBe(0);
    const next = await whoami(`${base}/mcp/acme`, "a");
    expect(next.pid).not.toBe(first.pid);
  }, 30_000);
});
