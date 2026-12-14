import { afterEach, describe, expect, test } from "bun:test";
import { MemoryAuditSink } from "../src/audit.ts";
import { Authenticators, DevAuth, type Caller } from "../src/auth.ts";
import { parseConfig } from "../src/config.ts";
import { MemoryCredentialStore } from "../src/credentials.ts";
import { Gateway } from "../src/gateway.ts";
import { router } from "../src/server.ts";
import { fakeUpstream, type FakeUpstream } from "./fake-upstream.ts";

const person = (overrides: Partial<Caller> = {}): Caller => ({
  owner: "user:user-1",
  userId: "user-1",
  interface: "sand",
  attributes: { interface: "sand", owner: "user:user-1" },
  profile: null,
  requestId: "req-1",
  ...overrides,
});

let servers: FakeUpstream[] = [];
afterEach(() => {
  for (const server of servers) server.stop();
  servers = [];
});

/** Two upstreams: `facts` with the given callerHeaders, `plain` with none. */
function setup(callerHeaders: unknown) {
  const facts = fakeUpstream();
  const plain = fakeUpstream();
  servers.push(facts, plain);
  const config = parseConfig({
    upstreams: [
      { name: "facts", url: facts.url, callerHeaders },
      { name: "plain", url: plain.url },
    ],
    rules: [{ upstreams: ["facts", "plain"], maxTier: "write" }],
    profiles: { review: {} },
  });
  const gateway = new Gateway({ config, credentials: new MemoryCredentialStore(), audit: new MemoryAuditSink(), log: () => {} });
  return { facts, plain, gateway };
}

/** The x-switchboard-* headers of the upstream's requests of one method. */
const sent = (upstream: FakeUpstream, method: string) => upstream.calls.filter((call) => call.method === method).map((call) => call.switchboard);

describe("caller facts to upstreams (callerHeaders)", () => {
  test("an upstream that did not opt in gets no x-switchboard-* header", async () => {
    const { plain, gateway } = setup(true);
    await gateway.listTools(person({ profile: "review" }));
    await gateway.callTool(person({ profile: "review" }), "plain__search", {});
    expect(plain.calls.length).toBeGreaterThan(0);
    expect(plain.calls.every((call) => Object.keys(call.switchboard).length === 0)).toBe(true);
  });

  test("true: the owner, the person, the interface and the profile on tools/list and tools/call", async () => {
    const { facts, gateway } = setup(true);
    const caller = person({ profile: "review" });
    await gateway.listTools(caller);
    await gateway.callTool(caller, "facts__search", {});
    const expected = {
      "x-switchboard-owner": "user:user-1",
      "x-switchboard-user": "user-1",
      "x-switchboard-interface": "sand",
      "x-switchboard-profile": "review",
    };
    expect(sent(facts, "initialize")).toEqual([expected]);
    expect(sent(facts, "tools/list")).toEqual([expected]);
    expect(sent(facts, "tools/call")).toEqual([expected]);
  });

  test("a list sends only the named facts; a fact the caller does not have is left out", async () => {
    const { facts, gateway } = setup(["owner", "user", "profile"]);
    // An agent with no person and no profile.
    await gateway.callTool(person({ owner: "agent:builder", userId: null, attributes: { interface: "sand", owner: "agent:builder" } }), "facts__search", {});
    expect(sent(facts, "tools/call")).toEqual([{ "x-switchboard-owner": "agent:builder" }]);
  });

  test("false sends nothing", async () => {
    const { facts, gateway } = setup(false);
    await gateway.callTool(person(), "facts__search", {});
    expect(sent(facts, "tools/call")).toEqual([{}]);
  });

  test("two callers of one owner with other facts each send their own facts, also from the cache", async () => {
    const { facts, gateway } = setup(["owner", "user", "interface"]);
    const sand = person({ userId: "user-2", owner: "agent:builder" });
    const direct = person({ userId: "user-3", owner: "agent:builder", interface: "direct" });
    await gateway.callTool(sand, "facts__search", {});
    await gateway.callTool(direct, "facts__search", {});
    await gateway.callTool(sand, "facts__comment", {});
    expect(sent(facts, "tools/call")).toEqual([
      { "x-switchboard-owner": "agent:builder", "x-switchboard-user": "user-2", "x-switchboard-interface": "sand" },
      { "x-switchboard-owner": "agent:builder", "x-switchboard-user": "user-3", "x-switchboard-interface": "direct" },
      { "x-switchboard-owner": "agent:builder", "x-switchboard-user": "user-2", "x-switchboard-interface": "sand" },
    ]);
    // One tools/list for each set of facts: the third call used the cache of the first.
    expect(sent(facts, "tools/list")).toHaveLength(2);
    // Each set of facts has its own MCP session.
    const sessions = new Set(facts.calls.filter((call) => call.method === "tools/call").map((call) => call.sessionId));
    expect(sessions.size).toBe(2);
  });

  test("forget drops the cached tools of every set of facts of the owner", async () => {
    const { facts, gateway } = setup(true);
    await gateway.listTools(person());
    await gateway.listTools(person({ interface: "direct" }));
    expect(sent(facts, "tools/list")).toHaveLength(2);
    await gateway.forget("user:user-1", "facts");
    await gateway.listTools(person());
    expect(sent(facts, "tools/list")).toHaveLength(3);
  });

  test("a caller's own x-switchboard-* headers never reach an upstream", async () => {
    const { facts, plain, gateway } = setup(true);
    const handler = router({ auth: new Authenticators([new DevAuth()]), gateway, version: "0.0.0" });
    const forged = {
      "x-sand-user": "user-1",
      "x-switchboard-owner": "user:someone-else",
      "x-switchboard-interface": "direct",
      "x-switchboard-profile": "admin",
    };
    for (const name of ["facts__search", "plain__search"]) {
      const answer = await handler(
        new Request("http://switchboard/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...forged },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
        }),
      );
      expect(answer.status).toBe(200);
    }
    expect(sent(facts, "tools/call")).toEqual([{ "x-switchboard-owner": "user:user-1", "x-switchboard-user": "user-1", "x-switchboard-interface": "sand" }]);
    expect(sent(plain, "tools/call")).toEqual([{}]);
  });

  test("the configuration refuses a credential header with the prefix x-switchboard-, and an unknown fact", () => {
    const upstream = { name: "gh", url: "https://example.com/mcp" };
    expect(() => parseConfig({ upstreams: [{ ...upstream, credential: { kind: "per-user", header: "X-Switchboard-Owner" } }] })).toThrow(/cannot start with x-switchboard-/);
    expect(() => parseConfig({ upstreams: [{ ...upstream, callerHeaders: ["owner", "tenant"] }] })).toThrow();
    expect(() => parseConfig({ upstreams: [{ ...upstream, callerHeaders: [] }] })).toThrow();
    expect(parseConfig({ upstreams: [{ ...upstream, callerHeaders: ["interface"] }] }).upstreams[0]!.callerHeaders).toEqual(["interface"]);
  });
});
