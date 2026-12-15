import { describe, expect, test } from "bun:test";
import { parseConfig, type SandboxHostConfig, type UpstreamConfig } from "../src/config.ts";

import { controlHandler, HostStore, Hosts, type SandboxApi } from "../src/hosts.ts";
import { openTestDb } from "./test-db.ts";

const upstream: UpstreamConfig = parseConfig({
  upstreams: [
    {
      name: "ado",
      url: "http://mcp-host/mcp/contoso?x=1",
      host: { kind: "sandbox", subscriptionId: "sub", resourceGroup: "rg", group: "mcp", region: "centralus", diskImage: "disk-1" },
    },
  ],
}).upstreams[0]!;

/**
 * A fake tunnel gateway (as a fetch) and a fake sandbox API: a made or resumed sandbox says hello with its key. The
 * clock of Hosts moves only when the test moves it (`advance`), so no wait for a host runs out; with `boot: false` it
 * moves 1 s on each read, so the wait for the host that never connects ends after a few polls.
 */
function setup(
  options: { endpointOf?: (sandbox: string) => string; boot?: boolean; streamFailures?: number; failBody?: unknown; freshMs?: number } = {},
) {
  const store = new HostStore(openTestDb());
  const connected = new Set<string>();
  const calls: string[] = [];
  const sandboxes = new Map<string, { env: Record<string, string>; endpoint: string }>();
  let hosts!: Hosts;
  const boot = async (id: string) => {
    const sandbox = sandboxes.get(id)!;
    const ok = await hosts.hello({ name: sandbox.env.HOST_NAME!, endpointId: sandbox.endpoint, joinToken: sandbox.env.JOIN_TOKEN });
    if (ok) connected.add(sandbox.env.HOST_NAME!);
  };
  const api: SandboxApi = {
    async create(_host: SandboxHostConfig, _labels, env) {
      const id = `sb-${sandboxes.size + 1}`;
      calls.push(`create ${id}`);
      sandboxes.set(id, { env, endpoint: options.endpointOf?.(id) ?? `key-${id}` });
      if (options.boot !== false) setTimeout(() => void boot(id), 5);
      return id;
    },
    async resume(_host, id) {
      calls.push(`resume ${id}`);
      if (!sandboxes.has(id)) return "missing";
      setTimeout(() => void boot(id), 5);
      return "running";
    },
  };
  const requests: string[] = [];
  const logs: string[] = [];
  let clock = 0;
  const now = options.boot === false ? () => (clock += 1_000) : () => clock;
  const advance = (ms: number) => {
    clock += ms;
  };
  let failures = options.streamFailures ?? 0;
  const fetchImpl = async (input: string | URL) => {
    const url = new URL(input);
    if (url.pathname === "/info") return Response.json({ endpointId: "gateway-id" });
    const status = url.pathname.match(/^\/hosts\/(.+)$/);
    if (status) return Response.json({ connected: connected.has(status[1]!) });
    const host = url.pathname.match(/^\/h\/([^/]+)(\/.*)$/);
    if (host) {
      if (!connected.has(host[1]!)) return new Response("{}", { status: 503, headers: { "x-mcp-host": "offline" } });
      if (failures > 0) {
        failures--;
        requests.push("502");
        return Response.json(options.failBody ?? { error: "host stream failed", host: host[1] }, { status: 502 });
      }
      requests.push(`${host[2]}${url.search}`);
      return Response.json({ ok: true });
    }
    return new Response("no", { status: 404 });
  };
  hosts = new Hosts({ store, sandboxes: api, gatewayUrl: "http://gw", fetch: fetchImpl, log: (line) => logs.push(line), pollMs: 5, createWaitMs: 2_000, resumeWaitMs: 2_000, retryDelayMs: 5, freshMs: options.freshMs, now });
  const failNext = (n: number) => {
    failures = n;
  };
  return { hosts, store, connected, calls, sandboxes, requests, logs, failNext, advance };
}

describe("hosts", () => {
  test("the first call makes a sandbox; the host pins its key with the join token", async () => {
    const { hosts, store, calls, sandboxes, requests } = setup();
    const route = hosts.route(upstream, "user:a");
    const name = Hosts.hostName("ado", "user:a");
    expect(route.url.toString()).toBe(`http://gw/h/${name}/mcp/contoso?x=1`);
    const response = await route.fetch(route.url, { method: "POST", body: "{}" });
    expect(response.status).toBe(200);
    expect(calls).toEqual(["create sb-1"]);
    expect(requests).toEqual(["/mcp/contoso?x=1"]);
    const env = sandboxes.get("sb-1")!.env;
    expect(env.GATEWAY_ID).toBe("gateway-id");
    expect(env.HOST_NAME).toBe(name);
    const row = (await store.get(name))!;
    expect(row).toMatchObject({ upstream: "ado", owner: "user:a", sandboxId: "sb-1", endpointId: "key-sb-1", joinTokenHash: null });
  });

  test("an owner gets its own sandbox", async () => {
    const { hosts, calls } = setup();
    for (const owner of ["user:a", "agent:b"]) {
      const route = hosts.route(upstream, owner);
      expect((await route.fetch(route.url)).status).toBe(200);
    }
    expect(calls).toEqual(["create sb-1", "create sb-2"]);
    expect(Hosts.hostName("ado", "user:a")).not.toBe(Hosts.hostName("ado", "agent:b"));
  });

  test("an offline host is resumed, once for calls at the same time", async () => {
    const { hosts, connected, calls } = setup();
    const route = hosts.route(upstream, "user:a");
    await route.fetch(route.url);
    connected.clear();
    const results = await Promise.all([route.fetch(route.url), route.fetch(route.url), route.fetch(route.url)]);
    expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(calls).toEqual(["create sb-1", "resume sb-1"]);
  });

  test("a deleted sandbox is made again with a new join token and a new pin", async () => {
    const { hosts, store, connected, calls, sandboxes } = setup();
    const route = hosts.route(upstream, "user:a");
    await route.fetch(route.url);
    connected.clear();
    sandboxes.delete("sb-1");
    expect((await route.fetch(route.url)).status).toBe(200);
    expect(calls).toEqual(["create sb-1", "resume sb-1", "create sb-1"]);
    expect((await store.get(Hosts.hostName("ado", "user:a")))!.endpointId).toBe("key-sb-1");
  });

  test("the hello check: unknown host, pinned key, used token", async () => {
    const { hosts, sandboxes } = setup();
    const route = hosts.route(upstream, "user:a");
    await route.fetch(route.url);
    const name = Hosts.hostName("ado", "user:a");
    const token = sandboxes.get("sb-1")!.env.JOIN_TOKEN!;
    expect(await hosts.hello({ name: "h-unknown", endpointId: "key-sb-1", joinToken: token })).toBe(false);
    expect(await hosts.hello({ name, endpointId: "key-sb-1" })).toBe(true);
    expect(await hosts.hello({ name, endpointId: "other-key", joinToken: token })).toBe(false);
  });

  test("a wrong join token does not pin", async () => {
    const { hosts, store } = setup();
    await store.start("h-x", "ado", "user:x", "0".repeat(64));
    expect(await hosts.hello({ name: "h-x", endpointId: "k", joinToken: "wrong" })).toBe(false);
    expect(await hosts.hello({ name: "h-x", endpointId: "k" })).toBe(false);
    expect((await store.get("h-x"))!.endpointId).toBeNull();
  });

  test("a new host whose first stream fails gets the request once more", async () => {
    const { hosts, requests, logs } = setup({ streamFailures: 1 });
    const route = hosts.route(upstream, "user:a");
    const response = await route.fetch(route.url, { method: "POST", body: "{}" });
    expect(response.status).toBe(200);
    expect(requests).toEqual(["502", "/mcp/contoso?x=1"]);
    expect(logs.some((line) => line.includes("one more try"))).toBe(true);
  });

  test("only one more try: a second stream failure is the answer", async () => {
    const { hosts, requests } = setup({ streamFailures: 2 });
    const route = hosts.route(upstream, "user:a");
    expect((await route.fetch(route.url)).status).toBe(502);
    expect(requests).toEqual(["502", "502"]);
  });

  test("a stream failure long after the start, or another 502, is not tried again", async () => {
    const late = setup({ freshMs: 20 });
    const route = late.hosts.route(upstream, "user:a");
    expect((await route.fetch(route.url)).status).toBe(200);
    late.advance(21);
    late.failNext(1);
    expect((await route.fetch(route.url)).status).toBe(502);
    expect(late.requests).toEqual(["/mcp/contoso?x=1", "502"]);
    const failing = setup({ streamFailures: 1, failBody: { error: "other" } });
    const other = failing.hosts.route(upstream, "user:a");
    expect((await other.fetch(other.url)).status).toBe(502);
    expect(failing.requests).toEqual(["502"]);
  });

  test("a host that does not connect fails the call", async () => {
    const { hosts } = setup({ boot: false });
    const route = hosts.route(upstream, "user:a");
    await expect(route.fetch(route.url)).rejects.toThrow(/did not connect/);
  });

  test("the control listener checks its token and the body", async () => {
    const { hosts } = setup();
    const handler = controlHandler(hosts, "secret");
    const call = (auth: string | null, body: unknown, path = "/internal/hosts/hello") =>
      handler(
        new Request(`http://127.0.0.1${path}`, {
          method: "POST",
          headers: auth ? { authorization: auth } : {},
          body: JSON.stringify(body),
        }),
      );
    expect((await call(null, { name: "h", endpointId: "k" })).status).toBe(401);
    expect((await call("Bearer wrong!", { name: "h", endpointId: "k" })).status).toBe(401);
    expect((await call("Bearer secret", { name: 1 })).status).toBe(400);
    expect((await call("Bearer secret", { name: "h", endpointId: "k" })).status).toBe(403);
    expect((await call("Bearer secret", {}, "/other")).status).toBe(404);
  });
});
