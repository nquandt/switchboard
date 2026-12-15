/**
 * The database of a store test. Default: a new SQLite memory database (the file store, db.ts), as before.
 *
 * With SWITCHBOARD_TEST_SQLITELESS_URL (and SWITCHBOARD_TEST_SQLITELESS_TOKEN when the server has auth), the tests run
 * on a remote database over Hrana (db-libsql.ts), such as a local sqliteless (Docker with Azurite, as the CI job
 * test-sqliteless). There is one remote database, so each open drops every table, index, view and trigger in it, sets
 * `user_version` to 0 and runs the migrations: a test uses one database at a time, and the test files run one at a
 * time (Bun's default). An open first waits for the reset and the queued writes of the database before it, and retires
 * it: a later call on it (background work of an earlier test, such as a host that still polls) fails at once instead of
 * writing into the database of the next test.
 */
import { LibsqlDb } from "../src/db-libsql.ts";
import { migrateDb, SqliteDb, type Changed, type Db, type SqlValue, type Statement } from "../src/db.ts";

const remoteUrl = process.env.SWITCHBOARD_TEST_SQLITELESS_URL?.trim() || null;

export const usesSqliteless = remoteUrl !== null;

/** A Db that waits for its reset before each call, and refuses calls once a newer test database is open. */
class ResetFirst implements Db {
  retired = false;

  constructor(
    readonly db: LibsqlDb,
    readonly ready: Promise<void>,
  ) {}
  /** Checked before and after the wait for the reset: a call never reaches the database once a newer one is open. */
  private async live(): Promise<void> {
    this.check();
    await this.ready;
    this.check();
  }
  private check(): void {
    if (this.retired) throw new Error("test database: a newer test opened its own database");
  }
  async all<T>(sql: string, ...params: SqlValue[]): Promise<T[]> {
    await this.live();
    return this.db.all<T>(sql, ...params);
  }
  async get<T>(sql: string, ...params: SqlValue[]): Promise<T | null> {
    await this.live();
    return this.db.get<T>(sql, ...params);
  }
  async run<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): Promise<Changed<T>> {
    await this.live();
    return this.db.run<T>(sql, ...params);
  }
  async batch(statements: readonly Statement[]): Promise<Changed[]> {
    await this.live();
    return this.db.batch(statements);
  }
  async close(): Promise<void> {
    await this.ready.catch(() => undefined);
    return this.db.close();
  }
}

async function reset(db: LibsqlDb): Promise<void> {
  // Not the tables of SQLite (sqlite_*) or of Litestream (_litestream_*: sqliteless replicates the database with it).
  const objects = await db.all<{ type: string; name: string }>(
    `SELECT type, name FROM sqlite_master
     WHERE name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_litestream\\_%' ESCAPE '\\'
       AND type IN ('table', 'view', 'trigger') ORDER BY type DESC`,
  );
  // One batch: one round trip and one commit, not one for each object.
  await db.batch([
    ...objects.map(({ type, name }) => ({ sql: `DROP ${type.toUpperCase()} IF EXISTS "${name.replaceAll('"', '""')}"` })),
    { sql: "PRAGMA user_version = 0" },
  ]);
  await migrateDb(db);
}

let previous: ResetFirst | null = null;

/** A new, empty database with the tables of switchboard. */
export function openTestDb(): Db {
  if (!remoteUrl) return SqliteDb.open(":memory:");
  const token = process.env.SWITCHBOARD_TEST_SQLITELESS_TOKEN?.trim();
  const db = LibsqlDb.open({ url: remoteUrl, ...(token ? { authToken: token } : {}) });
  const before = previous;
  if (before) before.retired = true;
  // After the reset of the database before (its reads and writes are not under its write lock), then after the writes
  // it still has queued: one reset at a time, and nothing of an earlier test after it.
  const settled = before ? before.ready.catch(() => undefined).then(() => before.db.idle()) : Promise.resolve();
  const opened = new ResetFirst(db, settled.then(() => reset(db)));
  previous = opened;
  return opened;
}
