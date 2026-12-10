/**
 * The database of switchboard: one embedded SQLite file (`bun:sqlite`). In a deploy, Litestream keeps the file in
 * Blob Storage and a blob lease selects the one writer (src/handoff, docs/design.md "Stack"). Each migration runs
 * once, by `user_version`, and only on the writer.
 *
 * The stores use a `DbSource`: reads from `read()` (on a replica that is not the writer, the read-only copy in Blob
 * Storage), writes from `write()` (which waits for the writer role), one write at a time.
 */
import { Database } from "bun:sqlite";

const MIGRATIONS: string[] = [
  // 1: configuration versions, per-user credentials, audit.
  `
  CREATE TABLE config_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    actor TEXT NOT NULL,
    json TEXT NOT NULL
  );
  CREATE TABLE credentials (
    user_id TEXT NOT NULL,
    upstream TEXT NOT NULL,
    sealed BLOB NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (user_id, upstream)
  );
  CREATE TABLE audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    event TEXT NOT NULL,
    user_id TEXT NOT NULL,
    interface TEXT NOT NULL,
    profile TEXT,
    request_id TEXT,
    upstream TEXT NOT NULL,
    tool TEXT NOT NULL,
    tier TEXT,
    outcome TEXT NOT NULL,
    ms INTEGER NOT NULL,
    attributes TEXT NOT NULL
  );
  CREATE INDEX audit_at ON audit (at);
  CREATE INDEX audit_user ON audit (user_id, at);
  `,
  // 2: credentials and the audit by owner (an opaque principal; a person is user:<object ID>); OAuth connect states.
  // A credential of version 1 keeps its sealing context (the bare user ID): column aad (store.ts).
  `
  CREATE TABLE credentials_v2 (
    owner TEXT NOT NULL,
    upstream TEXT NOT NULL,
    sealed BLOB NOT NULL,
    aad INTEGER NOT NULL DEFAULT 2,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner, upstream)
  );
  INSERT INTO credentials_v2 (owner, upstream, sealed, aad, created_at, updated_at)
    SELECT 'user:' || user_id, upstream, sealed, 1, created_at, updated_at FROM credentials;
  DROP TABLE credentials;
  ALTER TABLE credentials_v2 RENAME TO credentials;

  CREATE TABLE audit_v2 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    event TEXT NOT NULL,
    owner TEXT NOT NULL,
    user_id TEXT,
    interface TEXT NOT NULL,
    profile TEXT,
    request_id TEXT,
    upstream TEXT NOT NULL,
    tool TEXT NOT NULL,
    tier TEXT,
    outcome TEXT NOT NULL,
    ms INTEGER NOT NULL,
    attributes TEXT NOT NULL
  );
  INSERT INTO audit_v2 (id, at, event, owner, user_id, interface, profile, request_id, upstream, tool, tier, outcome, ms, attributes)
    SELECT id, at, event, 'user:' || user_id, user_id, interface, profile, request_id, upstream, tool, tier, outcome, ms, attributes FROM audit;
  DROP TABLE audit;
  ALTER TABLE audit_v2 RENAME TO audit;
  CREATE INDEX audit_at ON audit (at);
  CREATE INDEX audit_owner ON audit (owner, at);
  CREATE INDEX audit_user ON audit (user_id, at);

  CREATE TABLE oauth_states (
    state TEXT PRIMARY KEY,
    owner TEXT NOT NULL,
    upstream TEXT NOT NULL,
    verifier TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    return_to TEXT,
    expires_at TEXT NOT NULL
  );
  `,
  // 3: admin-managed secrets, sealed separately from per-owner upstream credentials.
  `
  CREATE TABLE admin_secrets (
    name TEXT PRIMARY KEY,
    sealed BLOB NOT NULL,
    updated_at TEXT NOT NULL,
    updated_by TEXT NOT NULL
  );
  `,
  // 4: the detail of an audit record (JSON), such as the reason of a denied call.
  `
  ALTER TABLE audit ADD COLUMN detail TEXT;
  `,
  // 5: MCP hosts in sandboxes (docs/mcp-hosts.md): one for each upstream and owner, with the pinned iroh endpoint ID.
  `
  CREATE TABLE mcp_hosts (
    name TEXT PRIMARY KEY,
    upstream TEXT NOT NULL,
    owner TEXT NOT NULL,
    sandbox_id TEXT,
    join_token_hash TEXT,
    endpoint_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE UNIQUE INDEX mcp_hosts_owner ON mcp_hosts (upstream, owner);
  `,
  // 6: the last tool list of each upstream with a host, for tools/list while the hosts are suspended (hosts.ts).
  // `version`: a hash of the upstream's configuration; a list of another version is not used.
  `
  CREATE TABLE mcp_host_tools (
    upstream TEXT PRIMARY KEY,
    version TEXT NOT NULL,
    tools TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  `,
  // 7: the hash of the browser nonce of a connect (oauth.ts): the callback must come from the browser that started it.
  // A state from before has no hash and is dropped (it could not be finished any more).
  `
  DELETE FROM oauth_states;
  ALTER TABLE oauth_states ADD COLUMN browser_hash TEXT NOT NULL DEFAULT '';
  `,
];

export interface DbSource {
  read(): Database;
  write(): Promise<Database>;
  close(): void;
}

/** Open a SQLite file to write, with the pragmas for Litestream, and run the migrations. */
export function openSqliteFile(path: string): Database {
  const db = new Database(path, { create: true, strict: true });
  // Litestream locks the file for a short time at a checkpoint. A write must wait, not fail.
  db.exec("PRAGMA busy_timeout = 5000");
  if (path !== ":memory:") db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA foreign_keys = ON");
  migrate(db);
  return db;
}

/** A plain file (development, tests): one connection for reads and writes. */
export function fileSource(path: string): DbSource {
  const db = openSqliteFile(path);
  return { read: () => db, write: async () => db, close: () => db.close() };
}

/** Runs writes one at a time: `write()` is async, and two writers must not interleave a transaction. */
export class Writer {
  private last: Promise<unknown> = Promise.resolve();

  constructor(private readonly source: DbSource) {}

  run<T>(work: (db: Database) => T): Promise<T> {
    const next = this.last.then(async () => {
      const db = await this.source.write();
      return db.transaction(() => work(db))();
    });
    this.last = next.catch(() => {});
    return next;
  }
}

export function migrate(db: Database): void {
  const current = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
  if (current > MIGRATIONS.length) throw new Error(`the database is version ${current}, newer than this switchboard`);
  for (let version = current; version < MIGRATIONS.length; version++) {
    db.transaction(() => {
      db.exec(MIGRATIONS[version]!);
      db.exec(`PRAGMA user_version = ${version + 1}`);
    })();
  }
}

/** The migrations, for the migration tests. */
export const MIGRATIONS_FOR_TEST: readonly string[] = MIGRATIONS;
