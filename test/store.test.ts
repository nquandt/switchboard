import { describe, expect, test } from "bun:test";
import { MemoryAuditSink } from "../src/audit.ts";
import { Authenticators, DevAuth } from "../src/auth.ts";
import { parseConfig } from "../src/config.ts";
import { CredentialMissing } from "../src/credentials.ts";
import { fileSource } from "../src/db.ts";
import { Gateway } from "../src/gateway.ts";
import { Sealer } from "../src/seal.ts";
import { router } from "../src/server.ts";
import { ConfigStore, SqliteAuditSink, SqliteCredentialStore } from "../src/store.ts";
import { fakeUpstream } from "./fake-upstream.ts";

describe("Sealer", () => {
  test("opens what it sealed, only with the same key and context", async () => {
    const sealer = await Sealer.fromBase64(Sealer.newKey());
    const sealed = await sealer.seal("ghp_secret", "a");
    expect(new TextDecoder().decode(sealed)).not.toContain("ghp_secret");
    expect(await sealer.open(sealed, "a")).toBe("ghp_secret");
    await expect(sealer.open(sealed, "b")).rejects.toThrow();
    await expect((await Sealer.fromBase64(Sealer.newKey())).open(sealed, "a")).rejects.toThrow();
    await expect(Sealer.fromBase64("c2hvcnQ=")).rejects.toThrow("32 bytes");
  });
});

describe("SQLite stores", () => {
  test("the configuration is seeded once, then each save is a new version", async () => {
    const source = fileSource(":memory:");
    const db = source.read();
    const store = new ConfigStore(source);
    expect(store.current()).toBeNull();
    const seeded = await store.currentOrSeed(() => parseConfig({ upstreams: [{ name: "a", url: "https://a.test/mcp" }] }));
    expect(seeded.upstreams.map((u) => u.name)).toEqual(["a"]);
    expect((await store.currentOrSeed(() => parseConfig({}))).upstreams).toHaveLength(1);
    await store.save({ upstreams: [] }, "admin");
    expect(store.current()!.upstreams).toEqual([]);
    await expect(store.save({ rules: [{ upstreams: ["x"] }] }, "admin")).rejects.toThrow();
    expect((db.query("SELECT count(*) AS n FROM config_versions").get() as { n: number }).n).toBe(2);
  });

  test("credentials are sealed at rest and bound to their row", async () => {
    const source = fileSource(":memory:");
    const db = source.read();
    const store = new SqliteCredentialStore(source, await Sealer.fromBase64(Sealer.newKey()));
    await store.put("user:1", "gh", "ghp_one");
    expect(await store.get("user:1", "gh")).toBe("ghp_one");
    expect(await store.get("user:2", "gh")).toBeNull();
    const raw = db.query("SELECT sealed FROM credentials").get() as { sealed: Uint8Array };
    expect(Buffer.from(raw.sealed).toString("latin1")).not.toContain("ghp_one");
    // A sealed value moved to another owner does not open.
    db.query("UPDATE credentials SET owner = 'agent:release-bot'").run();
    await expect(store.get("agent:release-bot", "gh")).rejects.toThrow(CredentialMissing);
    // A value sealed with another key (a new seal key) is a missing credential, not a failure.
    const other = new SqliteCredentialStore(source, await Sealer.fromBase64(Sealer.newKey()));
    await expect(other.get("agent:release-bot", "gh")).rejects.toThrow("cannot be opened; connect it again");
    await store.put("user:1", "gh", "ghp_two");
    expect(store.list("user:1").map((row) => row.upstream)).toEqual(["gh"]);
    await store.delete("user:1", "gh");
    expect(await store.get("user:1", "gh")).toBeNull();
  });

  test("a call with a credential sealed with another key gets credential_missing, and a new connect works", async () => {
    const upstream = fakeUpstream();
    try {
      const source = fileSource(":memory:");
      await new SqliteCredentialStore(source, await Sealer.fromBase64(Sealer.newKey())).put("user:1", "gh", "ghp_one");
      const credentials = new SqliteCredentialStore(source, await Sealer.fromBase64(Sealer.newKey()));
      const config = parseConfig({ upstreams: [{ name: "gh", url: upstream.url, credential: { kind: "per-user" } }], rules: [{ upstreams: ["gh"] }] });
      const audit = new MemoryAuditSink();
      const gateway = new Gateway({ config, credentials, audit, log: () => {} });
      const caller = { owner: "user:1", userId: "1", interface: "direct", attributes: { interface: "direct", owner: "user:1" }, profile: null, requestId: null };
      const result = await gateway.callTool(caller, "gh__search", {});
      expect(result.structuredContent).toMatchObject({ code: "credential_missing" });
      expect(audit.records.at(-1)).toMatchObject({ outcome: "credential_missing" });
      expect(upstream.calls).toEqual([]);
      await credentials.put("user:1", "gh", "ghp_two");
      expect((await gateway.callTool(caller, "gh__search", {})).isError).toBeFalsy();
    } finally {
      upstream.stop();
    }
  });

  test("a credential stored before owners still opens after the migration", async () => {
    const { Database } = await import("bun:sqlite");
    const { migrate } = await import("../src/db.ts");
    const sealer = await Sealer.fromBase64(Sealer.newKey());
    const db = new Database(":memory:", { strict: true });
    // Version 1 only: the tables of milestone 1, with a value sealed by the bare user ID.
    const { MIGRATIONS_FOR_TEST } = await import("../src/db.ts");
    db.exec(MIGRATIONS_FOR_TEST[0]!);
    db.exec("PRAGMA user_version = 1");
    const old = await sealer.seal("ghp_old", "credential\u0000user-1\u0000gh");
    db.query("INSERT INTO credentials VALUES ('user-1', 'gh', ?, 'then', 'then')").run(old);
    migrate(db);
    const source = { read: () => db, write: async () => db, close: () => db.close() };
    const store = new SqliteCredentialStore(source, sealer);
    expect(await store.get("user:user-1", "gh")).toBe("ghp_old");
    await store.put("user:user-1", "gh", "ghp_new");
    expect(await store.get("user:user-1", "gh")).toBe("ghp_new");
  });

  test("the audit is stored and pruned", async () => {
    const source = fileSource(":memory:");
    const db = source.read();
    const audit = new SqliteAuditSink(source);
    const record = {
      event: "tool.call" as const,
      owner: "user:u",
      userId: "u",
      interface: "sand",
      attributes: { interface: "sand" },
      profile: null,
      requestId: null,
      upstream: "gh",
      tool: "search",
      tier: "read" as const,
      outcome: "ok" as const,
      ms: 3,
    };
    audit.write({ ...record, at: "2020-01-01T00:00:00.000Z" });
    audit.write({ ...record, at: new Date().toISOString() });
    await audit.flush();
    expect(await audit.prune(90)).toBe(1);
    expect((db.query("SELECT count(*) AS n FROM audit").get() as { n: number }).n).toBe(1);
  });
});

describe("the connections API", () => {
  async function setup() {
    const upstream = fakeUpstream();
    const source = fileSource(":memory:");
    const credentials = new SqliteCredentialStore(source, await Sealer.fromBase64(Sealer.newKey()));
    const gateway = new Gateway({
      config: parseConfig({
        upstreams: [
          { name: "gh", url: upstream.url, credential: { kind: "per-user" } },
          { name: "docs", url: upstream.url },
        ],
        rules: [{ upstreams: ["gh", "docs"], maxTier: "read" }],
      }),
      credentials,
      audit: new MemoryAuditSink(),
      log: () => {},
    });
    const handler = router({ auth: new Authenticators([new DevAuth()]), gateway, config: gateway.config, credentials, version: "0" });
    const call = (method: string, path: string, headers: Record<string, string>, body?: unknown) =>
      handler(
        new Request(`http://switchboard${path}`, {
          method,
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        }),
      );
    return { upstream, call };
  }
  const person = { "x-switchboard-user": "user-1" };

  test("a person sets a token, the upstream gets it, and the API never shows it", async () => {
    const { upstream, call } = await setup();
    try {
      const list = async () => ((await (await call("GET", "/api/me/connections", person)).json()) as { connections: unknown[] }).connections;
      expect(await list()).toEqual([{ upstream: "gh", kind: "per-user", connect: "secret", connected: false, updatedAt: null }]);

      const tools = async () =>
        ((await (await call("POST", "/mcp?load=*", person, { jsonrpc: "2.0", id: 1, method: "tools/list" })).json()) as {
          result: { tools: { name: string }[] };
        }).result.tools.map((tool) => tool.name);
      expect((await tools()).filter((name) => name.startsWith("gh__"))).toEqual([]);

      expect((await call("PUT", "/api/me/connections/gh", person, { secret: "ghp_abc" })).status).toBe(204);
      const listed = await list();
      expect(listed).toMatchObject([{ upstream: "gh", connected: true }]);
      expect(JSON.stringify(listed)).not.toContain("ghp_abc");
      expect(await tools()).toContain("gh__search");
      expect(upstream.calls.some((item) => item.authorization === "Bearer ghp_abc")).toBe(true);

      expect((await call("DELETE", "/api/me/connections/gh", person)).status).toBe(204);
      expect((await list())[0]).toMatchObject({ connected: false });
      expect((await tools()).filter((name) => name.startsWith("gh__"))).toEqual([]);
    } finally {
      upstream.stop();
    }
  });

  test("an agent through sand cannot use it, and bad input is refused", async () => {
    const { upstream, call } = await setup();
    try {
      expect((await call("GET", "/api/me/connections", { "x-sand-user": "user-1" })).status).toBe(403);
      expect((await call("PUT", "/api/me/connections/docs", person, { secret: "x" })).status).toBe(404);
      expect((await call("PUT", "/api/me/connections/gh", person, { secret: "" })).status).toBe(400);
      expect((await call("PUT", "/api/me/connections/gh", person, { token: "x" })).status).toBe(400);
      expect((await call("POST", "/api/me/connections/gh", person, { secret: "x" })).status).toBe(405);
      expect((await call("GET", "/api/other", person)).status).toBe(404);
    } finally {
      upstream.stop();
    }
  });
});
