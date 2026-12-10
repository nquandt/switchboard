import { afterEach, describe, expect, test } from "bun:test";
import { MemoryAuditSink } from "../src/audit.ts";
import type { Caller } from "../src/auth.ts";
import { parseConfig } from "../src/config.ts";
import { MemoryCredentialStore } from "../src/credentials.ts";
import { Gateway } from "../src/gateway.ts";
import { fakeUpstream, type FakeUpstream } from "./fake-upstream.ts";

const caller = (attributes: Record<string, string> = {}, profile: string | null = null): Caller => ({
  owner: "user:user-1",
  userId: "user-1",
  interface: attributes.interface ?? "sand",
  attributes: { interface: "sand", "sand.sandbox": "sbx-1", ...attributes },
  profile,
  requestId: "req-1",
});

let servers: FakeUpstream[] = [];
afterEach(() => {
  for (const server of servers) server.stop();
  servers = [];
});

function setup(
  options: { sse?: boolean; credential?: unknown; maxTier?: string; match?: Record<string, string>; profiles?: unknown } = {},
) {
  const upstream = fakeUpstream({ sse: options.sse });
  servers.push(upstream);
  const config = parseConfig({
    upstreams: [{ name: "gh", url: upstream.url, credential: options.credential ?? { kind: "none" } }],
    rules: [{ match: options.match ?? {}, upstreams: ["gh"], maxTier: options.maxTier ?? "read" }],
    profiles: options.profiles ?? {},
  });
  const credentials = new MemoryCredentialStore();
  const audit = new MemoryAuditSink();
  const gateway = new Gateway({ config, credentials, audit, env: { GH_TOKEN: "static-secret" }, log: () => {} });
  return { upstream, gateway, credentials, audit };
}

describe("tools/list", () => {
  test("namespaces tools and filters by tier", async () => {
    const { gateway } = setup({ maxTier: "write" });
    const tools = await gateway.listTools(caller());
    expect(tools.map((tool) => [tool.name, tool.tier])).toEqual([
      ["gh__search", "read"],
      ["gh__comment", "write"],
    ]);
  });

  test("a caller with no matching rule gets no tools", async () => {
    const { gateway } = setup({ match: { "label.kind": "lead" } });
    expect(await gateway.listTools(caller({ "label.kind": "child" }))).toEqual([]);
    expect((await gateway.listTools(caller({ "label.kind": "lead" }))).map((tool) => tool.name)).toEqual(["gh__search"]);
  });

  test("the same rules apply to every interface", async () => {
    const { gateway } = setup({ match: { interface: "direct" }, maxTier: "write" });
    expect(await gateway.listTools(caller())).toEqual([]);
    const direct = caller({ interface: "direct" });
    expect((await gateway.listTools(direct)).map((tool) => tool.name)).toEqual(["gh__search", "gh__comment"]);
  });

  test("a profile only narrows, and an unknown profile grants nothing", async () => {
    const { gateway } = setup({ maxTier: "write", profiles: { review: { maxTier: "read" }, other: { upstreams: [] } } });
    expect((await gateway.listTools(caller({}, "review"))).map((tool) => tool.name)).toEqual(["gh__search"]);
    expect(await gateway.listTools(caller({}, "other"))).toEqual([]);
    expect(await gateway.listTools(caller({}, "nope"))).toEqual([]);
    expect((await gateway.callTool(caller({}, "review"), "gh__comment", {})).structuredContent).toMatchObject({ code: "denied" });
  });

  test("reads SSE answers and initializes once", async () => {
    const { gateway, upstream } = setup({ sse: true });
    await gateway.listTools(caller());
    const result = await gateway.callTool(caller(), "gh__search", { q: "x" });
    expect(JSON.stringify(result.content)).toContain("called search");
    expect(upstream.calls.filter((call) => call.method === "initialize")).toHaveLength(1);
    expect(upstream.calls.find((call) => call.method === "tools/call")?.sessionId).toBeTruthy();
  });

  test("opens a new session when the upstream drops the old one", async () => {
    const { gateway, upstream } = setup();
    await gateway.listTools(caller());
    upstream.dropSessions();
    const result = await gateway.callTool(caller(), "gh__search", {});
    expect(result.isError).toBeFalsy();
    expect(upstream.calls.filter((call) => call.method === "initialize")).toHaveLength(2);
  });
});

describe("tools/call", () => {
  test("routes the call and audits it without arguments", async () => {
    const { gateway, audit } = setup();
    const result = await gateway.callTool(caller(), "gh__search", { q: "secret query" });
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result.content)).toContain("called search");
    expect(audit.records).toHaveLength(1);
    expect(audit.records[0]).toMatchObject({
      upstream: "gh",
      tool: "search",
      tier: "read",
      outcome: "ok",
      userId: "user-1",
      interface: "sand",
      attributes: { interface: "sand", "sand.sandbox": "sbx-1" },
    });
    expect(JSON.stringify(audit.records)).not.toContain("secret query");
  });

  test("denies a tool above the granted tier", async () => {
    const { gateway, upstream, audit } = setup({ maxTier: "write" });
    const result = await gateway.callTool(caller(), "gh__delete_repo", {});
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ code: "denied" });
    expect(upstream.calls.some((call) => call.method === "tools/call")).toBe(false);
    expect(audit.records[0]?.outcome).toBe("denied");
  });

  test("a denied call says why, with a reason, and the audit keeps the reason", async () => {
    const denied = async (gateway: Gateway, who: Caller, tool: string) => {
      const result = await gateway.callTool(who, tool, {});
      expect(result.isError).toBe(true);
      const content = result.structuredContent as { code: string; reason: string; message: string; tool: string };
      expect(content.code).toBe("denied");
      expect(content.tool).toBe(tool);
      expect(content.message).toContain("do not do the same work with another tool");
      return content;
    };

    const tier = setup({ maxTier: "read" });
    const tooHigh = await denied(tier.gateway, caller(), "gh__comment");
    expect(tooHigh.reason).toBe("tier_too_high");
    expect(tooHigh.message).toContain("gh__comment is a write tool, and your rules allow at most read tools on gh");
    expect(tier.audit.records[0]).toMatchObject({ outcome: "denied", tier: "write", detail: { reason: "tier_too_high" } });

    const noRule = setup({ match: { "label.kind": "lead" } });
    const none = await denied(noRule.gateway, caller(), "gh__search");
    expect(none.reason).toBe("no_rule");
    expect(none.message).toContain("no rule opens the upstream gh for you");

    const profiles = setup({ maxTier: "write", profiles: { review: { maxTier: "read" }, other: { upstreams: [] } } });
    expect((await denied(profiles.gateway, caller({}, "review"), "gh__comment")).reason).toBe("profile_narrowed");
    const other = await denied(profiles.gateway, caller({}, "other"), "gh__search");
    expect(other.reason).toBe("profile_narrowed");
    expect(other.message).toContain("the profile other does not include the upstream gh");

    const upstream = fakeUpstream();
    servers.push(upstream);
    const config = parseConfig({
      upstreams: [{ name: "gh", url: upstream.url }],
      rules: [{ upstreams: ["gh"], maxTier: "write", denyTools: ["gh__comment"] }],
    });
    const audit = new MemoryAuditSink();
    const gateway = new Gateway({ config, credentials: new MemoryCredentialStore(), audit, log: () => {} });
    const left = await denied(gateway, caller(), "gh__comment");
    expect(left.reason).toBe("tool_denied");
    expect(left.message).not.toContain("rule 0");
    expect(audit.records[0]?.detail).toEqual({ reason: "tool_denied", rules: [0] });
  });

  test("an unknown upstream or tool is unknown_tool", async () => {
    const { gateway } = setup();
    expect((await gateway.callTool(caller(), "nope__x", {})).structuredContent).toMatchObject({ code: "unknown_tool" });
    expect((await gateway.callTool(caller(), "gh__nope", {})).structuredContent).toMatchObject({ code: "unknown_tool" });
    expect((await gateway.callTool(caller(), "search", {})).structuredContent).toMatchObject({ code: "unknown_tool" });
  });
});

describe("credentials", () => {
  test("a per-user credential goes to the upstream, not to the caller", async () => {
    const { gateway, credentials, upstream } = setup({ credential: { kind: "per-user" } });
    expect((await gateway.callTool(caller(), "gh__search", {})).structuredContent).toMatchObject({ code: "credential_missing" });
    expect(await gateway.listTools(caller())).toEqual([]);
    await credentials.put("user:user-1", "gh", "user-token");
    const result = await gateway.callTool(caller(), "gh__search", {});
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result)).not.toContain("user-token");
    expect(upstream.calls.every((call) => call.authorization === "Bearer user-token")).toBe(true);
  });

  test("a static credential comes from the environment", async () => {
    const { gateway, upstream } = setup({ credential: { kind: "static", env: "GH_TOKEN" } });
    await gateway.callTool(caller(), "gh__search", {});
    expect(upstream.calls.at(-1)?.authorization).toBe("Bearer static-secret");
  });
});

test("the configuration rejects a rule with an unknown upstream", () => {
  expect(() => parseConfig({ upstreams: [], rules: [{ upstreams: ["x"] }] })).toThrow();
});
