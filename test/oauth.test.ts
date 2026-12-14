import { afterEach, describe, expect, test } from "bun:test";
import { MemoryAuditSink } from "../src/audit.ts";
import { Authenticators, DevAuth, sandCaller, AuthError } from "../src/auth.ts";
import { parseConfig } from "../src/config.ts";
import { fileSource } from "../src/db.ts";
import { Gateway } from "../src/gateway.ts";
import { CredentialMissing } from "../src/credentials.ts";
import { TokenBroker } from "../src/tokens.ts";
import { OAuthDiscovery, REGISTRATION_OWNER } from "../src/discovery.ts";
import { OAuthFlows, oauthClients } from "../src/oauth.ts";
import { Sealer } from "../src/seal.ts";
import { router } from "../src/server.ts";
import { SqliteAuditSink, SqliteCredentialStore } from "../src/store.ts";
import { fakeUpstream, type FakeUpstream } from "./fake-upstream.ts";

/** A fake OAuth server: the token endpoint of an upstream. */
function fakeAuthServer() {
  const requests: Record<string, string>[] = [];
  let issued = 0;
  let refuseRefresh = false;
  let expiresIn = 3600;
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const form = Object.fromEntries(new URLSearchParams(await request.text()));
      requests.push(form);
      if (form.grant_type === "authorization_code") {
        if (form.code !== "good-code" || !form.code_verifier) return Response.json({ error: "invalid_grant" }, { status: 400 });
        issued++;
        return Response.json({ access_token: `access-${issued}`, refresh_token: "refresh-1", expires_in: expiresIn, token_type: "bearer" });
      }
      if (form.grant_type === "refresh_token") {
        if (refuseRefresh) return Response.json({ error: "invalid_grant" }, { status: 400 });
        issued++;
        // No new refresh token: the old one stays.
        return Response.json({ access_token: `access-${issued}`, expires_in: expiresIn });
      }
      return Response.json({ error: "unsupported_grant_type" }, { status: 400 });
    },
  });
  return {
    tokenUrl: `http://localhost:${server.port}/token`,
    requests,
    refuse: () => (refuseRefresh = true),
    lifetime: (seconds: number) => (expiresIn = seconds),
    stop: () => server.stop(true),
  };
}

let stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops) stop();
  stops = [];
});

async function setup() {
  const auth = fakeAuthServer();
  const upstream: FakeUpstream = fakeUpstream();
  stops.push(auth.stop, upstream.stop);
  let now = Date.parse("2026-12-01T00:00:00Z");
  const source = fileSource(":memory:");
  const credentials = new SqliteCredentialStore(source, await Sealer.fromBase64(Sealer.newKey()), () => new Date(now));
  const config = parseConfig({
    upstreams: [
      {
        name: "gh",
        url: upstream.url,
        credential: {
          kind: "oauth",
          authorizationUrl: "https://login.example.com/authorize",
          tokenUrl: auth.tokenUrl,
          clientId: "client-1",
          clientSecretEnv: "GH_CLIENT_SECRET",
          scopes: ["repo", "read:org"],
          authorizationParams: { prompt: "consent" },
        },
      },
    ],
    rules: [
      { upstreams: ["gh"], maxTier: "read" },
      { match: { owner: "agent:release-bot" }, upstreams: ["gh"], maxTier: "write" },
    ],
  });
  const oauth = new OAuthFlows({ source, credentials, env: { GH_CLIENT_SECRET: "shh" }, now: () => now });
  const audit = new SqliteAuditSink(source, () => {});
  const gateway = new Gateway({ config, credentials, tokens: new TokenBroker({ oauth }), audit, log: () => {}, now: () => now });
  const handler = router({
    auth: new Authenticators([new DevAuth()]),
    gateway,
    config,
    credentials,
    audit,
    oauth,
    version: "0",
    publicUrl: "https://switchboard.example.com",
    protectedResource: { tenantId: "t", scope: "api://x/Switchboard.Use" },
  });
  const call = (method: string, path: string, headers: Record<string, string> = {}, body?: unknown) =>
    handler(
      new Request(`http://switchboard${path}`, {
        method,
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  return { auth, upstream, oauth, credentials, gateway, audit, call, advance: (ms: number) => (now += ms) };
}

const person = { "x-switchboard-user": "User-1" };

type Call = Awaited<ReturnType<typeof setup>>["call"];

/** A started connect: the authorization URL, its state, and the browser's cookie (`name=value`) from the answer. */
interface Started {
  url: URL;
  state: string;
  cookie: string;
}

/** Start a connect as the person, as the web app's browser does. */
async function connect(call: Call, returnTo?: string): Promise<Started> {
  const response = await call("POST", "/api/me/connections/gh/connect", person, returnTo ? { returnTo } : undefined);
  expect(response.status).toBe(200);
  const url = new URL(((await response.json()) as { url: string }).url);
  const setCookie = response.headers.get("set-cookie")!;
  return { url, state: url.searchParams.get("state")!, cookie: setCookie.split(";")[0]! };
}

/** The upstream's redirect back to the callback, in a browser with the given cookie header (or none). */
function callback(call: Call, started: Started, query: string, cookie: string | null = started.cookie) {
  return call("GET", `/connect/callback?state=${encodeURIComponent(started.state)}&${query}`, cookie === null ? {} : { cookie });
}

describe("OAuth connect", () => {
  test("start gives an authorization URL with PKCE, the scopes and the redirect URI", async () => {
    const { call } = await setup();
    const { url } = await connect(call);
    expect(url.origin + url.pathname).toBe("https://login.example.com/authorize");
    const params = Object.fromEntries(url.searchParams);
    expect(params).toMatchObject({
      response_type: "code",
      client_id: "client-1",
      redirect_uri: "https://switchboard.example.com/connect/callback",
      scope: "repo read:org",
      code_challenge_method: "S256",
      prompt: "consent",
    });
    expect(params.state!.length).toBeGreaterThan(30);
    expect(params.code_challenge!.length).toBe(43);
  });

  test("the callback stores the tokens for the owner who started it; the upstream gets the access token", async () => {
    const { call, auth, upstream } = await setup();
    const started = await connect(call, "/app/connections");
    const answer = await callback(call, started, "code=good-code");
    expect(answer.status).toBe(303);
    // The cookie of the connect is removed.
    expect(answer.headers.get("set-cookie")).toMatch(/^__Host-switchboard-connect-[\w-]+=; Path=\/; Max-Age=0; HttpOnly; SameSite=Lax; Secure$/);
    expect(answer.headers.get("location")).toBe("/app/connections?connected=gh");
    expect(auth.requests[0]).toMatchObject({ grant_type: "authorization_code", client_id: "client-1", client_secret: "shh" });
    expect(auth.requests[0]!.redirect_uri).toBe("https://switchboard.example.com/connect/callback");

    const list = (await (await call("GET", "/api/me/connections", person)).json()) as { connections: unknown[] };
    expect(list.connections).toEqual([{ upstream: "gh", kind: "oauth", connect: "sign-in", connected: true, updatedAt: expect.any(String) }]);
    expect(JSON.stringify(list)).not.toContain("access-1");

    const result = (await (await call("POST", "/api/me/tools/call", person, { name: "gh__search", arguments: {} })).json()) as { isError?: boolean };
    expect(result.isError).toBeFalsy();
    expect(upstream.calls.at(-1)!.authorization).toBe("Bearer access-1");

    // A state works once.
    expect((await callback(call, started, "code=good-code")).status).toBe(400);
  });

  test("a bad or expired state, a refused code and an upstream error do not connect", async () => {
    const { call, advance } = await setup();
    expect((await call("GET", "/connect/callback?state=nope&code=good-code")).status).toBe(400);
    const refused = await connect(call);
    expect((await callback(call, refused, "code=bad-code")).status).toBe(400);
    const denied = await connect(call);
    const page = await callback(call, denied, "error=access_denied");
    expect(page.status).toBe(400);
    expect(await page.text()).toContain("access_denied");
    const late = await connect(call);
    advance(11 * 60_000);
    expect((await callback(call, late, "code=good-code")).status).toBe(400);
    const list = (await (await call("GET", "/api/me/connections", person)).json()) as { connections: { connected: boolean }[] };
    expect(list.connections[0]!.connected).toBe(false);
  });

  test("the start sets an HttpOnly, Secure, SameSite=Lax cookie for this connect only", async () => {
    const { call } = await setup();
    const response = await call("POST", "/api/me/connections/gh/connect", person);
    const setCookie = response.headers.get("set-cookie")!;
    expect(setCookie).toMatch(/^__Host-switchboard-connect-[\w-]+=[\w-]{43}; Path=\/; Max-Age=600; HttpOnly; SameSite=Lax; Secure$/);
    expect(response.headers.get("cache-control")).toBe("no-store");
    // The nonce is not in the URL that leaves switchboard.
    const { url } = (await response.json()) as { url: string };
    expect(url).not.toContain(setCookie.split(";")[0]!.split("=")[1]!);
    // Two connects side by side: two cookies, each with its own name.
    const [one, two] = [await connect(call), await connect(call)];
    expect(one.cookie.split("=")[0]).not.toBe(two.cookie.split("=")[0]);
  });

  test("the callback refuses a browser without the connect's cookie, or with another browser's, and stores nothing", async () => {
    const { call, auth, credentials } = await setup();
    const other = { "x-switchboard-user": "user-2" };
    const started = async (headers: Record<string, string>): Promise<Started> => {
      const response = await call("POST", "/api/me/connections/gh/connect", headers);
      const url = new URL(((await response.json()) as { url: string }).url);
      return { url, state: url.searchParams.get("state")!, cookie: response.headers.get("set-cookie")!.split(";")[0]! };
    };
    // The connect of user-2, finished in the browser of user-1: no cookie, then user-1's own cookie of another connect.
    const theirs = await started(other);
    const mine = await started(person);
    const noCookie = await callback(call, theirs, "code=good-code", null);
    expect(noCookie.status).toBe(400);
    expect(await noCookie.text()).toContain("not started in this browser");
    const theirsAgain = await started(other);
    expect((await callback(call, theirsAgain, "code=good-code", mine.cookie)).status).toBe(400);
    // The right cookie name with another value (another browser's nonce for this name).
    const third = await started(other);
    const forged = `${third.cookie.split("=")[0]}=${mine.cookie.split("=")[1]}`;
    expect((await callback(call, third, "code=good-code", forged)).status).toBe(400);
    // No code was traded and nothing was stored.
    expect(auth.requests).toHaveLength(0);
    expect(await credentials.get("user:user-2", "gh")).toBeNull();
    expect(await credentials.get("user:user-1", "gh")).toBeNull();
    // A refused state is used up: its own browser cannot finish it later.
    expect((await callback(call, third, "code=good-code")).status).toBe(400);
    // The right browser finishes its own connect, with the other cookies of the browser beside it.
    const answer = await callback(call, mine, "code=good-code", `other=1; ${theirs.cookie}; ${mine.cookie}`);
    expect(answer.status).toBe(200);
    expect(JSON.parse((await credentials.get("user:user-1", "gh"))!)).toMatchObject({ accessToken: "access-1" });
    expect(await credentials.get("user:user-2", "gh")).toBeNull();
  });

  test("returnTo is only a path of switchboard", async () => {
    const { call } = await setup();
    const started = await connect(call, "//evil.example.com/x");
    const answer = await callback(call, started, "code=good-code");
    expect(answer.status).toBe(200);
    expect(await answer.text()).toContain("is connected");
  });

  test("an access token near its end is refreshed once; a refused refresh removes the connection", async () => {
    const { call, auth, upstream, advance } = await setup();
    await callback(call, await connect(call), "code=good-code");
    advance(3600_000 - 30_000);
    const calls = await Promise.all([1, 2].map(() => call("POST", "/api/me/tools/call", person, { name: "gh__search" })));
    for (const answer of calls) expect(((await answer.json()) as { isError?: boolean }).isError).toBeFalsy();
    expect(auth.requests.filter((request) => request.grant_type === "refresh_token")).toHaveLength(1);
    expect(auth.requests.at(-1)).toMatchObject({ refresh_token: "refresh-1" });
    expect(upstream.calls.at(-1)!.authorization).toBe("Bearer access-2");

    // The kept refresh token works again; then the upstream refuses it.
    auth.refuse();
    advance(3600_000);
    const result = (await (await call("POST", "/api/me/tools/call", person, { name: "gh__search" })).json()) as { structuredContent: { code: string } };
    expect(result.structuredContent.code).toBe("credential_missing");
    const list = (await (await call("GET", "/api/me/connections", person)).json()) as { connections: { connected: boolean }[] };
    expect(list.connections[0]!.connected).toBe(false);
  });

  test("a caller that read the old tokens while a refresh ran does not refresh again", async () => {
    const { auth, credentials, gateway } = await setup();
    const start = Date.parse("2026-12-01T00:00:00Z");
    await credentials.put("user:u", "gh", JSON.stringify({ accessToken: "old", refreshToken: "refresh-1", expiresAt: start + 30_000, scope: null }));
    // The second caller reads the old tokens at once, and gets them only after the first refresh is done.
    let firstDone!: () => void;
    const done = new Promise<void>((resolve) => (firstDone = resolve));
    let reads = 0;
    const gated = {
      // The read is counted before its first await: the order of the calls, not of the decryptions.
      get: async (owner: string, upstream: string) => {
        const gate = ++reads === 2 ? done : null;
        const value = await credentials.get(owner, upstream);
        if (gate) await gate;
        return value;
      },
      put: (owner: string, upstream: string, secret: string) => credentials.put(owner, upstream, secret),
      delete: (owner: string, upstream: string) => credentials.delete(owner, upstream),
      update: (owner: string, upstream: string, secret: string) => credentials.update(owner, upstream, secret),
    };
    const oauth = new OAuthFlows({ source: fileSource(":memory:"), credentials: gated, env: { GH_CLIENT_SECRET: "shh" }, now: () => start });
    const upstream = gateway.config.upstreams[0]!;
    const first = oauth.accessToken("user:u", upstream);
    const second = oauth.accessToken("user:u", upstream);
    expect(await first).toBe("access-1");
    firstDone();
    expect(await second).toBe("access-1");
    expect(auth.requests.filter((request) => request.grant_type === "refresh_token")).toHaveLength(1);
  });

  test("a refresh that runs while the kill switch deletes the connection does not store its tokens", async () => {
    const { credentials, gateway } = await setup();
    const start = Date.parse("2026-12-01T00:00:00Z");
    await credentials.put("user:u", "gh", JSON.stringify({ accessToken: "old", refreshToken: "refresh-1", expiresAt: start + 30_000, scope: null }));
    let asked!: () => void;
    const tokenAsked = new Promise<void>((resolve) => (asked = resolve));
    let answer!: () => void;
    const answered = new Promise<void>((resolve) => (answer = resolve));
    const fetch = async () => {
      asked();
      await answered;
      return Response.json({ access_token: "new", refresh_token: "refresh-2", expires_in: 3600 });
    };
    const oauth = new OAuthFlows({ source: fileSource(":memory:"), credentials, env: { GH_CLIENT_SECRET: "shh" }, fetch, now: () => start });
    const token = oauth.accessToken("user:u", gateway.config.upstreams[0]!);
    await tokenAsked;
    expect(await credentials.deleteUpstream("gh")).toEqual(["user:u"]);
    answer();
    await expect(token).rejects.toBeInstanceOf(CredentialMissing);
    expect(await credentials.get("user:u", "gh")).toBeNull();
  });

  test("an OAuth upstream takes no secret, and a per-user one has no connect", async () => {
    const { call } = await setup();
    expect((await call("PUT", "/api/me/connections/gh", person, { secret: "x" })).status).toBe(400);
  });
});

describe("owners", () => {
  test("an agent sandbox uses the agent's connection, not the person's", async () => {
    const { call, credentials, upstream } = await setup();
    await credentials.put("agent:release-bot", "gh", JSON.stringify({ accessToken: "agent-token", refreshToken: null, expiresAt: null, scope: null }));
    const agent = { "x-sand-principal": "agent:release-bot", "x-sand-sandbox": "sbx-9" };
    const listed = (await (await call("POST", "/mcp?load=*", agent, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as {
      result: { tools: { name: string }[] };
    };
    // The owner rule gives the agent write tools too.
    expect(listed.result.tools.map((tool) => tool.name)).toContain("gh__comment");
    await call("POST", "/mcp", agent, { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "gh__search", arguments: {} } });
    expect(upstream.calls.at(-1)!.authorization).toBe("Bearer agent-token");

    // The person who started it has no connection of their own.
    const mine = (await (await call("POST", "/api/me/tools/call", person, { name: "gh__search" })).json()) as { structuredContent: { code: string } };
    expect(mine.structuredContent.code).toBe("credential_missing");
  });

  test("the owner comes from x-sand-principal, else x-sand-user, and must be <kind>:<id>", () => {
    const request = (headers: Record<string, string>) => ({ headers: new Headers(headers), token: null, profile: null });
    expect(sandCaller(request({ "x-sand-user": "ABC" }))).toMatchObject({ owner: "user:abc", userId: "abc" });
    expect(sandCaller(request({ "x-sand-user": "abc", "x-sand-principal": "Agent:Bot" }))).toMatchObject({
      owner: "agent:bot",
      userId: "abc",
      attributes: { owner: "agent:bot" },
    });
    expect(sandCaller(request({ "x-sand-principal": "service:planner" }))).toMatchObject({ owner: "service:planner", userId: null });
    expect(() => sandCaller(request({ "x-sand-principal": "no-kind" }))).toThrow(AuthError);
    expect(() => sandCaller(request({}))).toThrow(AuthError);
  });
});

describe("the person API", () => {
  test("tools come with the reason, the status and the tier; history is the person's own", async () => {
    const { call, credentials, audit } = await setup();
    const me = (await (await call("GET", "/api/me", person)).json()) as { owner: string };
    expect(me.owner).toBe("user:user-1");

    const before = (await (await call("GET", "/api/me/tools", person)).json()) as {
      upstreams: { upstream: string; status: string; credential: string; grant: { tier: string; rules: { index: number }[] }; tools: unknown[] }[];
    };
    expect(before.upstreams).toEqual([
      expect.objectContaining({ upstream: "gh", status: "credential_missing", credential: "oauth", tools: [] }),
    ]);
    expect(before.upstreams[0]!.grant).toMatchObject({ tier: "read", rules: [{ index: 0 }] });

    await credentials.put("user:user-1", "gh", JSON.stringify({ accessToken: "t", refreshToken: null, expiresAt: null, scope: null }));
    const after = (await (await call("GET", "/api/me/tools", person)).json()) as { upstreams: { status: string; tools: { name: string; tier: string }[] }[] };
    expect(after.upstreams[0]!.status).toBe("ok");
    expect(after.upstreams[0]!.tools.map((tool) => tool.name)).toEqual(["gh__search"]);

    await call("POST", "/api/me/tools/call", person, { name: "gh__search", arguments: { q: "x" } });
    await call("POST", "/api/me/tools/call", person, { name: "gh__comment" });
    await audit.flush();
    const history = (await (await call("GET", "/api/me/history", person)).json()) as { calls: { tool: string; outcome: string; attributes: Record<string, string> }[] };
    expect(history.calls.map((item) => [item.tool, item.outcome])).toEqual([
      ["comment", "denied"],
      ["search", "ok"],
    ]);
    expect(history.calls[0]!.attributes).toMatchObject({ interface: "direct", via: "web", owner: "user:user-1" });
    const other = (await (await call("GET", "/api/me/history", { "x-switchboard-user": "user-2" })).json()) as { calls: unknown[] };
    expect(other.calls).toEqual([]);
    expect((await call("POST", "/api/me/tools/call", person, { nope: 1 })).status).toBe(400);
    expect((await call("GET", "/api/me/tools?profile=nope", person)).status).toBe(404);
  });
});

describe("the web app", () => {
  test("its configuration is public, and /app/ serves the built files with the app as the fallback", async () => {
    const { mkdtempSync, writeFileSync, mkdirSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const dir = mkdtempSync(`${tmpdir()}/switchboard-web-`);
    mkdirSync(`${dir}/assets`);
    writeFileSync(`${dir}/index.html`, "<!doctype html><div id=root></div>");
    writeFileSync(`${dir}/assets/app-1.js`, "console.log(1)");
    const config = parseConfig({});
    const gateway = new Gateway({ config, credentials: new SqliteCredentialStore(fileSource(":memory:"), await Sealer.fromBase64(Sealer.newKey())), audit: new MemoryAuditSink() });
    const signIn = { tenantId: "t", clientId: "c", scope: "api://c/Switchboard.Use" };
    const handler = router({ auth: new Authenticators([new DevAuth()]), gateway, version: "9", web: { dir, signIn } });
    const get = (path: string) => handler(new Request(`https://switchboard.example.com${path}`));

    expect(await (await get("/api/config")).json()).toEqual({ version: "9", mcpUrl: "https://switchboard.example.com/mcp", mode: "entra", ...signIn });
    expect((await get("/")).headers.get("location")).toBe("https://switchboard.example.com/app/");
    const asset = await get("/app/assets/app-1.js");
    expect(await asset.text()).toBe("console.log(1)");
    expect(asset.headers.get("cache-control")).toContain("immutable");
    const page = await get("/app/some/route");
    expect(await page.text()).toContain("id=root");
    expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    const dev = router({ auth: new Authenticators([new DevAuth()]), gateway, version: "9", web: { dir: null, signIn: null } });
    expect(((await dev(new Request("http://x/api/config")).then((r) => r.json())) as { mode: string }).mode).toBe("dev");
    expect((await dev(new Request("http://x/app/"))).status).toBe(404);
  });
});

describe("the public address", () => {
  /** An authorization server with dynamic client registration (RFC 7591), as in admin.test.ts. */
  function dcrServer() {
    const registered: { redirect_uris: string[] }[] = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      if (url === "https://mcp.example.com/.well-known/oauth-protected-resource/v1/mcp") {
        return Response.json({ resource: "https://mcp.example.com/v1/mcp", authorization_servers: ["https://auth.example.com"] });
      }
      if (url === "https://auth.example.com/.well-known/oauth-authorization-server") {
        return Response.json({
          issuer: "https://auth.example.com",
          authorization_endpoint: "https://auth.example.com/authorize",
          token_endpoint: "https://auth.example.com/token",
          registration_endpoint: "https://auth.example.com/register",
        });
      }
      if (url === "https://auth.example.com/register") {
        registered.push(JSON.parse(String(init?.body)));
        return Response.json({ client_id: `dyn-${registered.length}` }, { status: 201 });
      }
      return new Response(null, { status: 404 });
    };
    return { registered, fetchImpl };
  }

  async function discoverSetup(publicUrl: string | undefined) {
    const dcr = dcrServer();
    const source = fileSource(":memory:");
    const credentials = new SqliteCredentialStore(source, await Sealer.fromBase64(Sealer.newKey()));
    const discovery = new OAuthDiscovery(credentials, { fetch: dcr.fetchImpl });
    const oauth = new OAuthFlows({ source, credentials, clients: oauthClients({}, undefined, discovery.client) });
    const config = parseConfig({
      upstreams: [{ name: "jira", url: "https://mcp.example.com/v1/mcp", credentials: [{ owners: ["user:*"], kind: "oauth", discover: true }] }],
      rules: [{ upstreams: ["jira"], maxTier: "read" }],
    });
    const gateway = new Gateway({ config, credentials, audit: new MemoryAuditSink(), log: () => {} });
    const handler = router({
      auth: new Authenticators([new DevAuth()]),
      gateway,
      config,
      credentials,
      oauth,
      version: "0",
      ...(publicUrl ? { publicUrl } : {}),
      protectedResource: { tenantId: "t", scope: "api://x/Switchboard.Use" },
      web: { dir: null, signIn: null },
    });
    return { ...dcr, credentials, handler };
  }

  test("a forged Host or X-Forwarded-Host changes neither the redirect URI nor the client registration", async () => {
    const { handler, registered, credentials } = await discoverSetup("https://switchboard.example.com/");
    const start = async (url: string, headers: Record<string, string>) => {
      const response = await handler(new Request(url, { method: "POST", headers: { ...person, ...headers } }));
      expect(response.status).toBe(200);
      return new URL(((await response.json()) as { url: string }).url);
    };
    const redirect = "https://switchboard.example.com/connect/callback";
    const first = await start("https://switchboard.example.com/api/me/connections/jira/connect", {});
    expect(first.searchParams.get("redirect_uri")).toBe(redirect);
    for (const headers of <Record<string, string>[]>[
      { host: "evil.example" },
      { "x-forwarded-host": "evil.example", "x-forwarded-proto": "http" },
      { host: "evil.example", "x-forwarded-host": "evil.example" },
    ]) {
      const url = await start("http://evil.example/api/me/connections/jira/connect", headers);
      expect(url.searchParams.get("redirect_uri")).toBe(redirect);
      expect(url.searchParams.get("client_id")).toBe("dyn-1");
      const config = (await (await handler(new Request("http://evil.example/api/config", { headers }))).json()) as { mcpUrl: string };
      expect(config.mcpUrl).toBe("https://switchboard.example.com/mcp");
      const metadata = (await (await handler(new Request("http://evil.example/.well-known/oauth-protected-resource", { headers }))).json()) as { resource: string };
      expect(metadata.resource).toBe("https://switchboard.example.com/mcp");
    }
    // One registration, for the configured address; the stored one is not replaced.
    expect(registered).toEqual([expect.objectContaining({ redirect_uris: [redirect] })]);
    expect(JSON.parse((await credentials.get(REGISTRATION_OWNER, "jira"))!)).toMatchObject({ clientId: "dyn-1", redirectUri: redirect });
  });

  test("a stored registration for another redirect URI is registered again, once, for the configured address", async () => {
    const { handler, registered, credentials } = await discoverSetup("https://switchboard.example.com");
    await credentials.put(
      REGISTRATION_OWNER,
      "jira",
      JSON.stringify({
        url: "https://mcp.example.com/v1/mcp",
        redirectUri: "https://old.example.com/connect/callback",
        authorizationUrl: "https://auth.example.com/authorize",
        tokenUrl: "https://auth.example.com/token",
        clientId: "dyn-old",
        clientSecret: null,
        scopes: [],
      }),
    );
    for (let i = 0; i < 2; i++) {
      const response = await handler(new Request("https://switchboard.example.com/api/me/connections/jira/connect", { method: "POST", headers: person }));
      expect(new URL(((await response.json()) as { url: string }).url).searchParams.get("client_id")).toBe("dyn-1");
    }
    expect(registered).toHaveLength(1);
    expect(JSON.parse((await credentials.get(REGISTRATION_OWNER, "jira"))!)).toMatchObject({ redirectUri: "https://switchboard.example.com/connect/callback" });
  });

  test("with no public address (the development mode) the request's address is used, and the cookie is not Secure on http", async () => {
    const { handler } = await discoverSetup(undefined);
    const response = await handler(new Request("http://localhost:8080/api/me/connections/jira/connect", { method: "POST", headers: person }));
    expect(new URL(((await response.json()) as { url: string }).url).searchParams.get("redirect_uri")).toBe("http://localhost:8080/connect/callback");
    expect(response.headers.get("set-cookie")).toMatch(/^switchboard-connect-[\w-]+=[\w-]{43}; Path=\/; Max-Age=600; HttpOnly; SameSite=Lax$/);
  });
});
