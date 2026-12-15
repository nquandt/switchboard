/**
 * The database of switchboard, SQLite in one of two stores:
 *
 * - A file (`bun:sqlite`), the default. In a deploy, Litestream keeps the file in Blob Storage and a blob lease selects
 *   the one writer (src/handoff, docs/design.md "Stack"). Each migration runs once, by `user_version`, and only on the
 *   writer.
 * - sqliteless (db-libsql.ts): a remote SQLite database over Hrana, selected by SWITCHBOARD_DB_URL. The lease, the
 *   restore and Litestream run in the database service, not in this process.
 *
 * The stores use a `Db`. Every call is async, because a remote store is a network round trip. There is no interactive
 * transaction: a change of more than one statement is one `batch` (one transaction, one round trip), and a write that
 * needs what it changed uses `RETURNING`. Reads go to `all` and `get` (with the handoff, on a replica that is not the
 * writer, the read-only copy in Blob Storage); writes go to `run` and `batch`, one at a time.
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

export type SqlValue = string | number | bigint | boolean | null | Uint8Array;

export interface Statement {
  sql: string;
  params?: readonly SqlValue[];
}

/** The result of a write: the rows of `RETURNING` (else none), the number of changed rows, and the last row ID. */
export interface Changed<T = Record<string, unknown>> {
  rows: T[];
  changes: number;
  lastInsertRowid: number;
}

export interface Db {
  /** The rows of a read. */
  all<T>(sql: string, ...params: SqlValue[]): Promise<T[]>;
  /** The first row of a read, or null. */
  get<T>(sql: string, ...params: SqlValue[]): Promise<T | null>;
  /** One write statement, in a transaction of its own. With `RETURNING`, `rows` has the changed rows. */
  run<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): Promise<Changed<T>>;
  /** Write statements in order, in one transaction: all or none. On a remote store, one round trip. */
  batch(statements: readonly Statement[]): Promise<Changed[]>;
  close(): Promise<void>;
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

/** One statement on a bun:sqlite connection: `RETURNING` rows with `all`, else `run`. */
function runOn<T>(db: Database, sql: string, params: readonly SqlValue[]): Changed<T> {
  const statement = db.query(sql);
  const values = params as SqlValue[] as never[];
  if (statement.columnNames.length > 0) {
    const rows = statement.all(...values) as T[];
    const { id } = db.query("SELECT last_insert_rowid() AS id").get() as { id: number };
    return { rows, changes: rows.length, lastInsertRowid: Number(id) };
  }
  const result = statement.run(...values);
  return { rows: [], changes: result.changes, lastInsertRowid: Number(result.lastInsertRowid) };
}

/**
 * The file store. `read` gives the connection of a read (with the handoff: the writer's file, or the read-only copy in
 * Blob Storage); `write` waits for the writer role. Writes run one at a time: `write` is async, and two writers must not
 * interleave a transaction. Each call runs at once on the connection: no `await` within a transaction.
 */
export class SqliteDb implements Db {
  private last: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly reader: () => Database,
    private readonly writer: () => Promise<Database>,
    private readonly closer: () => void,
  ) {}

  /** A plain file (development, tests): one connection for reads and writes. */
  static open(path: string): SqliteDb {
    const db = openSqliteFile(path);
    return new SqliteDb(() => db, async () => db, () => db.close());
  }

  async all<T>(sql: string, ...params: SqlValue[]): Promise<T[]> {
    return this.reader().query(sql).all(...(params as never[])) as T[];
  }

  async get<T>(sql: string, ...params: SqlValue[]): Promise<T | null> {
    return (this.reader().query(sql).get(...(params as never[])) as T | null) ?? null;
  }

  run<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): Promise<Changed<T>> {
    return this.write((db) => runOn<T>(db, sql, params));
  }

  batch(statements: readonly Statement[]): Promise<Changed[]> {
    return this.write((db) => statements.map(({ sql, params = [] }) => runOn(db, sql, params)));
  }

  async close(): Promise<void> {
    this.closer();
  }

  private write<T>(work: (db: Database) => T): Promise<T> {
    const next = this.last.then(async () => {
      const db = await this.writer();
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

/** The statements of one migration, one by one (a Hrana batch takes one statement in each step). */
export function migrationStatements(version: number): string[] {
  return MIGRATIONS[version]!.split(";").map((statement) => statement.trim()).filter(Boolean);
}

/**
 * The migrations on a `Db` (the remote store): every missing one in one batch, with the new `user_version`, thus one
 * transaction and one round trip. Two instances that start together (two revisions in a deploy) can both try it: the
 * one that comes second fails on a table that is there already; it then reads the version again, and a database that
 * is now up to date is fine.
 */
export async function migrateDb(db: Db): Promise<void> {
  const version = async () => (await db.get<{ user_version: number }>("PRAGMA user_version"))?.user_version ?? 0;
  const current = await version();
  if (current > MIGRATIONS.length) throw new Error(`the database is version ${current}, newer than this switchboard`);
  if (current === MIGRATIONS.length) return;
  const statements: Statement[] = [];
  for (let v = current; v < MIGRATIONS.length; v++) statements.push(...migrationStatements(v).map((sql) => ({ sql })));
  statements.push({ sql: `PRAGMA user_version = ${MIGRATIONS.length}` });
  try {
    await db.batch(statements);
  } catch (error) {
    if ((await version()) >= MIGRATIONS.length) return;
    throw error;
  }
}

/** The migrations, for the migration tests. */
export const MIGRATIONS_FOR_TEST: readonly string[] = MIGRATIONS;
