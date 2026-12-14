import { afterEach, describe, expect, test } from "bun:test";
import { ADMIN_ROLE, Authenticators, DevAuth } from "../src/auth.ts";
import { parseConfig } from "../src/config.ts";
import { fileSource } from "../src/db.ts";
import { OAuthDiscovery, REGISTRATION_OWNER } from "../src/discovery.ts";
import { Gateway } from "../src/gateway.ts";
import { OAuthFlows, oauthClients } from "../src/oauth.ts";
import { fieldBindings, managedName, presetProblems, renderPreset, PRESETS, setupSteps } from "../src/presets.ts";
import { Sealer } from "../src/seal.ts";
import { router } from "../src/server.ts";
import { KeyVaultKeyStore, type KeyStore } from "../src/keys.ts";
import { SealedSecretStore } from "../src/secrets.ts";
import { ConfigStore, SqliteAuditSink, SqliteCredentialStore } from "../src/store.ts";
import { TokenBroker } from "../src/tokens.ts";
import { fakeUpstream, type FakeUpstream } from "./fake-upstream.ts";
import { fakeVault } from "./fake-vault.ts";
import { generateKeyPairSync } from "node:crypto";

let servers: FakeUpstream[] = [];
afterEach(() => {
  for (const server of servers) server.stop();
  servers = [];
});

const admin = { "x-switchboard-user": "admin-1", "x-switchboard-roles": ADMIN_ROLE };
const person = { "x-switchboard-user": "user-1" };

async function setup(keys?: KeyStore) {
  const upstream = fakeUpstream();
  servers.push(upstream);
  const source = fileSource(":memory:");
  const sealer = await Sealer.fromBase64(Sealer.newKey());
  const credentials = new SqliteCredentialStore(source, sealer);
  const secrets = new SealedSecretStore(source, sealer);
  const configs = new ConfigStore(source);
  const config = await configs.save(
    {
      upstreams: [
        {
          name: "gh",
          url: upstream.url,
          credentials: [
            { owners: ["user:*"], kind: "per-user" },
            { owners: ["agent:*"], kind: "per-user" },
          ],
        },
      ],
      rules: [{ upstreams: ["gh"], maxTier: "read" }],
    },
    "seed",
  );
  const audit = new SqliteAuditSink(source, () => {});
  const oauth = new OAuthFlows({ source, credentials });
  const gateway = new Gateway({ config, credentials, tokens: new TokenBroker({ oauth }), audit, log: () => {} });
  const handler = router({
    auth: new Authenticators([new DevAuth()]),
    gateway,
    config,
    credentials,
    secrets,
    keys,
    audit,
    oauth,
    configs,
    identities: [{ name: "release-bot", clientId: "bot-client" }],
    version: "0",
  });
  const call = async (method: string, path: string, headers: Record<string, string>, body?: unknown) => {
    const response = await handler(
      new Request(`http://switchboard${path}`, {
        method,
        headers: { "content-type": "application/json", ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
    const text = await response.text();
    return { status: response.status, body: (text ? JSON.parse(text) : null) as Record<string, any> };
  };
  return { upstream, gateway, configs, credentials, secrets, audit, oauth, call };
}

describe("admin API", () => {
  test("needs the admin role", async () => {
    const { call } = await setup();
    expect((await call("GET", "/api/admin", person)).status).toBe(403);
    expect((await call("GET", "/api/admin/config", { "x-sand-principal": "agent:release-bot" })).status).toBe(403);
    const me = await call("GET", "/api/admin", admin);
    expect(me.status).toBe(200);
    expect(me.body.identities).toEqual([{ name: "release-bot", owner: "agent:release-bot", clientId: "bot-client" }]);
    expect(me.body.presets.map((preset: { name: string }) => preset.name)).toEqual(["github", "azure-devops", "azure-devops-local", "atlassian"]);
    // Not checked against the live servers yet.
    expect(me.body.presets.every((preset: { preview: boolean }) => preset.preview)).toBe(true);
  });

  test("a configuration change is a version, served at once, and refused when it is not based on the latest", async () => {
    const { call, gateway } = await setup();
    const current = await call("GET", "/api/admin/config", admin);
    expect(current.body.version).toMatchObject({ id: 1, actor: "seed" });
    const config = { ...current.body.config, rules: [{ upstreams: ["gh"], maxTier: "write" }] };
    const saved = await call("PUT", "/api/admin/config", admin, { config, basedOn: 1 });
    expect(saved.status).toBe(200);
    expect(saved.body.version).toMatchObject({ id: 2, actor: "user:admin-1" });
    expect(gateway.config.rules[0]!.maxTier).toBe("write");
    expect((await call("PUT", "/api/admin/config", admin, { config, basedOn: 1 })).status).toBe(409);
    const bad = await call("PUT", "/api/admin/config", admin, { config: { ...config, rules: [{ upstreams: ["nope"] }] } });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toContain("nope");
    const versions = await call("GET", "/api/admin/config/versions", admin);
    expect(versions.body.versions.map((version: { id: number }) => version.id)).toEqual([2, 1]);
    expect((await call("GET", "/api/admin/config/versions/1", admin)).body.config.rules[0].maxTier).toBe("read");
    // A person sees the new tier at once.
    const tools = await call("GET", "/api/me/tools", person);
    expect(tools.body.upstreams[0].grant.tier).toBe("write");
  });

  test("adds an upstream from a preset with its rules, and removes it with the rules that name only it", async () => {
    const { call, gateway } = await setup();
    const preset = await call("POST", "/api/admin/presets/azure-devops", admin, { values: { organization: "contoso" } });
    expect(preset.status).toBe(200);
    expect(preset.body.upstream).toMatchObject({ name: "ado", url: "https://mcp.dev.azure.com/contoso", preset: "azure-devops" });
    const added = await call("PUT", "/api/admin/upstreams/ado", admin, { upstream: preset.body.upstream, rules: preset.body.rules });
    expect(added.status).toBe(200);
    expect(gateway.config.upstreams.map((upstream) => upstream.name)).toEqual(["gh", "ado"]);
    expect(gateway.config.rules).toHaveLength(3);
    expect((await call("POST", "/api/admin/presets/azure-devops", admin, { values: {} })).body.error).toContain("Organization");
    const removed = await call("DELETE", "/api/admin/upstreams/ado", admin);
    expect(removed.status).toBe(200);
    expect(gateway.config.upstreams.map((upstream) => upstream.name)).toEqual(["gh"]);
    expect(gateway.config.rules).toHaveLength(1);
  });

  test("sets an agent identity's service token, never a person's, and tests the upstream as the agent", async () => {
    const { call, upstream } = await setup();
    expect((await call("PUT", "/api/admin/owners/user:user-1/connections/gh", admin, { secret: "x" })).status).toBe(400);
    expect((await call("PUT", "/api/admin/owners/agent:release-bot/connections/gh", admin, { secret: "bot-token" })).status).toBe(204);
    const list = await call("GET", "/api/admin/owners/agent%3Arelease-bot/connections", admin);
    expect(list.body.connections).toEqual([{ upstream: "gh", kind: "per-user", connect: "secret", connected: true, updatedAt: expect.any(String) }]);
    expect(JSON.stringify(list.body)).not.toContain("bot-token");
    const test = await call("POST", "/api/admin/upstreams/gh/test", admin, { owner: "agent:release-bot" });
    expect(test.body).toMatchObject({ status: "ok", credential: "per-user" });
    expect(test.body.tools.map((tool: { name: string; tier: string; tierSource: string }) => [tool.name, tool.tier, tool.tierSource])).toEqual([
      ["gh__search", "read", "annotations"],
      ["gh__comment", "write", "annotations"],
      ["gh__delete_repo", "destructive", "annotations"],
    ]);
    expect(upstream.calls.some((item) => item.authorization === "Bearer bot-token")).toBe(true);
    expect((await call("POST", "/api/admin/upstreams/gh/test", admin, { owner: "user:user-1" })).status).toBe(400);
  });

  test("simulates a caller; another person's tools are not listed", async () => {
    const { call, credentials } = await setup();
    await credentials.put("agent:release-bot", "gh", "bot-token");
    const agent = await call("POST", "/api/admin/simulate", admin, { owner: "agent:release-bot", interface: "sand" });
    expect(agent.body.upstreams[0]).toMatchObject({ upstream: "gh", status: "ok", grant: { tier: "read", rules: [{ index: 0 }] } });
    expect(agent.body.upstreams[0].tools.map((tool: { name: string }) => tool.name)).toEqual(["gh__search"]);
    const other = await call("POST", "/api/admin/simulate", admin, { owner: "user:user-1" });
    expect(other.body.upstreams[0]).toMatchObject({ status: "not_checked", tools: [] });
  });

  test("checks a configuration: valid, warnings with the tool lists, and the preview of the change", async () => {
    const { call, credentials } = await setup();
    await credentials.put("user:admin-1", "gh", "admin-token");
    const current = (await call("GET", "/api/admin/config", admin)).body.config;
    const bad = await call("POST", "/api/admin/config/check", admin, { config: { ...current, rules: [{ upstreams: ["nope"] }] } });
    expect(bad.body).toMatchObject({ valid: false });
    expect(bad.body.error).toContain("unknown upstream nope");
    const next = { ...current, rules: [{ upstreams: ["gh"], maxTier: "write", denyTools: ["gh__nope"] }] };
    const checked = await call("POST", "/api/admin/config/check", admin, { config: next });
    expect(checked.body.valid).toBe(true);
    expect(checked.body.toolsChecked).toEqual(["gh"]);
    expect(checked.body.tools.gh.map((tool: { name: string }) => tool.name)).toContain("gh__comment");
    expect(checked.body.warnings.map((warning: { code: string }) => warning.code)).toEqual(["pattern_matches_nothing"]);
    const mine = checked.body.preview.find((item: { caller: { owner: string } }) => item.caller.owner === "user:admin-1");
    expect(mine.changes).toEqual([{ upstream: "gh", tool: "gh__comment", before: null, after: "write" }]);
    expect((await call("POST", "/api/admin/config/check", person, { config: next })).status).toBe(403);
    // Nothing was saved.
    expect((await call("GET", "/api/admin/config", admin)).body.config.rules[0].maxTier).toBe("read");
  });

  test("serves the JSON Schema of the rules", async () => {
    const { call } = await setup();
    const schema = await call("GET", "/api/admin/schema", admin);
    expect(schema.body.properties.rules.items.properties.arguments.description).toContain("Limits on argument values");
  });

  test("tests a call in the simulator: allowed, denied with the reason, or a tier for another person", async () => {
    const { call, credentials } = await setup();
    await credentials.put("agent:release-bot", "gh", "bot-token");
    const current = (await call("GET", "/api/admin/config", admin)).body;
    await call("PUT", "/api/admin/config", admin, {
      config: { ...current.config, rules: [{ upstreams: ["gh"], maxTier: "write", arguments: [{ tools: ["gh__comment"], argument: "repo", allow: ["sand"] }] }] },
      basedOn: current.version.id,
    });
    const agent = { owner: "agent:release-bot", interface: "sand" };
    const allowed = await call("POST", "/api/admin/simulate/call", admin, { ...agent, tool: "gh__comment", arguments: { repo: "sand" } });
    expect(allowed.body).toMatchObject({ decision: "allowed", tier: "write", rules: [{ index: 0, maxTier: "write" }] });
    const denied = await call("POST", "/api/admin/simulate/call", admin, { ...agent, tool: "gh__comment", arguments: { repo: "other" } });
    expect(denied.body).toMatchObject({ decision: "denied", reason: "argument_not_allowed", argument: "repo" });
    const person1 = await call("POST", "/api/admin/simulate/call", admin, { owner: "user:user-1", tool: "gh__comment", arguments: {} });
    expect(person1.body).toMatchObject({ decision: "error" });
    const withTier = await call("POST", "/api/admin/simulate/call", admin, { owner: "user:user-1", tool: "gh__comment", tier: "write", arguments: { repo: "sand" } });
    expect(withTier.body).toMatchObject({ decision: "allowed" });
  });

  test("searches the audit", async () => {
    const { call, credentials, audit } = await setup();
    await credentials.put("user:user-1", "gh", "t");
    await call("POST", "/api/me/tools/call", person, { name: "gh__search", arguments: {} });
    await call("POST", "/api/me/tools/call", person, { name: "gh__comment", arguments: {} });
    await audit.flush();
    const denied = await call("GET", "/api/admin/audit?outcome=denied", admin);
    expect(denied.body.calls.map((item: { tool: string }) => item.tool)).toEqual(["comment"]);
    const all = await call("GET", "/api/admin/audit?owner=user:user-1", admin);
    expect(all.body.calls).toHaveLength(2);
  });
  test("admin secrets are authenticated, metadata-only, audited, and protected while in use", async () => {
    const { call, audit } = await setup();
    const name = "gh-oauth-client-secret";
    const value = "must-never-return-this-value";
    expect((await call("GET", "/api/admin/secrets", person)).status).toBe(403);
    expect((await call("PUT", `/api/admin/secrets/${name}`, person, { value })).status).toBe(403);
    expect((await call("PUT", "/api/admin/secrets/Bad_Name", admin, { value })).status).toBe(400);

    const put = await call("PUT", `/api/admin/secrets/${name}`, admin, { value });
    expect(put.status).toBe(204);
    expect(JSON.stringify(put.body)).not.toContain(value);
    const listed = await call("GET", "/api/admin/secrets", admin);
    expect(listed.body).toEqual({ configured: true, secrets: [{ name, updatedAt: expect.any(String), usedBy: [] }] });
    expect(JSON.stringify(listed.body)).not.toContain(value);

    const config = await call("PUT", "/api/admin/upstreams/gh", admin, {
      upstream: {
        name: "gh",
        url: "https://github.example.com/mcp",
        credentials: [{ owners: ["user:*"] , kind: "oauth", authorizationUrl: "https://github.example.com/authorize", tokenUrl: "https://github.example.com/token", clientId: "client", clientSecretName: name }],
      },
    });
    expect(config.status).toBe(200);
    expect((await call("GET", "/api/admin/secrets", admin)).body.secrets[0].usedBy).toEqual(["gh"]);
    const blocked = await call("DELETE", `/api/admin/secrets/${name}`, admin);
    expect(blocked.status).toBe(409);
    expect(blocked.body.upstreams).toEqual(["gh"]);
    expect(JSON.stringify(blocked.body)).not.toContain(value);

    const unused = "unreferenced-secret";
    await call("PUT", `/api/admin/secrets/${unused}`, admin, { value });
    const removed = await call("DELETE", `/api/admin/secrets/${unused}`, admin);
    expect(removed.status).toBe(204);
    await audit.flush();
    const entries = await call("GET", "/api/admin/audit?upstream=secrets", admin);
    expect(entries.body.calls.map((item: { event: string }) => item.event)).toEqual(["admin.secret.delete", "admin.secret.put", "admin.secret.put"]);
    expect(JSON.stringify(entries.body)).not.toContain(value);
  });

  test("admin keys import a PEM into the vault, never return key material, and are protected while in use", async () => {
    const noStore = await setup();
    expect((await noStore.call("GET", "/api/admin/keys", admin)).body).toEqual({ configured: false, keyUrlPrefix: null, keys: [] });
    expect((await noStore.call("PUT", "/api/admin/keys/gh-app", admin, { pem: "x" })).status).toBe(503);

    const vault = fakeVault();
    const { call, audit } = await setup(new KeyVaultKeyStore("https://switchboard-kv.vault.azure.net", vault.identity, { fetch: vault.fetch, sleep: async () => {} }));
    // A key made for the run: no key material is in the repository.
    const pem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const body = pem.split(/\r?\n/).slice(1, -2).join("");
    expect((await call("PUT", "/api/admin/keys/gh-app", person, { pem })).status).toBe(403);
    expect((await call("GET", "/api/admin/keys", person)).status).toBe(403);
    const ec = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    expect((await call("PUT", "/api/admin/keys/gh-app", admin, { pem: ec })).status).toBe(400);
    expect((await call("PUT", "/api/admin/keys/Bad_Name", admin, { pem })).status).toBe(400);

    const put = await call("PUT", "/api/admin/keys/gh-app", admin, { pem });
    expect(put.status).toBe(200);
    const keyUrl = "https://switchboard-kv.vault.azure.net/keys/managed-gh-app";
    expect(put.body).toEqual({ name: "gh-app", keyUrl, kid: `${keyUrl}/v1`, thumbprint: expect.any(String) });
    expect(JSON.stringify(put.body)).not.toContain(body.slice(0, 40));

    const config = await call("PUT", "/api/admin/upstreams/gh", admin, {
      upstream: { name: "gh", url: "https://github.example.com/mcp", credentials: [{ owners: ["agent:*"], kind: "github-app", appId: "1", keyUrl, installations: { "agent:*": 2 } }] },
    });
    expect(config.status).toBe(200);
    const listed = await call("GET", "/api/admin/keys", admin);
    expect(listed.body).toEqual({ configured: true, keyUrlPrefix: "https://switchboard-kv.vault.azure.net/keys/managed-", keys: [{ name: "gh-app", kid: keyUrl, updatedAt: expect.any(String), usedBy: ["gh"] }] });
    const blocked = await call("DELETE", "/api/admin/keys/gh-app", admin);
    expect(blocked.status).toBe(409);
    expect(blocked.body.upstreams).toEqual(["gh"]);

    await call("PUT", "/api/admin/keys/spare", admin, { pem });
    expect((await call("DELETE", "/api/admin/keys/spare", admin)).status).toBe(204);
    await audit.flush();
    const entries = await call("GET", "/api/admin/audit?upstream=keys", admin);
    expect(entries.body.calls.map((item: { event: string }) => item.event)).toEqual(["admin.key.delete", "admin.key.put", "admin.key.put"]);
    expect(JSON.stringify(entries.body)).toContain(put.body.thumbprint);
    expect(JSON.stringify(entries.body)).not.toContain(body.slice(0, 40));
  });

  test("an admin set and delete of an agent credential is audited with the admin and the target, never the secret", async () => {
    const { call, audit } = await setup();
    const secret = "agent-credential-never-in-the-audit";
    expect((await call("PUT", "/api/admin/owners/agent:release-bot/connections/gh", admin, { secret })).status).toBe(204);
    expect((await call("DELETE", "/api/admin/owners/agent:release-bot/connections/gh", admin)).status).toBe(204);
    // Refused: no record.
    expect((await call("PUT", "/api/admin/owners/user:user-1/connections/gh", admin, { secret })).status).toBe(400);
    await audit.flush();
    const entries = await call("GET", "/api/admin/audit?upstream=credentials", admin);
    expect(entries.body.calls).toEqual([
      expect.objectContaining({
        event: "admin.credential.delete",
        owner: "user:admin-1",
        userId: "admin-1",
        interface: "direct",
        upstream: "credentials",
        tool: "agent:release-bot",
        attributes: { target: "agent:release-bot", upstream: "gh" },
        outcome: "ok",
      }),
      expect.objectContaining({
        event: "admin.credential.put",
        owner: "user:admin-1",
        userId: "admin-1",
        tool: "agent:release-bot",
        attributes: { target: "agent:release-bot", upstream: "gh" },
      }),
    ]);
    expect(JSON.stringify(entries.body)).not.toContain(secret);
  });

  test("an admin's sign-in for an agent identity is audited when it starts, with the admin and the target", async () => {
    const { call, audit } = await setup();
    const current = await call("GET", "/api/admin/config", admin);
    const upstream = current.body.config.upstreams[0];
    const oauth = { owners: ["agent:*"], kind: "oauth", authorizationUrl: "https://login.example.com/authorize", tokenUrl: "https://login.example.com/token", clientId: "client-1" };
    const saved = await call("PUT", "/api/admin/upstreams/gh", admin, { upstream: { ...upstream, credentials: [upstream.credentials[0], oauth] } });
    expect(saved.status).toBe(200);
    const started = await call("POST", "/api/admin/owners/agent:release-bot/connections/gh/connect", admin, {});
    expect(started.status).toBe(200);
    // Refused: no record.
    expect((await call("POST", "/api/admin/owners/user:user-1/connections/gh/connect", admin, {})).status).toBe(400);
    await audit.flush();
    const entries = await call("GET", "/api/admin/audit?upstream=credentials", admin);
    expect(entries.body.calls).toEqual([
      expect.objectContaining({
        event: "admin.credential.connect",
        owner: "user:admin-1",
        userId: "admin-1",
        tool: "agent:release-bot",
        attributes: { target: "agent:release-bot", upstream: "gh" },
        outcome: "ok",
      }),
    ]);
    expect(JSON.stringify(entries.body)).not.toContain(new URL(started.body.url).searchParams.get("state")!);
  });

  test("the kill switch deletes every connection of one upstream, with an audit record of the count", async () => {
    const { call, credentials, audit, gateway, oauth } = await setup();
    await credentials.put("user:user-1", "gh", "token-a");
    await credentials.put("user:user-2", "gh", "token-b");
    await credentials.put("agent:release-bot", "gh", "token-c");
    await credentials.put("user:user-1", "other", "token-d");
    // switchboard's own OAuth client registration for the upstream stays.
    await credentials.put(REGISTRATION_OWNER, "gh", "registration");
    // A connect that started before the kill switch cannot finish after it.
    const current = await call("GET", "/api/admin/config", admin);
    const upstream = current.body.config.upstreams[0];
    const sign = { owners: ["agent:*"], kind: "oauth", authorizationUrl: "https://login.example.com/authorize", tokenUrl: "https://login.example.com/token", clientId: "client-1" };
    expect((await call("PUT", "/api/admin/upstreams/gh", admin, { upstream: { ...upstream, credentials: [upstream.credentials[0], sign] } })).status).toBe(200);
    const started = await call("POST", "/api/admin/owners/agent:release-bot/connections/gh/connect", admin, {});
    const state = new URL(started.body.url).searchParams.get("state")!;

    expect((await call("DELETE", "/api/admin/upstreams/gh/connections", person)).status).toBe(403);
    expect(await credentials.get("user:user-1", "gh")).toBe("token-a");
    const killed = await call("DELETE", "/api/admin/upstreams/gh/connections", admin);
    expect(killed).toEqual({ status: 200, body: { upstream: "gh", deleted: 3 } });
    for (const owner of ["user:user-1", "user:user-2", "agent:release-bot"]) expect(await credentials.get(owner, "gh")).toBeNull();
    expect(await credentials.get("user:user-1", "other")).toBe("token-d");
    expect(await credentials.get(REGISTRATION_OWNER, "gh")).toBe("registration");
    await expect(oauth.finish(state, "code", null, () => gateway.config.upstreams[0])).rejects.toThrow("not valid or has expired");
    // The next call has no credential.
    const result = await gateway.callTool({ owner: "user:user-1", userId: "user-1", interface: "direct", attributes: { interface: "direct", owner: "user:user-1" }, profile: null, requestId: null }, "gh__search", {});
    expect(result.structuredContent).toMatchObject({ code: "credential_missing" });

    // Again: nothing left. A name that is no longer in the configuration is allowed (connections that stayed).
    expect((await call("DELETE", "/api/admin/upstreams/gh/connections", admin)).body).toEqual({ upstream: "gh", deleted: 0 });
    expect((await call("DELETE", "/api/admin/upstreams/other/connections", admin)).body).toEqual({ upstream: "other", deleted: 1 });
    expect((await call("DELETE", "/api/admin/upstreams/Not_A_Name/connections", admin)).status).toBe(400);
    expect((await call("POST", "/api/admin/upstreams/gh/connections", admin)).status).toBe(405);

    await audit.flush();
    const entries = await call("GET", "/api/admin/audit?upstream=credentials", admin);
    const kills = entries.body.calls.filter((record: { event: string }) => record.event === "admin.credential.delete_all");
    expect(kills).toEqual([
      expect.objectContaining({ owner: "user:admin-1", userId: "admin-1", tool: "other", attributes: { upstream: "other", count: "1" }, outcome: "ok" }),
      expect.objectContaining({ tool: "gh", attributes: { upstream: "gh", count: "0" } }),
      expect.objectContaining({ tool: "gh", attributes: { upstream: "gh", count: "3" } }),
    ]);
    for (const value of ["token-a", "token-b", "token-c", "token-d"]) expect(JSON.stringify(entries.body)).not.toContain(value);
  });

  test("a configuration change is audited with the admin, the new version and the version it was based on", async () => {
    const { call, audit } = await setup();
    const current = await call("GET", "/api/admin/config", admin);
    const config = { ...current.body.config, rules: [{ upstreams: ["gh"], maxTier: "write" }] };
    expect((await call("PUT", "/api/admin/config", admin, { config, basedOn: 1 })).status).toBe(200);
    // A refused change (409, 400) is no version and no record.
    expect((await call("PUT", "/api/admin/config", admin, { config, basedOn: 1 })).status).toBe(409);
    expect((await call("PUT", "/api/admin/config", admin, { config: { ...config, rules: [{ upstreams: ["nope"] }] } })).status).toBe(400);
    expect((await call("PUT", "/api/admin/upstreams/gh", admin, { upstream: { ...config.upstreams[0], url: "https://github.example.com/mcp" }, basedOn: 2 })).status).toBe(200);
    expect((await call("DELETE", "/api/admin/upstreams/gh", admin)).status).toBe(200);
    await audit.flush();
    const entries = await call("GET", "/api/admin/audit?upstream=config", admin);
    expect(entries.body.calls.map((item: { event: string; owner: string; tool: string; attributes: Record<string, string> }) => [item.event, item.owner, item.tool, item.attributes])).toEqual([
      ["admin.config.save", "user:admin-1", "4", { version: "4", change: "upstream.delete", target: "gh" }],
      ["admin.config.save", "user:admin-1", "3", { version: "3", basedOn: "2", change: "upstream.put", target: "gh" }],
      ["admin.config.save", "user:admin-1", "2", { version: "2", basedOn: "1", change: "config" }],
    ]);
  });

  test("an admin write succeeds when the audit fails", async () => {
    const { call, audit } = await setup();
    audit.write = () => {
      throw new Error("the audit is down");
    };
    expect((await call("PUT", "/api/admin/owners/agent:release-bot/connections/gh", admin, { secret: "bot-token" })).status).toBe(204);
    expect((await call("DELETE", "/api/admin/owners/agent:release-bot/connections/gh", admin)).status).toBe(204);
    expect((await call("PUT", "/api/admin/secrets/some-secret", admin, { value: "v" })).status).toBe(204);
    const current = await call("GET", "/api/admin/config", admin);
    expect((await call("PUT", "/api/admin/config", admin, { config: current.body.config, basedOn: 1 })).status).toBe(200);
  });
});

describe("presets", () => {
  const keyUrl = "https://v.vault.azure.net/keys/managed-github-app-key";
  test("every preset renders with its defaults and the required fields", () => {
    const values: Record<string, Record<string, string>> = {
      github: { oauthClientId: "Iv1.abc", oauthClientSecret: "github-oauth-client-secret", appId: "123", appKey: keyUrl, installationId: "42" },
      "azure-devops": { organization: "contoso" },
      "azure-devops-local": { organization: "contoso" },
      atlassian: {},
    };
    for (const preset of PRESETS) expect(() => renderPreset(preset.name, values[preset.name]!)).not.toThrow();
  });

  test("github: an entry is left out when its field is empty, and a number field is a number", () => {
    const agentsOnly = renderPreset("github", { appId: "123", appKey: keyUrl, installationId: "42" });
    expect(agentsOnly.upstream.credentials.map((entry) => entry.kind)).toEqual(["github-app"]);
    expect(agentsOnly.upstream.credentials[0]).toMatchObject({ keyUrl, installations: { "agent:*": 42 } });
    expect(agentsOnly.rules[1]!.denyTools).toContain("github__issue_write");
    expect(() => renderPreset("github", { oauthClientId: "Iv1.abc" })).toThrow("client secret (people) is required");
    expect(() => renderPreset("github", { appId: "123", installationId: "42" })).toThrow("private key is required");
    expect(() => renderPreset("github", { appId: "123", appKey: keyUrl })).toThrow("Installation ID");
    const people = renderPreset("github", { oauthClientId: "Iv1.abc", oauthClientSecret: "github-oauth-client-secret" });
    expect(people.upstream.credentials).toEqual([expect.objectContaining({ kind: "oauth", clientSecretName: "github-oauth-client-secret", authorizationUrl: "https://github.com/login/oauth/authorize" })]);
    expect(() => renderPreset("github", {})).toThrow("at least one credential");
    expect(() => renderPreset("github", { appId: "123", appKey: keyUrl, installationId: "x" })).toThrow("whole number");
  });

  test("azure-devops-local: the sidecar with Azure DevOps tokens, named ado like the remote server", () => {
    const local = renderPreset("azure-devops-local", { organization: "contoso", agentManagedIdentity: "11111111-2222-4333-8444-555555555555" });
    expect(local.upstream).toMatchObject({ name: "ado", url: "http://127.0.0.1:8090/mcp/contoso", preset: "azure-devops-local" });
    expect(() => renderPreset("azure-devops-local", {})).toThrow("Organization");
    expect(local.upstream.credentials.map((entry) => [entry.kind, (entry as { resource?: string }).resource])).toEqual([
      ["entra", "499b84ac-1321-427f-aa17-267ca6975798"],
      ["managed-identity", "499b84ac-1321-427f-aa17-267ca6975798"],
    ]);
    expect(local.upstream.tiers.repo_file_write).toBe("write");
    expect(local.rules[1]!.denyTools).toContain("ado__repo_file_write");
    expect(renderPreset("azure-devops", { organization: "contoso" }).upstream.name).toBe("ado");
  });

  test("every preset has setup steps with known placeholders, filled from the base URL", () => {
    for (const preset of PRESETS) expect(presetProblems(preset)).toEqual([]);
    const github = PRESETS.find((preset) => preset.name === "github")!;
    const steps = setupSteps(github, "https://switchboard.example.com/");
    expect(steps.map((step) => step.body).join(" ")).toContain("Authorization callback URL: `https://switchboard.example.com/connect/callback`");
    expect(JSON.stringify(steps)).not.toContain("{{");
    expect(presetProblems({ ...github, setup: [{ title: "x", body: "{{secretValue}}" }] })).toEqual(["setup 0: unknown placeholder {{secretValue}}"]);
    expect(presetProblems({ ...github, setup: [] })).toEqual(["setup: at least one step"]);
    expect(presetProblems({ ...github, fields: [{ key: "a", label: "A", requiredWhen: "b" }] })).toEqual(["field a: requiredWhen names no field"]);
    expect(managedName("github", "oauthClientSecret")).toBe("github-oauth-client-secret");
    expect(fieldBindings(github)).toMatchObject({ oauthClientSecret: [{ kind: "oauth", property: "clientSecretName" }], appKey: [{ kind: "github-app", property: "keyUrl" }] });
  });
});

describe("OAuth discovery", () => {
  test("finds the authorization server, registers once, and sends the resource", async () => {
    const asked: string[] = [];
    const registered: unknown[] = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      asked.push(url);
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
        return Response.json({ client_id: "dyn-1" }, { status: 201 });
      }
      return new Response(null, { status: 404 });
    };
    const source = fileSource(":memory:");
    const credentials = new SqliteCredentialStore(source, await Sealer.fromBase64(Sealer.newKey()));
    const discovery = new OAuthDiscovery(credentials, { fetch: fetchImpl });
    const oauth = new OAuthFlows({ source, credentials, clients: oauthClients({}, undefined, discovery.client) });
    const upstream = parseConfig({
      upstreams: [{ name: "jira", url: "https://mcp.example.com/v1/mcp", credentials: [{ owners: ["user:*"], kind: "oauth", discover: true }] }],
    }).upstreams[0]!;
    const redirect = "https://sb.example.com/connect/callback";
    const url = new URL((await oauth.start("user:u1", upstream, redirect, null)).url);
    expect(url.origin + url.pathname).toBe("https://auth.example.com/authorize");
    expect(url.searchParams.get("client_id")).toBe("dyn-1");
    expect(url.searchParams.get("resource")).toBe("https://mcp.example.com/v1/mcp");
    await oauth.start("user:u2", upstream, redirect, null);
    expect(registered).toEqual([
      { client_name: "switchboard", redirect_uris: [redirect], grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], token_endpoint_auth_method: "none" },
    ]);
    expect(JSON.parse((await credentials.get(REGISTRATION_OWNER, "jira"))!)).toMatchObject({ clientId: "dyn-1" });
  });

  test("discovers GitHub endpoints with a configured client when dynamic registration is unavailable", async () => {
    const requests: string[] = [];
    const fetchImpl = async (url: string, init?: RequestInit) => {
      requests.push(`${init?.method ?? "GET"} ${url}`);
      if (url === "https://api.githubcopilot.com/.well-known/oauth-protected-resource/mcp") {
        return Response.json({
          resource: "https://api.githubcopilot.com/mcp/",
          authorization_servers: ["https://github.com/login/oauth"],
          scopes_supported: ["repo", "read:org"],
        });
      }
      if (url === "https://github.com/.well-known/oauth-authorization-server/login/oauth") {
        return Response.json({
          issuer: "https://github.com/login/oauth",
          authorization_endpoint: "https://github.com/login/oauth/authorize",
          token_endpoint: "https://github.com/login/oauth/access_token",
        });
      }
      return new Response(null, { status: 404 });
    };
    const source = fileSource(":memory:");
    const credentials = new SqliteCredentialStore(source, await Sealer.fromBase64(Sealer.newKey()));
    const discovery = new OAuthDiscovery(credentials, { fetch: fetchImpl });
    const oauth = new OAuthFlows({ source, credentials, clients: oauthClients({}, undefined, discovery.client) });
    const upstream = parseConfig({
      upstreams: [{
        name: "github",
        url: "https://api.githubcopilot.com/mcp/",
        credential: { kind: "oauth", discover: true, clientId: "github-oauth-client", clientSecretName: "github-oauth-secret", scopes: ["repo", "read:org"] },
      }],
    }).upstreams[0]!;
    const url = new URL((await oauth.start("user:u1", upstream, "https://switchboard.example/connect/callback", null)).url);
    expect(url.origin + url.pathname).toBe("https://github.com/login/oauth/authorize");
    expect(url.searchParams.get("client_id")).toBe("github-oauth-client");
    expect(url.searchParams.get("scope")).toBe("repo read:org");
    expect(requests.some((request) => request.startsWith("POST "))).toBe(false);
    expect(JSON.parse((await credentials.get(REGISTRATION_OWNER, "github"))!)).toMatchObject({ clientId: "github-oauth-client" });
  });
  test("an oauth entry has its three fields or discover", () => {
    const base = { name: "x", url: "https://x.example.com/mcp" };
    expect(() => parseConfig({ upstreams: [{ ...base, credential: { kind: "oauth" } }] })).toThrow("discover");
    expect(parseConfig({ upstreams: [{ ...base, credential: { kind: "oauth", discover: true, clientId: "c" } }] }).upstreams[0]!.credentials[0]!).toMatchObject({ discover: true, clientId: "c" });
    expect(() => parseConfig({ upstreams: [{ ...base, credential: { kind: "oauth", discover: true, clientId: "c", authorizationUrl: "https://auth.example/authorize" } }] })).toThrow("discover");
  });
});
