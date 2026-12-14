import { afterEach, describe, expect, test } from "bun:test";
import { MemoryAuditSink } from "../src/audit.ts";
import type { Caller } from "../src/auth.ts";
import { parseConfig } from "../src/config.ts";
import { MemoryCredentialStore } from "../src/credentials.ts";
import { Gateway } from "../src/gateway.ts";
import { configWarnings } from "../src/lint.ts";
import { explainGrants } from "../src/policy.ts";
import { fakeUpstream, type FakeUpstream } from "./fake-upstream.ts";

const END = "2027-01-31T18:00:00Z";
const endMs = Date.parse(END);

const caller = (owner = "agent:release-bot", profile: string | null = null): Caller => ({
  owner,
  userId: null,
  interface: "sand",
  attributes: { interface: "sand", owner, "sand.sandbox": "sbx-1" },
  profile,
  requestId: "req-1",
});

let servers: FakeUpstream[] = [];
afterEach(() => {
  for (const server of servers) server.stop();
  servers = [];
});

function setup(rules: unknown[], profiles: unknown = {}) {
  const upstream = fakeUpstream();
  servers.push(upstream);
  const config = parseConfig({ upstreams: [{ name: "gh", url: upstream.url, credential: { kind: "none" } }], rules, profiles });
  let now = endMs - 60_000;
  const audit = new MemoryAuditSink();
  const gateway = new Gateway({ config, credentials: new MemoryCredentialStore(), audit, log: () => {}, now: () => now });
  return { config, gateway, audit, at: (ms: number) => (now = ms) };
}

describe("grants with an expiry", () => {
  test("a rule grants until its expires time, and nothing from that time", async () => {
    const { gateway, audit, at } = setup([{ match: { owner: "agent:*" }, upstreams: ["gh"], maxTier: "write", expires: END }]);
    expect((await gateway.listTools(caller())).map((tool) => tool.name)).toEqual(["gh__search", "gh__comment"]);
    expect((await gateway.callTool(caller(), "gh__comment", {})).isError).toBeFalsy();

    at(endMs);
    expect(await gateway.listTools(caller())).toEqual([]);
    const result = await gateway.callTool(caller(), "gh__comment", {});
    expect(result.isError).toBe(true);
    const content = result.structuredContent as { code: string; reason: string; message: string };
    expect(content).toMatchObject({ code: "denied", reason: "grant_expired" });
    expect(content.message).toContain("your access to the upstream gh has ended");
    expect(audit.records.at(-1)).toMatchObject({ outcome: "denied", detail: { reason: "grant_expired" } });
    // The policy check of the admin simulator says the same.
    expect(await gateway.checkCall(caller(), "gh__search", {}, { tier: "read", listTools: false })).toMatchObject({ decision: "denied", reason: "grant_expired" });
  });

  test("an ended rule takes away only its own grant; another rule still applies", async () => {
    const { gateway, at } = setup([
      { match: { owner: "agent:*" }, upstreams: ["gh"], maxTier: "read" },
      { match: { owner: "agent:release-bot" }, upstreams: ["gh"], maxTier: "write", expires: END },
    ]);
    expect((await gateway.listTools(caller())).map((tool) => tool.name)).toEqual(["gh__search", "gh__comment"]);
    at(endMs + 1);
    expect((await gateway.listTools(caller())).map((tool) => tool.name)).toEqual(["gh__search"]);
    // The tool that only the ended rule allowed: grant_expired, not the refusal of the rule that remains.
    const result = await gateway.callTool(caller(), "gh__comment", {});
    expect(result.structuredContent).toMatchObject({ code: "denied", reason: "grant_expired" });
    expect((result.structuredContent as { message: string }).message).toContain("your access to gh__comment has ended");
    expect(await gateway.checkCall(caller(), "gh__comment", {}, { tier: "write", listTools: false })).toMatchObject({ decision: "denied", reason: "grant_expired" });
    // A tool that no rule ever allowed keeps its own reason.
    const never = await gateway.callTool(caller(), "gh__delete_repo", {});
    expect((never.structuredContent as { reason: string }).reason).toBe("tier_too_high");
  });

  test("a caller that no rule matched gets no_rule, also after the end of another caller's rule", async () => {
    const { gateway, at } = setup([{ match: { owner: "agent:release-bot" }, upstreams: ["gh"], expires: END }]);
    at(endMs + 1);
    const result = await gateway.callTool(caller("agent:other"), "gh__search", {});
    expect((result.structuredContent as { reason: string }).reason).toBe("no_rule");
  });

  test("with a profile that leaves out the upstream: profile_narrowed while the rule runs, grant_expired after", async () => {
    const { gateway, at } = setup([{ upstreams: ["gh"], expires: END }], { none: { upstreams: [] } });
    at(endMs + 1);
    const result = await gateway.callTool(caller("agent:release-bot", "none"), "gh__search", {});
    expect((result.structuredContent as { reason: string }).reason).toBe("grant_expired");
    at(endMs - 1);
    const before = await gateway.callTool(caller("agent:release-bot", "none"), "gh__search", {});
    expect((before.structuredContent as { reason: string }).reason).toBe("profile_narrowed");
  });

  test("explainGrants skips an ended rule; null as the time ignores the ends", () => {
    const { config } = setup([{ upstreams: ["gh"], expires: END }]);
    const attributes = { interface: "sand", owner: "agent:a" };
    expect(explainGrants(config, attributes, null, endMs - 1).has("gh")).toBe(true);
    expect(explainGrants(config, attributes, null, endMs).has("gh")).toBe(false);
    expect(explainGrants(config, attributes, null, null).has("gh")).toBe(true);
  });

  test("expires must be a date and time with a time zone", () => {
    const upstreams = [{ name: "gh", url: "https://gh.example/mcp", credential: { kind: "none" } }];
    expect(() => parseConfig({ upstreams, rules: [{ upstreams: ["gh"], expires: "2027-01-31" }] })).toThrow();
    expect(() => parseConfig({ upstreams, rules: [{ upstreams: ["gh"], expires: "2027-01-31T18:00:00" }] })).toThrow();
    expect(() => parseConfig({ upstreams, rules: [{ upstreams: ["gh"], expires: "next week" }] })).toThrow();
    expect(parseConfig({ upstreams, rules: [{ upstreams: ["gh"], expires: "2027-01-31T19:00:00+01:00" }] }).rules[0]!.expires).toBe("2027-01-31T19:00:00+01:00");
  });

  test("the lint warns about an ended rule, and a rule that ends does not cover a rule that ends later", () => {
    const upstreams = [{ name: "gh", url: "https://gh.example/mcp", credential: { kind: "none" } }];
    const codes = (rules: unknown[], at: number) => configWarnings(parseConfig({ upstreams, rules }), new Map(), at).map((warning) => `${warning.rule}:${warning.code}`);
    expect(codes([{ upstreams: ["gh"], expires: END }], endMs - 1)).toEqual([]);
    expect(codes([{ upstreams: ["gh"], expires: END }], endMs)).toEqual(["0:rule_expired"]);
    // Rule 1 (no end) is not covered by rule 0, which ends.
    expect(codes([{ upstreams: ["gh"], maxTier: "write", expires: END }, { upstreams: ["gh"] }], endMs - 1)).toEqual([]);
    // Rule 0 ends; rule 1 has no end and covers it.
    expect(codes([{ upstreams: ["gh"], expires: END }, { upstreams: ["gh"], maxTier: "write" }], endMs - 1)).toEqual(["0:rule_adds_nothing"]);
  });
});
