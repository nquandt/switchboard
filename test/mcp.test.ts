import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from "jose";
import { MemoryAuditSink } from "../src/audit.ts";
import { AGENT_ROLE, AuthError, Authenticators, DevAuth, EntraAgentAuth, EntraUserAuth, RELAY_ROLE, SandRelayAuth, USER_SCOPE, sandCaller } from "../src/auth.ts";
import { parseConfig } from "../src/config.ts";
import { MemoryCredentialStore } from "../src/credentials.ts";
import { Gateway } from "../src/gateway.ts";
import { router } from "../src/server.ts";
import { fakeUpstream } from "./fake-upstream.ts";

const emptyGateway = new Gateway({
  config: parseConfig({}),
  credentials: new MemoryCredentialStore(),
  audit: new MemoryAuditSink(),
  log: () => {},
});

function post(
  handler: (request: Request) => Promise<Response>,
  body: unknown,
  headers: Record<string, string> = {},
  path = "/mcp",
) {
  return handler(
    new Request(`http://switchboard${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify(body),
    }),
  );
}

describe("the MCP endpoint", () => {
  const handler = router({ auth: new Authenticators([new DevAuth()]), gateway: emptyGateway, version: "0.0.0" });
  const sand = { "x-sand-user": "user-1" };

  test("initialize negotiates the protocol version", async () => {
    const params = { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "test", version: "1" } };
    const answer = await post(handler, { jsonrpc: "2.0", id: 1, method: "initialize", params }, sand);
    const json = (await answer.json()) as { result: { protocolVersion: string; serverInfo: { name: string } } };
    expect(json.result.protocolVersion).toBe("2025-03-26");
    expect(json.result.serverInfo.name).toBe("switchboard");
  });

  test("a notification gets 202, GET gets 405, an unknown method -32601", async () => {
    expect((await post(handler, { jsonrpc: "2.0", method: "notifications/initialized" }, sand)).status).toBe(202);
    expect((await handler(new Request("http://switchboard/mcp"))).status).toBe(405);
    const json = (await (await post(handler, { jsonrpc: "2.0", id: 2, method: "nope" }, sand)).json()) as { error: { code: number } };
    expect(json.error.code).toBe(-32601);
  });

  test("GET /v1/version needs no sign-in and gives the version, the API version and what it needs", async () => {
    const answer = await handler(new Request("http://switchboard/v1/version"));
    expect(answer.status).toBe(200);
    expect(await answer.json()).toEqual({ version: "0.0.0", api: 1, requires: {} });
    expect((await handler(new Request("http://switchboard/v1/version", { method: "POST" }))).status).toBe(405);
  });

  test("a caller is required, and other paths are 404", async () => {
    expect((await post(handler, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);
    expect((await post(handler, { jsonrpc: "2.0", id: 1, method: "ping" }, sand, "/other")).status).toBe(404);
  });
});

test("sand and a direct harness see the same tools through the same endpoint", async () => {
  const upstream = fakeUpstream();
  try {
    const gateway = new Gateway({
      config: parseConfig({
        upstreams: [{ name: "gh", url: upstream.url }],
        rules: [{ upstreams: ["gh"], maxTier: "read" }],
        profiles: { none: { upstreams: [] } },
      }),
      credentials: new MemoryCredentialStore(),
      audit: new MemoryAuditSink(),
      log: () => {},
    });
    const handler = router({ auth: new Authenticators([new DevAuth()]), gateway, version: "0.0.0" });
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    const names = async (headers: Record<string, string>, path?: string) =>
      ((await (await post(handler, list, headers, path)).json()) as { result: { tools: { name: string }[] } }).result.tools.map(
        (tool) => tool.name,
      );
    const meta = ["tool_search", "call_tool"];
    expect(await names({ "x-sand-user": "u", "x-sand-labels": '{"kind":"lead"}' }, "/mcp?load=gh__*")).toEqual(["gh__search", ...meta]);
    expect(await names({ "x-switchboard-user": "u" }, "/mcp?load=gh__*")).toEqual(["gh__search", ...meta]);
    expect(await names({ "x-switchboard-user": "u" }, "/mcp/none?load=gh__*")).toEqual(meta);
  } finally {
    upstream.stop();
  }
});

test("an SDK client works end to end through switchboard to an SDK upstream", async () => {
  const upstream = fakeUpstream({ sse: true });
  const gateway = new Gateway({
    config: parseConfig({ upstreams: [{ name: "gh", url: upstream.url }], rules: [{ upstreams: ["gh"], maxTier: "write" }] }),
    credentials: new MemoryCredentialStore(),
    audit: new MemoryAuditSink(),
    log: () => {},
  });
  const http = Bun.serve({ port: 0, fetch: router({ auth: new Authenticators([new DevAuth()]), gateway, version: "0.0.0" }) });
  const client = new Client({ name: "harness", version: "1" });
  try {
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://localhost:${http.port}/mcp?load=gh__*`), {
        requestInit: { headers: { "x-switchboard-user": "user-1" } },
      }),
    );
    expect(client.getServerVersion()?.name).toBe("switchboard");
    const { tools } = await client.listTools();
    expect(tools.map((tool) => [tool.name, tool._meta?.["switchboard/tier"]])).toEqual([
      ["gh__search", "read"],
      ["gh__comment", "write"],
      ["tool_search", undefined],
      ["call_tool", undefined],
    ]);
    const result = await client.callTool({ name: "gh__comment", arguments: { body: "hi" } });
    expect(JSON.stringify(result.content)).toContain('called comment {\\"body\\":\\"hi\\"}');
  } finally {
    await client.close();
    http.stop(true);
    upstream.stop();
  }
});

describe("Entra adapters", async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" };
  const keys = createLocalJWKSet({ keys: [jwk] });
  const settings = { tenantId: "tenant", audience: "api://switchboard" };
  const auth = new Authenticators([
    new SandRelayAuth({ ...settings, callerAppId: "sand-app" }, keys),
    new EntraUserAuth(settings, keys),
  ]);
  const handler = router({
    auth,
    gateway: emptyGateway,
    version: "0.0.0",
    publicUrl: "https://sb.example.com",
    protectedResource: { tenantId: "tenant", scope: `api://switchboard/${USER_SCOPE}` },
  });

  const sign = (claims: Record<string, unknown>) =>
    new SignJWT({ tid: "tenant", ...claims })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer("https://login.microsoftonline.com/tenant/v2.0")
      .setAudience("api://switchboard")
      .setExpirationTime("5m")
      .sign(privateKey);
  const relayToken = (claims: Record<string, unknown> = {}) => sign({ azp: "sand-app", idtyp: "app", roles: [RELAY_ROLE], ...claims });
  const userToken = (claims: Record<string, unknown> = {}) => sign({ azp: "claude-code", oid: "user-2", scp: USER_SCOPE, ...claims });

  const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
  const bearer = async (token: Promise<string>) => ({ authorization: `Bearer ${await token}`, "x-sand-user": "user-1" });

  test("accepts Sand's relay token and a person's token on the same endpoint", async () => {
    expect((await post(handler, ping, await bearer(relayToken()))).status).toBe(200);
    expect((await post(handler, ping, await bearer(userToken()))).status).toBe(200);
  });

  test("accepts Sand's relay token with no idtyp (an optional claim that the API app may not send)", async () => {
    const noIdtyp = relayToken({ idtyp: undefined, oid: "mi-oid", sub: "mi-oid" });
    expect((await post(handler, ping, await bearer(noIdtyp))).status).toBe(200);
    // Without idtyp, a token whose oid is not its sub is not an app token.
    const notApp = relayToken({ idtyp: undefined, oid: "a", sub: "b" });
    const refused = await post(handler, ping, await bearer(notApp));
    expect(refused.status).toBe(401);
    expect(await refused.text()).toContain("app sand-app, token type unknown");
  });

  test("refuses another app, a missing role and a missing scope", async () => {
    expect((await post(handler, ping, await bearer(relayToken({ azp: "other" })))).status).toBe(401);
    expect((await post(handler, ping, await bearer(relayToken({ roles: [] })))).status).toBe(403);
    expect((await post(handler, ping, await bearer(userToken({ scp: "Other.Scope" })))).status).toBe(403);
  });

  test("a 401 points the harness to the sign-in metadata", async () => {
    const answer = await post(handler, ping);
    expect(answer.status).toBe(401);
    expect(answer.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://sb.example.com/.well-known/oauth-protected-resource"',
    );
    const metadata = (await (await handler(new Request("http://sb/.well-known/oauth-protected-resource/mcp"))).json()) as Record<
      string,
      unknown
    >;
    expect(metadata).toMatchObject({
      resource: "https://sb.example.com/mcp",
      authorization_servers: ["https://login.microsoftonline.com/tenant/v2.0"],
      scopes_supported: [`api://switchboard/${USER_SCOPE}`],
    });
  });

  test("a person's token cannot claim sand facts", async () => {
    const upstream = fakeUpstream();
    try {
      const gateway = new Gateway({
        config: parseConfig({
          upstreams: [{ name: "gh", url: upstream.url }],
          rules: [{ match: { "label.kind": "lead" }, upstreams: ["gh"], maxTier: "read" }],
        }),
        credentials: new MemoryCredentialStore(),
        audit: new MemoryAuditSink(),
        log: () => {},
      });
      const h = router({ auth, gateway, version: "0.0.0" });
      const headers = { authorization: `Bearer ${await userToken()}`, "x-sand-user": "user-1", "x-sand-labels": '{"kind":"lead"}' };
      const json = (await (await post(h, { jsonrpc: "2.0", id: 1, method: "tools/list" }, headers, "/mcp?load=*")).json()) as {
        result: { tools: { name: string }[] };
      };
      expect(json.result.tools.map((tool) => tool.name)).toEqual(["tool_search", "call_tool"]);
    } finally {
      upstream.stop();
    }
  });
});

test("with no public address, the sign-in metadata uses the address of the request", async () => {
  const handler = router({
    auth: new Authenticators([]),
    gateway: emptyGateway,
    version: "0.0.0",
    protectedResource: { tenantId: "tenant", scope: "api://switchboard/Switchboard.Use" },
  });
  const answer = await handler(
    new Request("http://10.0.0.5:8080/mcp", {
      method: "POST",
      headers: { "x-forwarded-proto": "https", host: "sb.azurecontainerapps.io", "content-type": "application/json" },
      body: "{}",
    }),
  );
  expect(answer.status).toBe(401);
  expect(answer.headers.get("www-authenticate")).toBe(
    'Bearer resource_metadata="https://sb.azurecontainerapps.io/.well-known/oauth-protected-resource"',
  );
  const metadata = (await (
    await handler(new Request("http://10.0.0.5:8080/.well-known/oauth-protected-resource", { headers: { "x-forwarded-proto": "https", host: "sb.azurecontainerapps.io" } }))
  ).json()) as { resource: string };
  expect(metadata.resource).toBe("https://sb.azurecontainerapps.io/mcp");
});

test("/ready shows the handoff state", async () => {
  const handler = router({
    auth: new Authenticators([]),
    gateway: emptyGateway,
    version: "0.0.0",
    ready: () => ({ ready: false, role: "starting", epoch: 0 }),
  });
  expect((await handler(new Request("http://sb/ready"))).status).toBe(503);
});

describe("the toolbox", () => {
  const meta = ["tool_search", "call_tool"];
  async function setupToolbox() {
    const upstream = fakeUpstream();
    const gateway = new Gateway({
      config: parseConfig({ upstreams: [{ name: "gh", url: upstream.url }], rules: [{ upstreams: ["gh"], maxTier: "read" }] }),
      credentials: new MemoryCredentialStore(),
      audit: new MemoryAuditSink(),
      log: () => {},
    });
    const handler = router({ auth: new Authenticators([new DevAuth()]), gateway, version: "0.0.0" });
    const person = { "x-switchboard-user": "u" };
    const rpc = async (method: string, params: unknown, path = "/mcp") =>
      ((await (await post(handler, { jsonrpc: "2.0", id: 1, method, params }, person, path)).json()) as { result: any }).result;
    const names = async (path: string) => ((await rpc("tools/list", {}, path)).tools as { name: string }[]).map((tool) => tool.name);
    return { upstream, rpc, names };
  }

  test("with no load pattern, tools/list has only the meta-tools", async () => {
    const { upstream, names } = await setupToolbox();
    try {
      expect(await names("/mcp")).toEqual(meta);
    } finally {
      upstream.stop();
    }
  });

  test("load patterns give the matching tools the rules allow, never more", async () => {
    const { upstream, names } = await setupToolbox();
    try {
      expect(await names("/mcp?load=gh__search")).toEqual(["gh__search", ...meta]);
      // gh__comment is a write tool: the read rule refuses it, also for a pattern that matches it.
      expect(await names("/mcp?load=gh__*")).toEqual(["gh__search", ...meta]);
      expect(await names("/mcp?load=gh__comment,other__*&load=*search")).toEqual(["gh__search", ...meta]);
      expect(await names("/mcp?load=nothing__*")).toEqual(meta);
      // An invalid pattern is left out.
      expect(await names("/mcp?load=gh__(.*)")).toEqual(meta);
    } finally {
      upstream.stop();
    }
  });

  test("tool_search finds an allowed tool with its schema and tier", async () => {
    const { upstream, rpc } = await setupToolbox();
    try {
      const result = await rpc("tools/call", { name: "tool_search", arguments: { query: "search" } });
      const found = result.structuredContent.tools as { name: string; inputSchema: unknown; _meta: Record<string, unknown> }[];
      expect(found.map((tool) => tool.name)).toEqual(["gh__search"]);
      expect(found[0]!.inputSchema).toBeDefined();
      expect(found[0]!._meta["switchboard/tier"]).toBe("read");
      const none = await rpc("tools/call", { name: "tool_search", arguments: { query: "comment" } });
      expect(none.structuredContent.tools).toEqual([]);
      expect(none.content[0].text).toContain("No tool matches");
    } finally {
      upstream.stop();
    }
  });

  test("call_tool and a direct call reach a tool that is not in the list; the rules still refuse", async () => {
    const { upstream, rpc } = await setupToolbox();
    try {
      const viaMeta = await rpc("tools/call", { name: "call_tool", arguments: { name: "gh__search", arguments: { q: "x" } } });
      expect(viaMeta.isError).toBeFalsy();
      expect(JSON.stringify(viaMeta.content)).toContain("called search");
      const direct = await rpc("tools/call", { name: "gh__search", arguments: {} });
      expect(direct.isError).toBeFalsy();
      const refused = await rpc("tools/call", { name: "call_tool", arguments: { name: "gh__comment", arguments: {} } });
      expect(refused.isError).toBe(true);
      const invalid = await rpc("tools/call", { name: "call_tool", arguments: { name: "call_tool" } });
      expect(invalid.structuredContent.code).toBe("invalid_arguments");
      const badArgs = await rpc("tools/call", { name: "call_tool", arguments: { name: "gh__search", arguments: [1] } });
      expect(badArgs.structuredContent.code).toBe("invalid_arguments");
    } finally {
      upstream.stop();
    }
  });
});

describe("x-sand-profile: the profile that Sand fixed for the session", async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" }] });
  const settings = { tenantId: "tenant", audience: "api://switchboard" };
  const auth = new Authenticators([
    new SandRelayAuth({ ...settings, callerAppId: "sand-app" }, keys),
    new EntraAgentAuth({ ...settings, identities: [{ name: "release-bot", clientId: "bot-client" }] }, keys),
    new EntraUserAuth(settings, keys),
  ]);
  const sign = (claims: Record<string, unknown>) =>
    new SignJWT({ tid: "tenant", ...claims })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer("https://login.microsoftonline.com/tenant/v2.0")
      .setAudience("api://switchboard")
      .setExpirationTime("5m")
      .sign(privateKey);
  const relay = async (headers: Record<string, string> = {}) => ({
    authorization: `Bearer ${await sign({ azp: "sand-app", idtyp: "app", roles: [RELAY_ROLE] })}`,
    "x-sand-principal": "agent:release-bot",
    "x-sand-session": "ses-1",
    ...headers,
  });
  const person = async (headers: Record<string, string> = {}) => ({
    authorization: `Bearer ${await sign({ azp: "claude-code", oid: "user-2", scp: USER_SCOPE })}`,
    ...headers,
  });
  const agent = async (headers: Record<string, string> = {}) => ({
    authorization: `Bearer ${await sign({ azp: "bot-client", idtyp: "app", roles: [AGENT_ROLE] })}`,
    ...headers,
  });
  const meta = ["tool_search", "call_tool"];
  const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };

  async function setup() {
    const upstream = fakeUpstream();
    const audit = new MemoryAuditSink();
    const gateway = new Gateway({
      config: parseConfig({
        upstreams: [{ name: "gh", url: upstream.url }],
        rules: [{ upstreams: ["gh"], maxTier: "read" }],
        profiles: { none: { upstreams: [] }, all: {} },
      }),
      credentials: new MemoryCredentialStore(),
      audit,
      log: () => {},
    });
    const handler = router({ auth, gateway, version: "0.0.0" });
    const names = async (headers: Record<string, string>, path = "/mcp") => {
      const answer = await post(handler, list, headers, `${path}?load=gh__*`);
      expect(answer.status).toBe(200);
      return ((await answer.json()) as { result: { tools: { name: string }[] } }).result.tools.map((tool) => tool.name);
    };
    return { upstream, audit, handler, names };
  }

  test("header only: the header is the caller's profile", async () => {
    const { upstream, names } = await setup();
    try {
      expect(await names(await relay())).toEqual(["gh__search", ...meta]);
      expect(await names(await relay({ "x-sand-profile": "none" }))).toEqual(meta);
      expect(await names(await relay({ "x-sand-profile": "all" }))).toEqual(["gh__search", ...meta]);
    } finally {
      upstream.stop();
    }
  });

  test("an unknown profile from the header grants nothing", async () => {
    const { upstream, names } = await setup();
    try {
      expect(await names(await relay({ "x-sand-profile": "ghost" }))).toEqual(meta);
    } finally {
      upstream.stop();
    }
  });

  test("path only: unchanged", async () => {
    const { upstream, names } = await setup();
    try {
      expect(await names(await relay(), "/mcp/none")).toEqual(meta);
      expect(await names(await relay(), "/mcp/all")).toEqual(["gh__search", ...meta]);
    } finally {
      upstream.stop();
    }
  });

  test("the same profile in the path and the header is fine", async () => {
    const { upstream, audit, names } = await setup();
    try {
      expect(await names(await relay({ "x-sand-profile": "all" }), "/mcp/all")).toEqual(["gh__search", ...meta]);
      expect(await names(await relay({ "x-sand-profile": "none" }), "/mcp/none")).toEqual(meta);
      expect(audit.records.filter((record) => record.event === "request.denied")).toEqual([]);
    } finally {
      upstream.stop();
    }
  });

  test("another profile in the path is refused with profile_mismatch (403) and an audit record", async () => {
    const { upstream, audit, handler } = await setup();
    try {
      // The path can neither widen the session's profile nor pick another one.
      for (const [fixed, path] of [["none", "all"], ["all", "none"]] as const) {
        const answer = await post(handler, list, await relay({ "x-sand-profile": fixed, "x-sand-request-id": `req-${fixed}` }), `/mcp/${path}`);
        expect(answer.status).toBe(403);
        const json = (await answer.json()) as { error: string; reason: string };
        expect(json.reason).toBe("profile_mismatch");
        expect(json.error).toContain(fixed);
      }
      expect(audit.records.map(({ at: _at, ...record }) => record)).toEqual(
        (["none", "all"] as const).map((fixed) => ({
          event: "request.denied" as const,
          owner: "agent:release-bot",
          userId: null,
          interface: "sand",
          attributes: { interface: "sand", owner: "agent:release-bot", "sand.session": "ses-1" },
          profile: fixed === "none" ? "all" : "none",
          requestId: `req-${fixed}`,
          upstream: "",
          tool: "",
          tier: null,
          outcome: "denied" as const,
          ms: 0,
          detail: { reason: "profile_mismatch", sandProfile: fixed },
        })),
      );
    } finally {
      upstream.stop();
    }
  });

  test("a value that is not a profile name is 401, as the other bad sand headers", async () => {
    const { upstream, audit, handler } = await setup();
    try {
      for (const bad of ["None", "no profile", "-x", "a".repeat(33), "x/y"]) {
        const answer = await post(handler, list, await relay({ "x-sand-profile": bad }), "/mcp");
        expect(answer.status).toBe(401);
        expect(((await answer.json()) as { error: string }).error).toContain("x-sand-profile");
      }
      expect(audit.records).toEqual([]);
    } finally {
      upstream.stop();
    }
  });

  test("a person's token and an agent identity's token ignore the header", async () => {
    const { upstream, names } = await setup();
    try {
      for (const caller of [person, agent]) {
        expect(await names(await caller({ "x-sand-profile": "none" }))).toEqual(["gh__search", ...meta]);
        expect(await names(await caller({ "x-sand-profile": "Not Valid" }))).toEqual(["gh__search", ...meta]);
        // The path still narrows, and no mismatch is checked.
        expect(await names(await caller({ "x-sand-profile": "all" }), "/mcp/none")).toEqual(meta);
      }
    } finally {
      upstream.stop();
    }
  });

  test("a dev direct caller ignores the header", async () => {
    const dev = new Authenticators([new DevAuth()]);
    const headers = { "x-switchboard-user": "u", "x-sand-profile": "none" };
    expect(await dev.authenticate(new Request("http://sb/mcp/all", { headers }), "all")).toMatchObject({ interface: "direct", profile: "all" });
    expect((await dev.authenticate(new Request("http://sb/mcp", { headers }), null)).profile).toBeNull();
  });

  test("sandCaller: the profile from the header, the path, or a refusal", () => {
    const request = (headers: Record<string, string>, profile: string | null) => ({ headers: new Headers({ "x-sand-user": "u", ...headers }), token: null, profile });
    expect(sandCaller(request({ "x-sand-profile": "review" }, null)).profile).toBe("review");
    expect(sandCaller(request({}, "review")).profile).toBe("review");
    expect(sandCaller(request({ "x-sand-profile": "" }, null)).profile).toBeNull();
    expect(sandCaller(request({ "x-sand-profile": "review" }, "review")).profile).toBe("review");
    let refused: unknown;
    try {
      sandCaller(request({ "x-sand-profile": "review" }, "ops"));
    } catch (error) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(AuthError);
    expect((refused as AuthError).status).toBe(403);
    expect((refused as AuthError).refusal).toMatchObject({ reason: "profile_mismatch", caller: { owner: "user:u", profile: "ops" } });
  });
});
