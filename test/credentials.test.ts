import { afterEach, describe, expect, test } from "bun:test";
import { createLocalJWKSet, exportJWK, generateKeyPair, jwtVerify, SignJWT } from "jose";
import { MemoryAuditSink } from "../src/audit.ts";
import { AGENT_ROLE, Authenticators, EntraAgentAuth, UPSTREAM_TOKEN_HEADER, type Caller } from "../src/auth.ts";
import { credentialFor, parseConfig, type UpstreamConfig } from "../src/config.ts";
import { CredentialMissing, MemoryCredentialStore } from "../src/credentials.ts";
import { Gateway } from "../src/gateway.ts";
import { OAuthFlows } from "../src/oauth.ts";
import { explainGrants, toolGrant } from "../src/policy.ts";

import { entraOAuthClients, ManagedIdentity, TokenBroker, TokenError } from "../src/tokens.ts";
import { renderPreset } from "../src/presets.ts";
import { fakeUpstream, type FakeUpstream } from "./fake-upstream.ts";
import { SqliteDb } from "../src/db.ts";
import { openTestDb } from "./test-db.ts";

/** The database of OAuth flows that a test never starts: always a memory database, so it does not take the place of the test database. */
const unusedDb = () => SqliteDb.open(":memory:");

const person: Caller = { owner: "user:u1", userId: "u1", interface: "direct", attributes: { interface: "direct", owner: "user:u1" }, profile: null, requestId: null };
const agent = (extra: Partial<Caller> = {}): Caller => ({
  owner: "agent:release-bot",
  userId: null,
  interface: "sand",
  attributes: { interface: "sand", owner: "agent:release-bot" },
  profile: null,
  requestId: null,
  ...extra,
});

let servers: FakeUpstream[] = [];
afterEach(() => {
  for (const server of servers) server.stop();
  servers = [];
});

describe("configuration", () => {
  test("credential is the short form of credentials, and the parsed form parses again", () => {
    const config = parseConfig({ upstreams: [{ name: "a", url: "https://a.example.com/mcp", credential: { kind: "per-user" } }] });
    expect(config.upstreams[0]!.credentials).toEqual([{ owners: ["*"], kind: "per-user", header: "authorization", scheme: "Bearer" }]);
    expect(parseConfig(JSON.parse(JSON.stringify(config)))).toEqual(config);
    expect(parseConfig({ upstreams: [{ name: "b", url: "https://b.example.com/mcp" }] }).upstreams[0]!.credentials[0]!.kind).toBe("none");
  });

  test("refuses both forms, and a pattern with a '*' that is not at the end", () => {
    expect(() =>
      parseConfig({ upstreams: [{ name: "a", url: "https://a.example.com/mcp", credential: { kind: "none" }, credentials: [{ kind: "none" }] }] }),
    ).toThrow("both");
    expect(() => parseConfig({ upstreams: [{ name: "a", url: "https://a.example.com/mcp", credentials: [{ owners: ["*:x"], kind: "none" }] }] })).toThrow();
  });

  test("the first entry whose owners match serves the owner", () => {
    const upstream = parseConfig({
      upstreams: [
        {
          name: "gh",
          url: "https://gh.example.com/mcp",
          credentials: [
            { owners: ["user:*"], kind: "per-user" },
            { owners: ["agent:release-bot"], kind: "static", env: "RELEASE_TOKEN" },
          ],
        },
      ],
    }).upstreams[0]!;
    expect(credentialFor(upstream, "user:u1")?.kind).toBe("per-user");
    expect(credentialFor(upstream, "agent:release-bot")?.kind).toBe("static");
    expect(credentialFor(upstream, "agent:other")).toBeNull();
  });
});

describe("policy", () => {
  const config = parseConfig({
    upstreams: [{ name: "gh", url: "https://gh.example.com/mcp" }],
    rules: [
      { match: { owner: "user:*" }, upstreams: ["gh"], maxTier: "write" },
      { match: { owner: "agent:*" }, upstreams: ["gh"], maxTier: "write", denyTools: ["gh__merge_*", "gh__comment"] },
    ],
    profiles: { ro: { maxTier: "read" } },
  });

  test("owner patterns match, and denyTools narrows only its rule", () => {
    const people = explainGrants(config, { owner: "user:u1" }).get("gh")!;
    expect(people.rules).toEqual([0]);
    expect(toolGrant(people, "gh__merge_pull_request")).toBe("write");
    const agents = explainGrants(config, { owner: "agent:bot" }).get("gh")!;
    expect(agents.rules).toEqual([1]);
    expect(toolGrant(agents, "gh__merge_pull_request")).toBeUndefined();
    expect(toolGrant(agents, "gh__comment")).toBeUndefined();
    expect(toolGrant(agents, "gh__create_pull_request")).toBe("write");
    expect(explainGrants(config, { owner: "service:x" }).size).toBe(0);
  });

  test("another rule for the exact owner opens a denied tool; a profile still caps it", () => {
    const more = parseConfig({ ...config, rules: [...config.rules, { match: { owner: "agent:bot" }, upstreams: ["gh"], maxTier: "write" }] });
    const reason = explainGrants(more, { owner: "agent:bot" }).get("gh")!;
    expect(toolGrant(reason, "gh__comment")).toBe("write");
    expect(toolGrant(explainGrants(more, { owner: "agent:bot" }, "ro").get("gh")!, "gh__comment")).toBe("read");
  });

  test("the gateway leaves a denied tool out, names the rule, and refuses a call", async () => {
    const upstream = fakeUpstream();
    servers.push(upstream);
    const gateway = new Gateway({
      config: parseConfig({
        upstreams: [{ name: "gh", url: upstream.url }],
        rules: [{ match: { owner: "agent:*" }, upstreams: ["gh"], maxTier: "write", denyTools: ["gh__comment"] }],
      }),
      credentials: new MemoryCredentialStore(),
      audit: new MemoryAuditSink(),
      log: () => {},
    });
    const [view] = await gateway.explain(agent());
    expect(view!.tools.map((tool) => tool.name)).toEqual(["gh__search"]);
    expect(view!.denied).toEqual([{ name: "gh__comment", tier: "write", rules: [0] }]);
    const result = await gateway.callTool(agent(), "gh__comment", {});
    expect(result.structuredContent).toMatchObject({ code: "denied" });
  });
});

describe("credentials by owner", () => {
  test("a person uses their own token and an agent identity the token an admin set for it", async () => {
    const upstream = fakeUpstream();
    servers.push(upstream);
    const credentials = new MemoryCredentialStore();
    const gateway = new Gateway({
      config: parseConfig({
        upstreams: [
          {
            name: "gh",
            url: upstream.url,
            credentials: [
              { owners: ["user:*"], kind: "per-user" },
              { owners: ["agent:release-bot"], kind: "per-user" },
              { owners: ["agent:*"], kind: "static", env: "SHARED_BOT_TOKEN" },
            ],
          },
        ],
        rules: [{ upstreams: ["gh"] }],
      }),
      credentials,
      audit: new MemoryAuditSink(),
      env: { SHARED_BOT_TOKEN: "shared" },
      log: () => {},
    });
    await credentials.put("user:u1", "gh", "person-token");
    await credentials.put("agent:release-bot", "gh", "bot-token");
    await gateway.callTool(person, "gh__search", {});
    await gateway.callTool(agent(), "gh__search", {});
    await gateway.callTool(agent({ owner: "agent:other", attributes: { owner: "agent:other" } }), "gh__search", {});
    const used = new Set(upstream.calls.map((call) => call.authorization));
    expect(used).toEqual(new Set(["Bearer person-token", "Bearer bot-token", "Bearer shared"]));
  });
});

describe("entra", async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" }] });
  const sign = (claims: Record<string, unknown>, audience = "499b84ac-1321-427f-aa17-267ca6975798") =>
    new SignJWT({ tid: "tenant", idtyp: "app", azp: "bot-client", ...claims })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer("https://login.microsoftonline.com/tenant/v2.0")
      .setAudience(audience)
      .setExpirationTime("5m")
      .sign(privateKey);
  const upstream = parseConfig({
    upstreams: [{ name: "ado", url: "https://ado.example.com/mcp", credential: { kind: "entra", resource: "499b84ac-1321-427f-aa17-267ca6975798" } }],
  }).upstreams[0]!;
  const entry = upstream.credentials[0]!;
  const db = openTestDb();
  const store = new MemoryCredentialStore();
  const requests: URLSearchParams[] = [];
  const fakeFetch = async (_url: string, init?: RequestInit) => {
    const body = new URLSearchParams(String(init?.body));
    requests.push(body);
    if (body.get("assertion") === "bad") return Response.json({ error: "invalid_grant" }, { status: 400 });
    return Response.json({ access_token: `obo-${requests.length}`, expires_in: 3600 });
  };
  const settings = { tenantId: "tenant", clientId: "switchboard-api", clientAuth: async () => ({ client_secret: "s" }) };
  const oauth = new OAuthFlows({ db, credentials: store, clients: entraOAuthClients(settings) });
  const broker = new TokenBroker({ oauth, entra: settings, keys, fetch: fakeFetch });
  const resource = "499b84ac-1321-427f-aa17-267ca6975798";

  test("an agent identity's own token is checked and passed on", async () => {
    const token = await sign({});
    expect(await broker.accessToken(agent({ upstreamTokens: { [resource]: token }, agentClientId: "bot-client" }), upstream, entry)).toBe(token);
    // Sand vouches for an agent identity that switchboard does not know.
    expect(await broker.accessToken(agent({ upstreamTokens: { [resource]: token } }), upstream, entry)).toBe(token);
  });

  test("refuses a token of another app, another audience, a person's token, or an unknown agent off sand", async () => {
    const other = await sign({ azp: "other-client" });
    await expect(broker.accessToken(agent({ upstreamTokens: { [resource]: other }, agentClientId: "bot-client" }), upstream, entry)).rejects.toThrow("not of agent:release-bot");
    const wrongAudience = await sign({}, "https://graph.microsoft.com");
    await expect(broker.accessToken(agent({ upstreamTokens: { [resource]: wrongAudience } }), upstream, entry)).rejects.toThrow("not valid");
    const delegated = await sign({ idtyp: "user" });
    await expect(broker.accessToken(agent({ upstreamTokens: { [resource]: delegated } }), upstream, entry)).rejects.toThrow("not an app token");
    const token = await sign({});
    await expect(broker.accessToken(agent({ interface: "direct", upstreamTokens: { [resource]: token } }), upstream, entry)).rejects.toBeInstanceOf(TokenError);
    await expect(broker.accessToken(agent(), upstream, entry)).rejects.toBeInstanceOf(CredentialMissing);
  });

  test("a person on the direct interface: on-behalf-of, cached", async () => {
    requests.length = 0;
    const caller = { ...person, assertion: "person-token" };
    expect(await broker.accessToken(caller, upstream, entry)).toBe("obo-1");
    expect(await broker.accessToken(caller, upstream, entry)).toBe("obo-1");
    expect(requests).toHaveLength(1);
    expect(Object.fromEntries(requests[0]!)).toMatchObject({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      requested_token_use: "on_behalf_of",
      assertion: "person-token",
      client_id: "switchboard-api",
      client_secret: "s",
      scope: `${resource}/.default`,
    });
    await expect(broker.accessToken({ ...person, owner: "user:u2", assertion: "bad" }, upstream, entry)).rejects.toBeInstanceOf(CredentialMissing);
  });

  test("a person without their token (sand) uses the connection, and connects with Microsoft", async () => {
    await expect(broker.accessToken(person, upstream, entry)).rejects.toBeInstanceOf(CredentialMissing);
    expect(oauth.connects(upstream, "user:u1")).toBe(true);
    expect(oauth.connects(upstream, "agent:release-bot")).toBe(false);
    const url = new URL((await oauth.start("user:u1", upstream, "https://sb.example.com/connect/callback", null)).url);
    expect(url.origin + url.pathname).toBe("https://login.microsoftonline.com/tenant/oauth2/v2.0/authorize");
    expect(url.searchParams.get("scope")).toBe(`${resource}/.default offline_access`);
    await store.put("user:u1", "ado", JSON.stringify({ accessToken: "connected", refreshToken: "r", expiresAt: null, scope: null }));
    expect(await broker.accessToken(person, upstream, entry)).toBe("connected");
  });
});

describe("the agent adapter", async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const keys = createLocalJWKSet({ keys: [{ ...(await exportJWK(publicKey)), kid: "k1", alg: "RS256" }] });
  const auth = new Authenticators([new EntraAgentAuth({ tenantId: "tenant", audience: "api://switchboard", identities: [{ name: "release-bot", clientId: "bot-client" }] }, keys)]);
  const sign = (claims: Record<string, unknown>) =>
    new SignJWT({ tid: "tenant", idtyp: "app", azp: "bot-client", roles: [AGENT_ROLE], ...claims })
      .setProtectedHeader({ alg: "RS256", kid: "k1" })
      .setIssuer("https://login.microsoftonline.com/tenant/v2.0")
      .setAudience("api://switchboard")
      .setExpirationTime("5m")
      .sign(privateKey);
  const request = async (claims: Record<string, unknown>, headers: Record<string, string> = {}) =>
    new Request("http://sb/mcp", { headers: { authorization: `Bearer ${await sign(claims)}`, ...headers } });

  test("an agent identity's app token is agent:<name>, with its upstream tokens", async () => {
    const caller = await auth.authenticate(await request({}, { [UPSTREAM_TOKEN_HEADER]: "res-a=tok.a, res-b=tok.b" }), null);
    expect(caller).toMatchObject({ owner: "agent:release-bot", userId: null, interface: "direct", agentClientId: "bot-client" });
    expect(caller.upstreamTokens).toEqual({ "res-a": "tok.a", "res-b": "tok.b" });
  });

  test("needs the role, and is only for a known agent identity", async () => {
    await expect(auth.authenticate(await request({ roles: [] }), null)).rejects.toThrow(AGENT_ROLE);
    await expect(auth.authenticate(await request({ azp: "someone-else" }), null)).rejects.toThrow("not accepted");
  });
});

describe("github-app", async () => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const upstream: UpstreamConfig = parseConfig({
    upstreams: [
      {
        name: "gh",
        url: "https://api.githubcopilot.com/mcp/",
        credentials: [
          {
            owners: ["agent:*"],
            kind: "github-app",
            appId: "12345",
            keyUrl: "https://vault.vault.azure.net/keys/gh-app",
            installations: { "agent:release-*": 7, "agent:*": 9 },
            permissions: { contents: "read", pull_requests: "write" },
          },
        ],
      },
    ],
  }).upstreams[0]!;
  const entry = upstream.credentials[0]!;
  const asked: { url: string; jwt: string; body: unknown }[] = [];
  let now = Date.parse("2026-12-01T00:00:00Z");
  const broker = new TokenBroker({
    oauth: new OAuthFlows({ db: unusedDb(), credentials: new MemoryCredentialStore() }),
    signer: async (_keyUrl, data) => new Uint8Array(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey as CryptoKey, new Uint8Array(data))),
    fetch: async (url, init) => {
      const jwt = String((init?.headers as Record<string, string>).authorization).replace("Bearer ", "");
      asked.push({ url, jwt, body: JSON.parse(String(init?.body)) });
      return Response.json({ token: `ghs_${asked.length}`, expires_at: new Date(now + 3_600_000).toISOString() }, { status: 201 });
    },
    now: () => now,
  });

  test("an installation token for the owner's installation, from a JWT of the app, cached", async () => {
    expect(await broker.accessToken(agent(), upstream, entry)).toBe("ghs_1");
    expect(asked[0]!.url).toBe("https://api.github.com/app/installations/7/access_tokens");
    expect(asked[0]!.body).toEqual({ permissions: { contents: "read", pull_requests: "write" } });
    const { payload } = await jwtVerify(asked[0]!.jwt, publicKey, { currentDate: new Date(now) });
    expect(payload.iss).toBe("12345");
    expect(await broker.accessToken(agent(), upstream, entry)).toBe("ghs_1");
    expect(await broker.accessToken(agent({ owner: "agent:docs" }), upstream, entry)).toBe("ghs_2");
    expect(asked[1]!.url).toContain("/installations/9/");
    // Five minutes before it ends, a new one.
    now += 56 * 60_000;
    expect(await broker.accessToken(agent(), upstream, entry)).toBe("ghs_3");
  });

  test("no installation for the owner: no credential", async () => {
    await expect(broker.accessToken(person, upstream, entry)).rejects.toBeInstanceOf(CredentialMissing);
  });
});

describe("managed-identity", () => {
  const MI = "AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE";
  const upstream = parseConfig({
    upstreams: [
      {
        name: "ado",
        url: "https://mcp.dev.azure.com/contoso",
        credentials: [{ owners: ["agent:*"], kind: "managed-identity", clientId: MI, resource: "2a72489c-aab2-4b65-b93a-a91edccf33b8" }],
      },
    ],
  }).upstreams[0]!;
  const entry = upstream.credentials[0]!;

  test("the client ID is a GUID, kept in lower case", () => {
    expect(entry).toMatchObject({ kind: "managed-identity", clientId: MI.toLowerCase(), header: "authorization", scheme: "Bearer" });
    expect(() => parseConfig({ upstreams: [{ name: "x", url: "https://x.example.com/mcp", credential: { kind: "managed-identity", clientId: "ado-identity", resource: "r" } }] })).toThrow("GUID");
  });

  test("every agent identity gets a token of the same managed identity from the container endpoint, cached", async () => {
    const asked: URL[] = [];
    let now = Date.parse("2026-12-01T00:00:00Z");
    const fetchImpl = async (url: string, init?: RequestInit) => {
      expect((init?.headers as Record<string, string>)["x-identity-header"]).toBe("secret");
      asked.push(new URL(url));
      return Response.json({ access_token: `mi_${asked.length}`, expires_on: String(Math.floor(now / 1000) + 3600) });
    };
    const identities = new Map<string, ManagedIdentity>();
    const broker = new TokenBroker({
      oauth: new OAuthFlows({ db: unusedDb(), credentials: new MemoryCredentialStore() }),
      managedIdentity: (clientId) => identities.get(clientId) ?? identities.set(clientId, new ManagedIdentity("http://identity.local/msi/token", "secret", clientId, fetchImpl, () => now)).get(clientId)!,
    });
    expect(await broker.accessToken(agent(), upstream, entry)).toBe("mi_1");
    expect(await broker.accessToken(agent({ owner: "agent:docs" }), upstream, entry)).toBe("mi_1");
    expect(asked).toHaveLength(1);
    expect(asked[0]!.searchParams.get("client_id")).toBe(MI.toLowerCase());
    expect(asked[0]!.searchParams.get("resource")).toBe("2a72489c-aab2-4b65-b93a-a91edccf33b8");
    now += 60 * 60_000;
    expect(await broker.accessToken(agent(), upstream, entry)).toBe("mi_2");
  });

  test("no managed identity in the container, or one that gives no token: no credential, with the reason", async () => {
    const oauth = new OAuthFlows({ db: unusedDb(), credentials: new MemoryCredentialStore() });
    const none = new TokenBroker({ oauth });
    await expect(none.accessToken(agent(), upstream, entry)).rejects.toThrow("no managed identity");
    const refused = new TokenBroker({
      oauth,
      managedIdentity: (clientId) => new ManagedIdentity("http://identity.local/msi/token", "secret", clientId, async () => new Response("no", { status: 400 })),
    });
    const error = await refused.accessToken(agent(), upstream, entry).catch((caught) => caught);
    expect(error).toBeInstanceOf(CredentialMissing);
    expect(error.message).toContain("assigned to the container app");
  });

  test("the Azure DevOps preset gives agent identities the managed identity only when it is set", () => {
    const people = renderPreset("azure-devops", { organization: "contoso" }).upstream.credentials;
    expect(people.map((item) => [item.owners, item.kind])).toEqual([[["user:*"], "entra"]]);
    const both = renderPreset("azure-devops", { organization: "contoso", agentManagedIdentity: MI }).upstream.credentials;
    expect(both[1]).toMatchObject({ owners: ["agent:*"], kind: "managed-identity", clientId: MI.toLowerCase(), resource: "2a72489c-aab2-4b65-b93a-a91edccf33b8" });
  });
});
