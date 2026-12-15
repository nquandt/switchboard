import { describe, expect, test } from "bun:test";
import { Authenticators, DevAuth } from "../src/auth.ts";
import { parseConfig } from "../src/config.ts";
import { LibsqlDb, unavailable } from "../src/db-libsql.ts";
import { migrateDb, migrationStatements, MIGRATIONS_FOR_TEST, SqliteDb, type Db } from "../src/db.ts";
import { Gateway } from "../src/gateway.ts";
import { UnavailableError } from "../src/handoff/handoff.ts";
import { MemoryAuditSink } from "../src/audit.ts";
import { MemoryCredentialStore } from "../src/credentials.ts";
import { Sealer } from "../src/seal.ts";
import { router } from "../src/server.ts";
import { storeFrom } from "../src/startup.ts";
import { ConfigConflict, ConfigStore, SqliteCredentialStore } from "../src/store.ts";
import { openTestDb } from "./test-db.ts";

describe("the store setting", () => {
  test("the file store is the default, with the handoff only with a replica account", () => {
    expect(storeFrom({}, false)).toEqual({ kind: "file", path: "switchboard.db", replica: null });
    expect(storeFrom({ SWITCHBOARD_DB: "/data/sb.db", SWITCHBOARD_REPLICA_ACCOUNT: "acct" }, false)).toEqual({
      kind: "file",
      path: "/data/sb.db",
      replica: { account: "acct", container: "sqlite", path: "switchboard", syncInterval: "1s" },
    });
  });

  test("SWITCHBOARD_DB_URL selects sqliteless, with its token", () => {
    expect(storeFrom({ SWITCHBOARD_DB_URL: "https://db.example.com/switchboard/", SWITCHBOARD_DB_TOKEN: "t" }, false)).toEqual({
      kind: "sqliteless",
      url: "https://db.example.com/switchboard/",
      authToken: "t",
    });
    // An open local server (development only) needs no token.
    expect(storeFrom({ SWITCHBOARD_DB_URL: "http://localhost:7775/app/" }, true)).toEqual({ kind: "sqliteless", url: "http://localhost:7775/app/" });
  });

  test("the URL with a setting of the file store, a missing token or a bad URL is refused", () => {
    const url = "https://db.example.com/switchboard/";
    expect(() => storeFrom({ SWITCHBOARD_DB_URL: url, SWITCHBOARD_DB_TOKEN: "t", SWITCHBOARD_DB: "/data/sb.db" }, false)).toThrow("unset SWITCHBOARD_DB");
    expect(() => storeFrom({ SWITCHBOARD_DB_URL: url, SWITCHBOARD_DB_TOKEN: "t", SWITCHBOARD_REPLICA_ACCOUNT: "acct" }, true)).toThrow(
      "unset SWITCHBOARD_REPLICA_ACCOUNT",
    );
    expect(() => storeFrom({ SWITCHBOARD_DB_URL: url }, false)).toThrow("needs SWITCHBOARD_DB_TOKEN");
    expect(() => storeFrom({ SWITCHBOARD_DB_URL: "db.example.com/switchboard/", SWITCHBOARD_DB_TOKEN: "t" }, false)).toThrow("HTTP(S) URL");
    expect(() => storeFrom({ SWITCHBOARD_DB_URL: "https://u:p@db.example.com/switchboard/", SWITCHBOARD_DB_TOKEN: "t" }, false)).toThrow("without credentials");
    expect(() => storeFrom({ SWITCHBOARD_DB_URL: "libsql://db.example.com/switchboard/", SWITCHBOARD_DB_TOKEN: "t" }, false)).toThrow("HTTP(S) URL");
  });
});

describe("the database interface", () => {
  test("the migrations run once, in one batch, and again do nothing", async () => {
    const db = openTestDb();
    const version = await db.get<{ user_version: number }>("PRAGMA user_version");
    expect(version!.user_version).toBe(MIGRATIONS_FOR_TEST.length);
    await migrateDb(db);
    expect((await db.get<{ user_version: number }>("PRAGMA user_version"))!.user_version).toBe(MIGRATIONS_FOR_TEST.length);
    // Each migration is split into its statements; none is empty.
    for (let index = 0; index < MIGRATIONS_FOR_TEST.length; index++) {
      for (const statement of migrationStatements(index)) expect(statement.trim()).not.toBe("");
    }
  });

  test("a batch is one transaction: a failing statement keeps none of the others", async () => {
    const db = openTestDb();
    await expect(
      db.batch([
        { sql: "INSERT INTO admin_secrets (name, sealed, updated_at, updated_by) VALUES (?, ?, ?, ?)", params: ["a", new Uint8Array([1]), "t", "x"] },
        { sql: "INSERT INTO no_such_table VALUES (1)" },
      ]),
    ).rejects.toThrow();
    expect(await db.all("SELECT name FROM admin_secrets")).toEqual([]);
    const [first, second] = await db.batch([
      { sql: "INSERT INTO admin_secrets (name, sealed, updated_at, updated_by) VALUES (?, ?, ?, ?)", params: ["a", new Uint8Array([1]), "t", "x"] },
      { sql: "DELETE FROM admin_secrets WHERE name = ? RETURNING name", params: ["a"] },
    ]);
    expect(first!.changes).toBe(1);
    expect(second!.rows).toEqual([{ name: "a" }]);
  });

  test("a value round-trips: text, integer, null, blob, boolean as 1", async () => {
    const db = openTestDb();
    const row = await db.get<{ t: string; i: number; n: null; b: Uint8Array | ArrayBuffer; yes: number }>(
      "SELECT ? AS t, ? AS i, ? AS n, ? AS b, ? AS yes",
      "x",
      42,
      null,
      new Uint8Array([1, 2, 3]),
      true,
    );
    expect(row!.t).toBe("x");
    expect(row!.i).toBe(42);
    expect(row!.n).toBeNull();
    expect([...new Uint8Array(row!.b)]).toEqual([1, 2, 3]);
    expect(row!.yes).toBe(1);
  });

  test("a save based on an old version is refused, in one statement, and stores nothing", async () => {
    const db = openTestDb();
    const configs = new ConfigStore(db);
    const first = await configs.saveVersion({ upstreams: [] }, "a");
    const second = await configs.saveVersion({ upstreams: [] }, "b", new Date(), first.id);
    expect(second.id).toBe(first.id + 1);
    const conflict = await configs.saveVersion({ upstreams: [] }, "c", new Date(), first.id).catch((error: unknown) => error);
    expect(conflict).toBeInstanceOf(ConfigConflict);
    expect((conflict as ConfigConflict).latest).toBe(second.id);
    expect((await configs.versions()).map((version) => version.actor)).toEqual(["b", "a"]);
  });

  test("the kill switch of an upstream returns its owners in order, and keeps the client registrations", async () => {
    const db = openTestDb();
    const store = new SqliteCredentialStore(db, await Sealer.fromBase64(Sealer.newKey()));
    for (const owner of ["user:c", "user:a", "agent:b", "client:jira"]) await store.put(owner, "gh", "x");
    await store.put("user:a", "other", "x");
    expect(await store.deleteUpstream("gh")).toEqual(["agent:b", "user:a", "user:c"]);
    expect(await store.list("client:jira")).toMatchObject([{ upstream: "gh" }]);
    expect(await store.list("user:a")).toMatchObject([{ upstream: "other" }]);
  });
});

describe("a database that is not there", () => {
  test("a reset, a refused connection, a gateway status or a closed stream is UnavailableError; other errors stay", () => {
    const reset = Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
    const refused = Object.assign(new Error("Unable to connect"), { code: "ConnectionRefused" });
    const gateway = Object.assign(new Error("Server returned HTTP status 503"), { cause: Object.assign(new Error("bad gateway"), { status: 503 }) });
    const stream = new Error("STREAM_EXPIRED: the stream has expired");
    for (const error of [reset, refused, gateway, stream, new Error("wrapped", { cause: reset })]) expect(unavailable(error)).toBeInstanceOf(UnavailableError);
    const sql = Object.assign(new Error("SQLITE_ERROR: no such table: x"), { code: "SQLITE_ERROR" });
    expect(unavailable(sql)).toBe(sql);
    const unauthorized = Object.assign(new Error("Server returned HTTP status 401"), { cause: Object.assign(new Error("no"), { status: 401 }) });
    expect(unavailable(unauthorized)).toBe(unauthorized);
  });

  test("a store whose server refuses the connection gives UnavailableError (the real client)", async () => {
    // Port 1 on the loopback: nothing listens there, the connection is refused at once.
    const db = LibsqlDb.open({ url: "http://127.0.0.1:1/app/" });
    await expect(db.all("SELECT 1")).rejects.toBeInstanceOf(UnavailableError);
    await expect(db.run("SELECT 1")).rejects.toBeInstanceOf(UnavailableError);
    await db.close();
  });

  test("a request that gets UnavailableError from the store gets 503 with Retry-After", async () => {
    const down: Db = {
      all: async () => {
        throw new UnavailableError("the database is not available now: test", 2);
      },
      get: async () => null,
      run: async () => ({ rows: [], changes: 0, lastInsertRowid: 0 }),
      batch: async () => [],
      close: async () => {},
    };
    const config = parseConfig({ upstreams: [{ name: "gh", url: "https://gh.example.com/mcp", credential: { kind: "per-user" } }] });
    const gateway = new Gateway({ config, credentials: new MemoryCredentialStore(), audit: new MemoryAuditSink(), log: () => {} });
    const credentials = new SqliteCredentialStore(down, await Sealer.fromBase64(Sealer.newKey()));
    const handler = router({ auth: new Authenticators([new DevAuth()]), gateway, config, credentials, version: "0" });
    const response = await handler(new Request("http://switchboard/api/me/connections", { headers: { "x-switchboard-user": "user-1" } }));
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("2");
    expect(await response.json()).toEqual({ error: "the database is not available now: test" });
    // The file store is the same interface: an SqliteDb on memory works without a server.
    await SqliteDb.open(":memory:").close();
  });
});
