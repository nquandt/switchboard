import { describe, expect, test } from "bun:test";
import { parseConfig } from "../src/config.ts";
import { fileSource } from "../src/db.ts";
import { oauthClients } from "../src/oauth.ts";
import { Sealer } from "../src/seal.ts";
import { credentialHeaders, MemoryCredentialStore } from "../src/credentials.ts";
import type { Caller } from "../src/auth.ts";
import { KEY_VAULT_API_VERSION, MANAGED_PREFIX } from "../src/keyvault.ts";
import { KeyVaultSecretStore, SealedSecretStore, type SecretStore } from "../src/secrets.ts";
import { ManagedIdentity } from "../src/tokens.ts";

describe("sealed managed secrets", () => {
  test("seals values in SQLite and lists only names and update times", async () => {
    const source = fileSource(":memory:");
    const store = new SealedSecretStore(source, await Sealer.fromBase64(Sealer.newKey()), () => new Date("2026-12-01T00:00:00Z"));
    await store.put("oauth-client", "secret-value", "user:admin-1");

    const row = source.read().query("SELECT sealed, updated_by FROM admin_secrets WHERE name = ?").get("oauth-client") as { sealed: Uint8Array; updated_by: string };
    expect(new TextDecoder().decode(row.sealed)).not.toContain("secret-value");
    expect(row.updated_by).toBe("user:admin-1");
    expect(await store.get("oauth-client")).toBe("secret-value");
    expect(await store.list()).toEqual([{ name: "oauth-client", updatedAt: "2026-12-01T00:00:00.000Z" }]);
    expect(JSON.stringify(await store.list())).not.toContain("secret-value");

    await store.delete("oauth-client", "user:admin-1");
    expect(await store.get("oauth-client")).toBeNull();
    expect(await store.list()).toEqual([]);
  });
});
test("static credentials can read a managed secret by secretName", async () => {
  const source = fileSource(":memory:");
  const secrets = new SealedSecretStore(source, await Sealer.fromBase64(Sealer.newKey()));
  await secrets.put("shared-api-key", "test-static-value", "user:admin");
  const config = parseConfig({
    upstreams: [{ name: "service", url: "https://service.example/mcp", credential: { kind: "static", secretName: "shared-api-key" } }],
  });
  const caller: Caller = {
    owner: "user:person",
    userId: "person",
    interface: "direct",
    attributes: { interface: "direct", owner: "user:person" },
    profile: null,
    requestId: null,
  };
  expect(await credentialHeaders(config.upstreams[0]!, caller, new MemoryCredentialStore(), {}, undefined, secrets)).toEqual({ authorization: "Bearer test-static-value" });
});

test("configuration accepts one static secret source and rejects conflicting secret options", () => {
  expect(() => parseConfig({ upstreams: [{ name: "service", url: "https://service.example/mcp", credential: { kind: "static", env: "SERVICE_TOKEN" } }] })).not.toThrow();
  expect(() => parseConfig({ upstreams: [{ name: "service", url: "https://service.example/mcp", credential: { kind: "static", secretName: "service-token" } }] })).not.toThrow();
  expect(() => parseConfig({ upstreams: [{ name: "service", url: "https://service.example/mcp", credential: { kind: "static", env: "SERVICE_TOKEN", secretName: "service-token" } }] })).toThrow();
  expect(() => parseConfig({ upstreams: [{ name: "service", url: "https://service.example/mcp", credential: { kind: "static" } }] })).toThrow();
  expect(() => parseConfig({ upstreams: [{ name: "service", url: "https://service.example/mcp", credential: { kind: "oauth", authorizationUrl: "https://auth.example/authorize", tokenUrl: "https://auth.example/token", clientId: "client", clientSecretEnv: "SECRET", clientSecretName: "secret" } }] })).toThrow();
});


describe("Key Vault managed secrets", () => {
  test("uses managed identity, caches reads, clears cache on writes and deletes, and lists metadata only", async () => {
    let now = 1_000;
    const values = new Map<string, { value: string; updated: number }>();
    const requests: { url: URL; method: string; headers: Headers; body: string | null }[] = [];
    const identityRequests: URL[] = [];
    const identity = new ManagedIdentity("http://identity.test/token", "identity-header", null, async (input) => {
      const url = new URL(input);
      identityRequests.push(url);
      return Response.json({ access_token: "vault-token", expires_on: Math.floor(Date.now() / 1000) + 3600 });
    });
    const fetchVault = async (input: string, init?: RequestInit): Promise<Response> => {
      const url = new URL(input);
      const method = init?.method ?? "GET";
      requests.push({ url, method, headers: new Headers(init?.headers), body: typeof init?.body === "string" ? init.body : null });
      if (requests.at(-1)!.headers.get("authorization") !== "Bearer vault-token") return new Response(null, { status: 401 });
      if (url.searchParams.get("api-version") !== KEY_VAULT_API_VERSION) return new Response(null, { status: 400 });
      if (url.pathname === "/secrets" && method === "GET") {
        return Response.json({
          value: [...values].map(([name, item]) => ({ id: `https://vault.test/secrets/${name}`, attributes: { updated: item.updated } })),
        });
      }
      const name = decodeURIComponent(url.pathname.split("/").at(-1)!);
      if (method === "GET") {
        const found = values.get(name);
        return found ? Response.json({ value: found.value, attributes: { updated: found.updated } }) : new Response(null, { status: 404 });
      }
      if (method === "PUT") {
        const body = JSON.parse(String(init?.body)) as { value: string; tags: { updatedBy: string } };
        values.set(name, { value: body.value, updated: Math.floor(now / 1000) });
        return Response.json({ id: `https://vault.test/secrets/${name}` });
      }
      if (method === "DELETE") {
        if (!values.delete(name)) return new Response(null, { status: 404 });
        return Response.json({ id: `https://vault.test/secrets/${name}` });
      }
      return new Response(null, { status: 405 });
    };
    const store = new KeyVaultSecretStore("https://vault.test/", identity, { fetch: fetchVault, now: () => now });
    const managedName = `${MANAGED_PREFIX}oauth-client`;
    values.set(managedName, { value: "first-value", updated: 1_700_000_000 });

    expect(await store.get("oauth-client")).toBe("first-value");
    values.set(managedName, { value: "external-change", updated: 1_700_000_001 });
    expect(await store.get("oauth-client")).toBe("first-value");
    now += 5 * 60_000 + 1;
    expect(await store.get("oauth-client")).toBe("external-change");
    now = 1_700_000_001_000;
    await store.put("oauth-client", "second-value", "user:admin-1");
    expect(await store.get("oauth-client")).toBe("second-value");
    const written = requests.find((request) => request.method === "PUT")!;
    expect(JSON.parse(written.body!)).toEqual({ value: "second-value", tags: { updatedBy: "user:admin-1" } });

    values.set("shared-secret", { value: "unrelated-value", updated: 1_700_000_000 });
    const listed = await store.list();
    expect(listed).toEqual([{ name: "oauth-client", updatedAt: new Date(1_700_000_001_000).toISOString() }]);
    expect(JSON.stringify(listed)).not.toContain("second-value");
    expect(JSON.stringify(listed)).not.toContain("unrelated-value");

    await store.delete("oauth-client", "user:admin-1");
    expect(await store.get("oauth-client")).toBeNull();
    expect(identityRequests[0]?.searchParams.get("resource")).toBe("https://vault.azure.net");
    expect(requests.every((request) => request.url.searchParams.get("api-version") === "7.4")).toBe(true);
    expect(requests.every((request) => request.headers.get("authorization") === "Bearer vault-token")).toBe(true);
  });
});

test("OAuth client reads clientSecretName through the managed secret store", async () => {
  const config = parseConfig({
    upstreams: [{
      name: "github",
      url: "https://api.githubcopilot.com/mcp/",
      credential: {
        kind: "oauth",
        authorizationUrl: "https://github.com/login/oauth/authorize",
        tokenUrl: "https://github.com/login/oauth/access_token",
        clientId: "client-id",
        clientSecretName: "github-oauth-secret",
      },
    }],
  });
  const store: SecretStore = {
    get: async (name) => name === "github-oauth-secret" ? "client-secret" : null,
    put: async () => {},
    delete: async () => {},
    list: async () => [],
  };
  const client = oauthClients({}, undefined, undefined, store)(config.upstreams[0]!, "user:person");
  expect(client).not.toBeNull();
  expect(await client!.clientAuth()).toEqual({ client_secret: "client-secret" });
});
