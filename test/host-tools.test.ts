/**
 * tools/list of an upstream with an MCP host (gateway.ts, hosts.ts): the stored tool list answers at once while the
 * host resumes in the background, and one slow upstream does not hold up the others.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { MemoryAuditSink } from "../src/audit.ts";
import type { Caller } from "../src/auth.ts";
import { parseConfig } from "../src/config.ts";
import { MemoryCredentialStore } from "../src/credentials.ts";
import type { Db } from "../src/db.ts";
import { Gateway, type ListTimer } from "../src/gateway.ts";
import { HostStore, Hosts, type SandboxApi } from "../src/hosts.ts";
import { fakeUpstream, type FakeUpstream } from "./fake-upstream.ts";
import { openTestDb } from "./test-db.ts";

const caller: Caller = {
  owner: "user:user-1",
  userId: "user-1",
  interface: "sand",
  attributes: { interface: "sand" },
  profile: null,
  requestId: "req-1",
};

let servers: FakeUpstream[] = [];
afterEach(() => {
  for (const server of servers) server.stop();
  servers = [];
});

/** Listing timeouts (Gateway.listTimer) that fire only when the test fires them: no real timer races the listing. */
function manualTimers() {
  const armed = new Map<string, () => void>();
  const timer: ListTimer = (upstream, _ms, fire) => {
    armed.set(upstream, fire);
    return () => {
      if (armed.get(upstream) === fire) armed.delete(upstream);
    };
  };
  const fire = (upstream: string) => {
    const timeout = armed.get(upstream);
    if (!timeout) throw new Error(`no listing timeout of ${upstream} is armed`);
    timeout();
  };
  return { timer, fire };
}

const host = (diskImage = "disk-1") => ({ kind: "sandbox", subscriptionId: "sub", resourceGroup: "rg", group: "mcp", region: "centralus", diskImage });

/**
 * A switchboard with the upstream `ado` on a host (a fake tunnel gateway in front of a fake MCP server) and the plain
 * upstream `gh`. `boot`: when a made or resumed sandbox connects: "auto" (a moment later, the default), "manual" (when
 * the test calls `release`) or null (never). A new call on the same `db` is a restart of switchboard with the same
 * database. The clock of Hosts stands still, so no wait for a host runs out; with `boot: null` it moves 1 s on each
 * read, so the wait for the host that never connects ends after a few polls.
 */
function start(options: { db?: Db; boot?: "auto" | "manual" | null; diskImage?: string; listTimeoutMs?: number; connected?: Set<string> } = {}) {
  const server = fakeUpstream();
  const gh = fakeUpstream();
  servers.push(server, gh);
  const db = options.db ?? openTestDb();
  const store = new HostStore(db);
  /** Each read of a stored tool list: the upstream and how many tools the store gave. */
  const storeReads: string[] = [];
  const readTools = store.tools.bind(store);
  store.tools = async (upstream, version) => {
    const tools = await readTools(upstream, version);
    storeReads.push(`${upstream}: ${tools ? tools.length : "none"}`);
    return tools;
  };
  const connected = options.connected ?? new Set<string>();
  const calls: string[] = [];
  const logs: string[] = [];
  const watchers: { text: string; resolve: () => void }[] = [];
  const log = (line: string) => {
    logs.push(line);
    for (const watcher of watchers.filter((w) => line.includes(w.text))) {
      watchers.splice(watchers.indexOf(watcher), 1);
      watcher.resolve();
    }
  };
  /** Resolves when a line with `text` is logged (or at once if one was). */
  const logged = (text: string) =>
    logs.some((line) => line.includes(text)) ? Promise.resolve() : new Promise<void>((resolve) => watchers.push({ text, resolve }));
  const timers = manualTimers();
  const environments = new Map<string, Record<string, string>>();
  let hosts!: Hosts;
  const hello = async (id: string) => {
    const env = environments.get(id) ?? { HOST_NAME: Hosts.hostName("ado", caller.owner) };
    if (await hosts.hello({ name: env.HOST_NAME!, endpointId: `key-${id}`, joinToken: env.JOIN_TOKEN })) connected.add(env.HOST_NAME!);
  };
  const waiting: string[] = [];
  const boot = (id: string) => {
    if (options.boot === null) return;
    if (options.boot === "manual") waiting.push(id);
    else setTimeout(() => void hello(id), 0);
  };
  /** Connect the sandboxes that wait for the test (boot: "manual"). */
  const release = async () => {
    for (const id of waiting.splice(0)) await hello(id);
  };
  let clock = 0;
  const now = options.boot === null ? () => (clock += 1_000) : () => clock;
  const sandboxes: SandboxApi = {
    async create(_host, _labels, env) {
      const id = "sb-1";
      calls.push(`create ${id}`);
      environments.set(id, env);
      boot(id);
      return id;
    },
    async resume(_host, id) {
      calls.push(`resume ${id}`);
      boot(id);
      return "running";
    },
  };
  const target = new URL(server.url);
  const fetchImpl = async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    if (url.pathname === "/info") return Response.json({ endpointId: "gateway-id" });
    const status = url.pathname.match(/^\/hosts\/(.+)$/);
    if (status) return Response.json({ connected: connected.has(status[1]!) });
    const routed = url.pathname.match(/^\/h\/([^/]+)(\/.*)$/);
    if (!routed) return new Response("no", { status: 404 });
    if (!connected.has(routed[1]!)) return new Response("{}", { status: 503, headers: { "x-mcp-host": "offline" } });
    return fetch(new URL(`${routed[2]}${url.search}`, target), init);
  };
  hosts = new Hosts({ store, sandboxes, gatewayUrl: "http://gw", fetch: fetchImpl, log, pollMs: 5, createWaitMs: 5_000, resumeWaitMs: 5_000, now });
  const config = parseConfig({
    upstreams: [
      { name: "ado", url: "http://mcp-host/mcp", credential: { kind: "none" }, host: host(options.diskImage) },
      { name: "gh", url: gh.url, credential: { kind: "none" } },
    ],
    rules: [{ match: {}, upstreams: ["ado", "gh"], maxTier: "write" }],
  });
  const gateway = new Gateway({
    config,
    credentials: new MemoryCredentialStore(),
    audit: new MemoryAuditSink(),
    hosts,
    log,
    ...(options.listTimeoutMs ? { listTimeoutMs: options.listTimeoutMs } : {}),
    listTimer: timers.timer,
  });
  return { gateway, hosts, store, storeReads, db, server, connected, calls, logs, logged, timers, release };
}

const names = (tools: { name: string }[]) => tools.map((tool) => tool.name).sort();

describe("tools/list of an upstream with a host", () => {
  test("the first use waits for the new host, and the tools are stored", async () => {
    const first = start();
    expect(names(await first.gateway.listTools(caller))).toEqual(["ado__comment", "ado__search", "gh__comment", "gh__search"]);
    expect(first.calls).toEqual(["create sb-1"]);
    await first.logged("stored 3 tools of ado");
    expect((await first.store.tools("ado", Hosts.toolsVersion(first.gateway.config.upstreams[0]!)))?.map((tool) => tool.name)).toEqual(["search", "comment", "delete_repo"]);
  });

  test("after a restart, a suspended host's tools come from the store at once; the host resumes in the background", async () => {
    const first = start();
    await first.gateway.listTools(caller);
    await first.logged("stored 3 tools of ado");
    // Restart: the same database, the host is suspended, and it connects only when the test releases it.
    const second = start({ db: first.db, boot: "manual" });
    expect(names(await second.gateway.listTools(caller))).toEqual(["ado__comment", "ado__search", "gh__comment", "gh__search"]);
    // The listing is done while the upstream cannot answer: its host is not connected and it got no tools/list.
    expect(second.connected.size).toBe(0);
    expect(second.server.calls.map((call) => call.method)).not.toContain("tools/list");
    expect(second.storeReads).toEqual(["ado: 3"]);
    // The real tools/list resumes the host in the background.
    await second.logged("hosts: resumed");
    expect(second.connected.size).toBe(0);
    await second.release();
    // The call waits for the resume and goes through.
    const result = await second.gateway.callTool(caller, "ado__search", { q: "x" });
    expect(result.isError).toBeFalsy();
    expect(result.content).toEqual([{ type: "text", text: 'called search {"q":"x"}' }]);
    expect(second.calls).toEqual(["resume sb-1"]);
  });

  test("a change of the upstream's configuration drops the stored list", async () => {
    const first = start();
    await first.gateway.listTools(caller);
    await first.logged("stored 3 tools of ado");
    const second = start({ db: first.db, boot: null, diskImage: "disk-2", listTimeoutMs: 100 });
    // With no stored list of disk-2 the listing waits for the host, which never connects, until its timeout.
    const listing = second.gateway.listTools(caller);
    second.timers.fire("ado");
    expect(names(await listing)).toEqual(["gh__comment", "gh__search"]);
  });

  test("a slow upstream is left out of the listing after the timeout; the others are listed", async () => {
    const { gateway, logs, timers } = start({ boot: null, listTimeoutMs: 100 });
    const listing = gateway.listTools(caller);
    timers.fire("ado");
    expect(names(await listing)).toEqual(["gh__comment", "gh__search"]);
    expect(logs).toContain("tools/list of ado is slow: no answer in 0.1 s; listed without it");
    const explaining = gateway.explain(caller);
    timers.fire("ado");
    const views = await explaining;
    expect(views.find((view) => view.upstream === "ado")).toMatchObject({ status: "upstream_error" });
  });

  test("the listing of a slow host goes on and fills the cache for the next listing", async () => {
    const { gateway, timers, logged } = start({ listTimeoutMs: 100 });
    const listing = gateway.listTools(caller);
    timers.fire("ado");
    expect(names(await listing)).toEqual(["gh__comment", "gh__search"]);
    await logged("stored 3 tools of ado");
    expect(names(await gateway.listTools(caller))).toEqual(["ado__comment", "ado__search", "gh__comment", "gh__search"]);
  });
});

describe("the stored tool lists", () => {
  test("a list is kept for its version and written only when it changes", async () => {
    const store = new HostStore(openTestDb());
    const tools = [{ name: "a", inputSchema: { type: "object" as const } }];
    expect(await store.tools("ado", "v1")).toBeNull();
    expect(await store.setTools("ado", "v1", tools)).toBe(true);
    expect(await store.setTools("ado", "v1", tools)).toBe(false);
    expect(await store.tools("ado", "v1")).toEqual(tools);
    expect(await store.tools("ado", "v2")).toBeNull();
    expect(await store.setTools("ado", "v2", tools)).toBe(true);
    expect(await store.tools("ado", "v1")).toBeNull();
  });
});
