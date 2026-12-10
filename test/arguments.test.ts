import { afterEach, describe, expect, test } from "bun:test";
import { MemoryAuditSink } from "../src/audit.ts";
import type { Caller } from "../src/auth.ts";
import { parseConfig, rulesJsonSchema } from "../src/config.ts";
import { MemoryCredentialStore } from "../src/credentials.ts";
import { Gateway } from "../src/gateway.ts";
import { configWarnings, patternCovers, patternsOverlap, previewChanges, type KnownTool } from "../src/lint.ts";
import { argumentDenial, argumentValues, explainGrants, filterDenial, limitsText, toolLimits } from "../src/policy.ts";
import { fakeUpstream, type FakeUpstream } from "./fake-upstream.ts";

let servers: FakeUpstream[] = [];
afterEach(() => {
  for (const server of servers) server.stop();
  servers = [];
});

const filter = (value: Record<string, unknown>) => parseConfig({ upstreams: [{ name: "gh", url: "https://gh.example/mcp" }], rules: [{ upstreams: ["gh"], arguments: [value] }] }).rules[0]!.arguments[0]!;

describe("argument values and one filter", () => {
  test("argumentValues reads scalars, lists and paths; null and empty lists are missing; objects are complex", () => {
    expect(argumentValues({ owner: "a" }, "owner")).toEqual(["a"]);
    expect(argumentValues({ n: 3, b: true }, "n")).toEqual(["3"]);
    expect(argumentValues({ repos: ["a", "b"] }, "repos")).toEqual(["a", "b"]);
    expect(argumentValues({ repository: { owner: "x" } }, "repository.owner")).toEqual(["x"]);
    expect(argumentValues({}, "owner")).toBe("missing");
    expect(argumentValues({ owner: null }, "owner")).toBe("missing");
    expect(argumentValues({ repos: [] }, "repos")).toBe("missing");
    expect(argumentValues({ owner: { name: "x" } }, "owner")).toBe("complex");
    expect(argumentValues({ repos: [["a"]] }, "repos")).toBe("complex");
    expect(argumentValues({ owner: "x" }, "owner.name")).toBe("missing");
  });

  test("allow, deny, ignoreCase and the messages", () => {
    const allow = filter({ tools: ["gh__*"], argument: "owner", allow: ["nquandt", "acme-*"], ignoreCase: true });
    expect(filterDenial(allow, "gh__get_repo", { owner: "NQuandt" })).toBeNull();
    expect(filterDenial(allow, "gh__get_repo", { owner: "acme-web" })).toBeNull();
    const other = filterDenial(allow, "gh__get_repo", { owner: "evil" });
    expect(other).toMatchObject({ reason: "argument_not_allowed", argument: "owner" });
    expect(other?.message).toBe('Denied: the argument owner of gh__get_repo is "evil", and your rules allow only: nquandt, acme-*.');
    expect(filterDenial(allow, "gh__get_repo", {})).toMatchObject({ reason: "argument_missing" });
    expect(filterDenial(allow, "gh__get_repo", { owner: { login: "nquandt" } })).toMatchObject({ reason: "argument_not_allowed" });
    expect(filterDenial(allow, "gh__x", { owner: ["nquandt", "evil"] })).toMatchObject({ reason: "argument_not_allowed" });

    const deny = filter({ tools: ["gh__*"], argument: "repo", deny: ["secret-*"] });
    expect(filterDenial(deny, "gh__get_repo", {})).toBeNull();
    expect(filterDenial(deny, "gh__get_repo", { repo: "public" })).toBeNull();
    const blocked = filterDenial(deny, "gh__get_repo", { repo: "secret-plans" });
    expect(blocked).toMatchObject({ reason: "argument_denied", argument: "repo" });
    expect(blocked?.message).not.toContain("secret-*");
    expect(filterDenial(deny, "gh__get_repo", { repo: "Secret-plans" })).toBeNull();
  });

  test("a filter needs allow or deny, and a valid argument path", () => {
    expect(() => filter({ tools: ["gh__*"], argument: "owner" })).toThrow();
    expect(() => filter({ tools: ["gh__*"], argument: "a b", deny: ["x"] })).toThrow();
    expect(() => filter({ tools: ["gh__*x"], argument: "owner", deny: ["x"] })).toThrow();
  });
});

describe("filters across rules", () => {
  const config = parseConfig({
    upstreams: [{ name: "gh", url: "https://gh.example/mcp" }, { name: "jira", url: "https://jira.example/mcp" }],
    rules: [
      { match: { owner: "agent:*" }, upstreams: ["gh"], maxTier: "write", arguments: [{ tools: ["gh__*"], argument: "owner", allow: ["nquandt"] }] },
      { match: { owner: "agent:release" }, upstreams: ["jira"], maxTier: "read" },
    ],
  });

  test("each rule's filters apply only to its own upstream", () => {
    const bot = explainGrants(config, { owner: "agent:bot" }).get("gh")!;
    expect(argumentDenial(bot, "gh__get_repo", "read", { owner: "nquandt" })).toBeNull();
    expect(argumentDenial(bot, "gh__get_repo", "read", { owner: "other" })).toMatchObject({ reason: "argument_not_allowed", rules: [0] });
    const release = explainGrants(config, { owner: "agent:release" });
    expect(argumentDenial(release.get("gh")!, "gh__get_repo", "read", { owner: "other" })).toMatchObject({ reason: "argument_not_allowed", rules: [0] });
    expect(argumentDenial(release.get("jira")!, "jira__get_repo", "read", { owner: "other" })).toBeNull();
    expect(argumentDenial(release.get("gh")!, "gh__comment", "write", { owner: "other" })).toMatchObject({ reason: "argument_not_allowed", rules: [0] });
  });

  test("toolLimits and limitsText show only the allowed values", () => {
    const bot = explainGrants(config, { owner: "agent:bot" }).get("gh")!;
    expect(toolLimits(bot, "gh__comment", "write")).toHaveLength(1);
    expect(limitsText(toolLimits(bot, "gh__comment", "write"))).toBe("Limits for you: owner is one of nquandt.");
    const release = explainGrants(config, { owner: "agent:release" });
    expect(toolLimits(release.get("gh")!, "gh__get_repo", "read")).toHaveLength(1);
    expect(toolLimits(release.get("jira")!, "jira__get_repo", "read")).toEqual([]);
  });
});

describe("the gateway", () => {
  const caller: Caller = { owner: "agent:bot", userId: null, interface: "sand", attributes: { interface: "sand", owner: "agent:bot" }, profile: null, requestId: null };

  function setup() {
    const upstream = fakeUpstream();
    servers.push(upstream);
    const config = parseConfig({
      upstreams: [{ name: "gh", url: upstream.url }],
      rules: [{ upstreams: ["gh"], maxTier: "write", arguments: [{ tools: ["gh__comment"], argument: "repo", allow: ["sand", "switchboard"] }] }],
    });
    const audit = new MemoryAuditSink();
    const gateway = new Gateway({ config, credentials: new MemoryCredentialStore(), audit, log: () => {} });
    return { upstream, gateway, audit };
  }

  test("a call with an allowed value goes to the upstream; another is denied with the reason and the argument", async () => {
    const { gateway, audit, upstream } = setup();
    const ok = await gateway.callTool(caller, "gh__comment", { repo: "sand" });
    expect(JSON.stringify(ok.content)).toContain("called comment");
    const denied = await gateway.callTool(caller, "gh__comment", { repo: "secret" });
    expect(denied.isError).toBe(true);
    expect(denied.structuredContent).toMatchObject({ code: "denied", reason: "argument_not_allowed", argument: "repo", tool: "gh__comment", tier: "write" });
    expect((denied.content[0] as { text: string }).text).toContain("your rules allow only: sand, switchboard");
    expect(audit.records.at(-1)).toMatchObject({ outcome: "denied", detail: { reason: "argument_not_allowed", argument: "repo", rules: [0] } });
    expect(upstream.calls.filter((call) => call.method === "tools/call")).toHaveLength(1);
    // A tool with no filter is not limited.
    expect(JSON.stringify((await gateway.callTool(caller, "gh__search", {})).content)).toContain("called search");
  });

  test("the tool list says the limits; checkCall decides with no upstream call", async () => {
    const { gateway, upstream } = setup();
    const comment = (await gateway.listTools(caller)).find((tool) => tool.name === "gh__comment");
    expect(comment?.limits).toHaveLength(1);
    expect(await gateway.checkCall(caller, "gh__comment", { repo: "sand" })).toMatchObject({ decision: "allowed", tier: "write", rules: [0] });
    expect(await gateway.checkCall(caller, "gh__comment", {})).toMatchObject({ decision: "denied", reason: "argument_missing", argument: "repo" });
    expect(await gateway.checkCall(caller, "gh__delete_repo", {})).toMatchObject({ decision: "denied", reason: "tier_too_high" });
    expect(await gateway.checkCall(caller, "gh__nope", {})).toMatchObject({ decision: "unknown_tool" });
    expect(await gateway.checkCall(caller, "gh__comment", { repo: "x" }, { listTools: false, tier: "write" })).toMatchObject({ decision: "denied" });
    expect(await gateway.checkCall(caller, "gh__comment", {}, { listTools: false })).toMatchObject({ decision: "error" });
    expect(upstream.calls.filter((call) => call.method === "tools/call")).toHaveLength(0);
  });
});

describe("checks of meaning", () => {
  const tools = new Map<string, KnownTool[]>([
    [
      "gh",
      [
        { name: "gh__get_repo", tier: "read", inputSchema: { properties: { owner: {}, repo: {} }, required: ["owner", "repo"] } },
        { name: "gh__search_code", tier: "read", inputSchema: { properties: { query: {}, owner: {} }, required: ["query"] } },
        { name: "gh__comment", tier: "write", inputSchema: { properties: { owner: {}, repo: {}, body: {} }, required: ["owner", "repo", "body"] } },
      ],
    ],
  ]);
  const base = { upstreams: [{ name: "gh", url: "https://gh.example/mcp" }, { name: "jira", url: "https://jira.example/mcp" }] };
  const codes = (rules: unknown[], known = tools) => configWarnings(parseConfig({ ...base, rules }), known).map((warning) => `${warning.rule}:${warning.code}`);

  test("patterns", () => {
    expect(patternsOverlap("agent:*", "agent:bot")).toBe(true);
    expect(patternsOverlap("agent:*", "user:*")).toBe(false);
    expect(patternsOverlap("a*", "ab*")).toBe(true);
    expect(patternCovers("agent:*", "agent:bot")).toBe(true);
    expect(patternCovers("agent:bot", "agent:*")).toBe(false);
    expect(patternCovers("a*", "ab*")).toBe(true);
  });

  test("tool patterns that match nothing or name another upstream", () => {
    expect(codes([{ upstreams: ["gh"], denyTools: ["gh__nope"] }])).toEqual(["0:pattern_matches_nothing"]);
    expect(codes([{ upstreams: ["gh"], denyTools: ["jira__x"] }])).toEqual(["0:pattern_outside_rule"]);
    expect(codes([{ upstreams: ["gh"], arguments: [{ tools: ["gh__nope*"], argument: "owner", deny: ["x"] }] }])).toEqual(["0:pattern_matches_nothing"]);
    // With no tool list, only the upstream part is checked.
    expect(codes([{ upstreams: ["gh"], denyTools: ["gh__nope"] }], new Map())).toEqual([]);
  });

  test("unknown and optional arguments", () => {
    expect(codes([{ upstreams: ["gh"], maxTier: "write", arguments: [{ tools: ["gh__*"], argument: "repo", allow: ["sand"] }] }])).toEqual(["0:unknown_argument"]);
    expect(codes([{ upstreams: ["gh"], maxTier: "write", arguments: [{ tools: ["gh__*"], argument: "owner", allow: ["nquandt"] }] }])).toEqual(["0:optional_argument_allow"]);
    expect(codes([{ upstreams: ["gh"], arguments: [{ tools: ["gh__get_repo"], argument: "owner", allow: ["nquandt"] }] }])).toEqual([]);
  });

  test("rejects overlapping rules that bypass argument filters", () => {
    expect(() =>
      parseConfig({
        ...base,
        rules: [
          { upstreams: ["gh"], maxTier: "read" },
          { match: { owner: "agent:*" }, upstreams: ["gh"], maxTier: "write", arguments: [{ tools: ["gh__get_repo", "gh__comment"], argument: "owner", allow: ["nquandt"] }] },
        ],
      }),
    ).toThrow(/argument filters must be identical/);
  });

  test("ignores filters for other upstreams when checking overlaps", () => {
    expect(() =>
      parseConfig({
        ...base,
        rules: [
          {
            match: { owner: "agent:*" },
            upstreams: ["gh", "jira"],
            arguments: [
              { tools: ["gh__*"], argument: "owner", allow: ["nquandt"] },
              { tools: ["jira__*"], argument: "project", allow: ["project-a"] },
            ],
          },
          { match: { owner: "agent:release" }, upstreams: ["gh"], arguments: [{ tools: ["gh__*"], argument: "owner", allow: ["nquandt"] }] },
        ],
      }),
    ).not.toThrow();
  });
  test("rules that add nothing, denyTools that leave out all, disjoint filtered rules", () => {
    expect(codes([{ upstreams: ["gh"], maxTier: "write" }, { match: { owner: "agent:*" }, upstreams: ["gh"] }])).toEqual(["1:rule_adds_nothing"]);
    expect(codes([{ upstreams: ["gh"] }, { upstreams: ["gh"] }])).toEqual(["1:rule_adds_nothing"]);
    expect(codes([{ upstreams: ["gh"], denyTools: ["gh__*"] }])).toEqual(["0:deny_tools_all"]);
    expect(codes([{ match: { owner: "user:*" }, upstreams: ["gh"] }, { match: { owner: "agent:*" }, upstreams: ["gh"], arguments: [{ tools: ["gh__get_repo"], argument: "owner", allow: ["x"] }] }])).toEqual([]);
  });
});

describe("the change preview", () => {
  const tools = new Map<string, KnownTool[]>([
    ["gh", [{ name: "gh__get_repo", tier: "read" }, { name: "gh__comment", tier: "write" }]],
  ]);
  const before = parseConfig({ upstreams: [{ name: "gh", url: "https://gh.example/mcp" }, { name: "jira", url: "https://jira.example/mcp" }], rules: [{ upstreams: ["gh"], maxTier: "read" }] });

  test("names the tools each caller gains, loses, or whose filters change", () => {
    const after = parseConfig({
      ...before,
      rules: [
        { match: { owner: "user:*" }, upstreams: ["gh", "jira"], maxTier: "write" },
        { match: { owner: "agent:*" }, upstreams: ["gh"], arguments: [{ tools: ["gh__*"], argument: "owner", allow: ["x"] }] },
      ],
    });
    const preview = previewChanges(before, after, [
      { owner: "user:u", interface: "direct", attributes: {}, profile: null },
      { owner: "agent:bot", interface: "sand", attributes: {}, profile: null },
      { owner: "service:s", interface: "direct", attributes: {}, profile: null },
    ], tools);
    expect(preview.map((item) => item.caller.owner)).toEqual(["user:u", "agent:bot", "service:s"]);
    expect(preview[0]!.changes).toEqual([
      { upstream: "gh", tool: "gh__comment", before: null, after: "write" },
      { upstream: "jira", tool: null, before: null, after: "write" },
    ]);
    expect(preview[1]!.changes).toEqual([{ upstream: "gh", tool: "gh__get_repo", before: "read", after: "read", filters: { before: [], after: ["rule 2: owner allow x"] } }]);
    expect(preview[2]!.changes).toEqual([{ upstream: "gh", tool: "gh__get_repo", before: "read", after: null }]);
  });
});

test("the JSON Schema of rules and profiles has the descriptions", () => {
  const schema = JSON.stringify(rulesJsonSchema());
  expect(schema).toContain('"denyTools"');
  expect(schema).toContain("Limits on argument values");
  expect(schema).toContain('"ignoreCase"');
});

describe("azure_devops_twice", () => {
  const remote = { name: "ado", url: "https://mcp.dev.azure.com/contoso", credential: { kind: "per-user" } };
  const sidecar = { name: "adolocal", url: "http://127.0.0.1:8090/mcp/contoso", preset: "azure-devops-local", credential: { kind: "per-user" } };
  const codes = (upstreams: unknown[]) => configWarnings(parseConfig({ upstreams, rules: [] })).map((warning) => warning.code);

  test("warns when the remote server and the sidecar are both upstreams", () => {
    expect(codes([remote, sidecar])).toEqual(["azure_devops_twice"]);
  });

  test("one Azure DevOps upstream is fine", () => {
    expect(codes([remote])).toEqual([]);
    expect(codes([{ ...sidecar, name: "ado" }])).toEqual([]);
  });
});
