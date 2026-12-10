/**
 * A fake Key Vault data plane for tests: secrets and keys with soft delete (a deleted name answers 409 until it is
 * recovered), and a managed identity that gives a fixed token.
 */
import { ManagedIdentity } from "../src/tokens.ts";

export interface FakeVault {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  identity: ManagedIdentity;
  secrets: Map<string, { value: string; updated: number; tags: Record<string, string> }>;
  keys: Map<string, { jwk: Record<string, unknown>; version: number; updated: number; tags: Record<string, string> }>;
  deleted: Set<string>;
  requests: { method: string; path: string; body: string | null }[];
}

export function fakeVault(base = "https://switchboard-kv.vault.azure.net"): FakeVault {
  const vault: FakeVault = {
    identity: new ManagedIdentity("http://identity.test/token", "identity-header", null, async () =>
      Response.json({ access_token: "vault-token", expires_on: Math.floor(Date.now() / 1000) + 3600 }),
    ),
    secrets: new Map(),
    keys: new Map(),
    deleted: new Set(),
    requests: [],
    fetch: async (input, init) => {
      const url = new URL(input);
      const method = init?.method ?? "GET";
      const body = typeof init?.body === "string" ? init.body : null;
      vault.requests.push({ method, path: url.pathname, body });
      if (new Headers(init?.headers).get("authorization") !== "Bearer vault-token") return new Response(null, { status: 401 });
      if (url.searchParams.get("api-version") !== "7.4") return new Response(null, { status: 400 });
      const [collection, name, op] = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
      const now = Math.floor(Date.now() / 1000);
      const conflict = () => Response.json({ error: { code: "ObjectIsDeletedButRecoverable" } }, { status: 409 });
      if (collection === "secrets") {
        if (!name && method === "GET") {
          return Response.json({ value: [...vault.secrets].map(([n, item]) => ({ id: `${base}/secrets/${n}`, attributes: { updated: item.updated } })) });
        }
        if (method === "GET") {
          const found = vault.secrets.get(name!);
          return found ? Response.json({ value: found.value }) : new Response(null, { status: 404 });
        }
        if (method === "PUT") {
          if (vault.deleted.has(`secrets/${name}`)) return conflict();
          const parsed = JSON.parse(body!) as { value: string; tags: Record<string, string> };
          vault.secrets.set(name!, { value: parsed.value, updated: now, tags: parsed.tags });
          return Response.json({ id: `${base}/secrets/${name}` });
        }
        if (method === "DELETE") {
          if (!vault.secrets.delete(name!)) return new Response(null, { status: 404 });
          vault.deleted.add(`secrets/${name}`);
          return Response.json({});
        }
      }
      if (collection === "keys") {
        if (!name && method === "GET") {
          return Response.json({ value: [...vault.keys].map(([n, item]) => ({ kid: `${base}/keys/${n}`, attributes: { updated: item.updated } })) });
        }
        if (method === "PUT") {
          if (vault.deleted.has(`keys/${name}`)) return conflict();
          const parsed = JSON.parse(body!) as { key: Record<string, unknown>; tags: Record<string, string> };
          const version = (vault.keys.get(name!)?.version ?? 0) + 1;
          vault.keys.set(name!, { jwk: parsed.key, version, updated: now, tags: parsed.tags });
          return Response.json({ key: { kid: `${base}/keys/${name}/v${version}`, kty: "RSA", key_ops: parsed.key.key_ops } });
        }
        if (method === "DELETE") {
          if (!vault.keys.delete(name!)) return new Response(null, { status: 404 });
          vault.deleted.add(`keys/${name}`);
          return Response.json({});
        }
      }
      if ((collection === "deletedsecrets" || collection === "deletedkeys") && op === "recover" && method === "POST") {
        const key = `${collection === "deletedsecrets" ? "secrets" : "keys"}/${name}`;
        if (!vault.deleted.delete(key)) return new Response(null, { status: 404 });
        return Response.json({});
      }
      return new Response(null, { status: 405 });
    },
  };
  return vault;
}
