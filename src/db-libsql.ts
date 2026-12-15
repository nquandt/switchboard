/**
 * The second store (db.ts): a remote SQLite database served over Hrana, the libSQL protocol: sqliteless
 * (github.com/nquandt/sqliteless), where the lease, the restore and Litestream run inside the database service, not in
 * this process. Selected by SWITCHBOARD_DB_URL and SWITCHBOARD_DB_TOKEN (startup.ts, `storeFrom`); the default store
 * stays the file. A copy of the pattern of orchestra-control (services/orchestra-control/src/db-libsql.ts).
 *
 * - The client is `@libsql/client/web` (HTTP and WebSocket only): no native module in the image.
 * - No interactive transaction: `batch` is one Hrana batch in a write transaction (one round trip). The mutex keeps the
 *   writes of this process one at a time, as the file store does, so the server sees no busy wait from us.
 * - Values: integers come back as JS numbers (`intMode: "number"`; a value past 2^53-1 throws RangeError), a boolean
 *   argument is 1 or 0, a blob comes back as an ArrayBuffer (bun:sqlite: Uint8Array; the stores wrap it in a
 *   Uint8Array either way).
 * - Rows are copied to plain objects: libSQL rows are array-like objects with the columns as extra properties.
 */
import { createClient, type Client, type InValue, type ResultSet } from "@libsql/client/web";
import type { Changed, Db, SqlValue, Statement } from "./db.ts";
import { UnavailableError } from "./handoff/handoff.ts";

export interface LibsqlSettings {
  /** http(s)://host/<db>/ (sqliteless: the database URL, such as https://<host>/switchboard/). */
  url: string;
  /** The bearer token of the database (sqliteless token mode); unset for an open local server. */
  authToken?: string;
}

class Mutex {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(work: () => Promise<T>): Promise<T> {
    const before = this.tail;
    let release!: () => void;
    this.tail = new Promise((resolve) => (release = resolve));
    await before;
    try {
      return await work();
    } finally {
      release();
    }
  }

  /** Resolves when the writes queued so far are done. */
  idle(): Promise<void> {
    return this.tail;
  }
}

const libsqlValue = (value: SqlValue): InValue => (typeof value === "boolean" ? (value ? 1 : 0) : value);

function rows<T>(result: ResultSet): T[] {
  const { columns } = result;
  return result.rows.map((row) => {
    const plain: Record<string, unknown> = {};
    for (let i = 0; i < columns.length; i++) plain[columns[i]!] = row[i];
    return plain as T;
  });
}

function changed<T>(result: ResultSet): Changed<T> {
  return { rows: rows<T>(result), changes: result.rowsAffected, lastInsertRowid: Number(result.lastInsertRowid ?? 0) };
}

const UNAVAILABLE_STATUS = new Set([502, 503, 504]);
const UNAVAILABLE_TEXT = /ECONNRESET|ECONNREFUSED|ConnectionRefused|socket connection was closed|HTTP status 50[234]|STREAM_EXPIRED|stream .*closed/i;

/**
 * The database service is not there for a moment: a restart, a handover to a new revision, or a cold start behind the
 * ingress (502/503/504, a reset or refused connection, a closed stream). The libSQL client does not retry; the caller
 * gets UnavailableError (HTTP 503 with Retry-After, server.ts).
 *
 * The shapes (@libsql/client 0.18 on Bun): a reset is an Error with code ECONNRESET, a refused connection one with
 * code ConnectionRefused; a gateway status is a LibsqlError (SERVER_ERROR) whose cause, an HttpServerError, has
 * `status`. Thus the check walks the causes.
 */
export function unavailable(error: unknown): unknown {
  const seen = new Set<unknown>();
  for (let current = error; typeof current === "object" && current !== null && !seen.has(current); ) {
    seen.add(current);
    const e = current as { code?: unknown; message?: unknown; cause?: unknown; status?: unknown };
    const text = `${String(e.code ?? "")} ${String(e.message ?? "")}`;
    if (UNAVAILABLE_STATUS.has(Number(e.status)) || UNAVAILABLE_TEXT.test(text)) {
      return new UnavailableError(`the database is not available now: ${String(e.message ?? error)}`);
    }
    current = e.cause;
  }
  return error;
}

async function guard<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    throw unavailable(error);
  }
}

const libsqlStatement = ({ sql, params = [] }: Statement) => ({ sql, args: params.map(libsqlValue) });

export class LibsqlDb implements Db {
  private readonly lock = new Mutex();

  constructor(private readonly client: Client) {}

  static open(settings: LibsqlSettings): LibsqlDb {
    return new LibsqlDb(createClient({ url: settings.url, ...(settings.authToken ? { authToken: settings.authToken } : {}), intMode: "number" }));
  }

  async all<T>(sql: string, ...params: SqlValue[]): Promise<T[]> {
    return rows<T>(await guard(this.client.execute(libsqlStatement({ sql, params }))));
  }

  async get<T>(sql: string, ...params: SqlValue[]): Promise<T | null> {
    return (await this.all<T>(sql, ...params))[0] ?? null;
  }

  /**
   * A write that fails on the network (UnavailableError) may still have committed on the server: the client cannot
   * tell. The writes of switchboard are upserts, deletes and inserts of new rows; a repeated request is safe for all but
   * the audit and the configuration versions, where it can add a second row.
   */
  run<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): Promise<Changed<T>> {
    return guard(this.lock.run(async () => changed<T>(await this.client.execute(libsqlStatement({ sql, params })))));
  }

  /** One request: the server runs the statements in one write transaction. */
  async batch(statements: readonly Statement[]): Promise<Changed[]> {
    if (statements.length === 0) return [];
    const results = await guard(this.lock.run(() => this.client.batch(statements.map(libsqlStatement), "write")));
    return results.map((result) => changed(result));
  }

  /** Resolves when the writes queued so far are done (the tests, before they drop the tables). */
  idle(): Promise<void> {
    return this.lock.idle();
  }

  async close(): Promise<void> {
    this.client.close();
  }
}
