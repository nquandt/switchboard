/**
 * The start of a deployed instance. `Handoff.start()` opens the copy in Blob Storage when there is one, and tries to
 * get the lease in the background. On a new deploy there is no copy yet, so right after `start()` the instance has no
 * database at all: neither a reader (no copy) nor the writer (the lease is still on its way). Reading the
 * configuration then fails with "the database is not ready", the process exits, and the next start fails the same way,
 * because the copy is only ever made by a writer.
 *
 * So the entry point waits until a read can get a database: the copy (a reader), or the lease and the restored file
 * (the writer). On a new deploy that is the writer, which then seeds the configuration and makes the first copy.
 */

/** The part of `Handoff` that the wait needs. */
export interface Startable {
  readonly ready: boolean;
  readonly role: string;
}

/**
 * Resolves when `handoff.ready` is true. Throws after `timeoutMs` (a stopped handoff throws at once), so a process that
 * never gets a database fails with a clear message instead of hanging.
 */
export async function waitUntilReady(
  handoff: Startable,
  options: { timeoutMs?: number; pollMs?: number; log?: (line: string) => void; now?: () => number } = {},
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 90_000;
  const pollMs = options.pollMs ?? 200;
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.error(line));
  const started = now();
  let told = false;
  while (!handoff.ready) {
    if (handoff.role === "stopped") throw new Error("the database stopped before it was ready");
    if (now() - started >= timeoutMs) {
      throw new Error(`the database was not ready after ${Math.round(timeoutMs / 1000)} s: no copy in Blob Storage, and the lease was not acquired`);
    }
    if (!told) {
      log("database: no copy in Blob Storage yet; waiting for the lease to make the first one");
      told = true;
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

/**
 * The public address of switchboard (`SWITCHBOARD_PUBLIC_URL`), as an origin such as `https://switchboard.example.com`.
 * It is the base of the OAuth redirect URI (and of its client registration), of the sign-in metadata and of the MCP
 * URL; request headers never are, outside the development mode. Required outside the development mode: a deployed
 * service refuses to start without it. In the development mode it may be unset (null: the address of each request).
 */
export function publicUrlFrom(env: Record<string, string | undefined>, dev: boolean): string | null {
  const raw = env.SWITCHBOARD_PUBLIC_URL?.trim();
  if (!raw) {
    if (dev) return null;
    throw new Error(
      "set SWITCHBOARD_PUBLIC_URL to the public address of switchboard, such as https://<the container app's FQDN or custom domain> " +
        "(the OAuth redirect URI and the sign-in metadata use it), or SWITCHBOARD_DEV_AUTH=1",
    );
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`SWITCHBOARD_PUBLIC_URL is not a URL: ${raw}`);
  }
  if (url.protocol !== "https:" && !(dev && url.protocol === "http:")) throw new Error("SWITCHBOARD_PUBLIC_URL must start with https:// (http:// only in the development mode)");
  if ((url.pathname !== "/" && url.pathname !== "") || url.search || url.hash || url.username || url.password) {
    throw new Error("SWITCHBOARD_PUBLIC_URL must be an origin only, such as https://switchboard.example.com (no path, query or user)");
  }
  return url.origin;
}

/**
 * The store of the database, from the environment (docs/design.md, "Stack"):
 *
 * - `SWITCHBOARD_DB_URL` (http(s)://host/<db>/) with `SWITCHBOARD_DB_TOKEN`: sqliteless over Hrana (db-libsql.ts). No
 *   file, no Litestream, no lease: the handoff never starts. The token is required outside the development mode; an
 *   open local server (`SQLITELESS_OPEN=true`) needs none.
 * - Else the file `SWITCHBOARD_DB` (default switchboard.db), with Litestream and the handoff when
 *   `SWITCHBOARD_REPLICA_ACCOUNT` is set (the default, unchanged).
 *
 * The URL together with a setting of the file store (`SWITCHBOARD_DB` or `SWITCHBOARD_REPLICA_ACCOUNT`) is refused:
 * the service would not know which data is the right one.
 */
export type StoreSettings =
  | { kind: "sqliteless"; url: string; authToken?: string }
  | { kind: "file"; path: string; replica: { account: string; container: string; path: string; syncInterval: string } | null };

export function storeFrom(env: Record<string, string | undefined>, dev: boolean): StoreSettings {
  const url = env.SWITCHBOARD_DB_URL?.trim();
  if (url) {
    const file = ["SWITCHBOARD_DB", "SWITCHBOARD_REPLICA_ACCOUNT"].filter((name) => env[name]);
    if (file.length > 0) {
      throw new Error(`SWITCHBOARD_DB_URL (sqliteless) replaces the file store: unset ${file.join(" and ")}, or unset SWITCHBOARD_DB_URL`);
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new Error("SWITCHBOARD_DB_URL must be an HTTP(S) URL, such as https://<host>/switchboard/");
    }
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) {
      throw new Error("SWITCHBOARD_DB_URL must be an HTTP(S) URL without credentials (the token goes in SWITCHBOARD_DB_TOKEN)");
    }
    const authToken = env.SWITCHBOARD_DB_TOKEN?.trim();
    if (!authToken && !dev) throw new Error("SWITCHBOARD_DB_URL needs SWITCHBOARD_DB_TOKEN, the bearer token of the database (or SWITCHBOARD_DEV_AUTH=1 for an open local server)");
    return { kind: "sqliteless", url, ...(authToken ? { authToken } : {}) };
  }
  const path = env.SWITCHBOARD_DB ?? "switchboard.db";
  const account = env.SWITCHBOARD_REPLICA_ACCOUNT;
  return {
    kind: "file",
    path,
    replica: account
      ? {
          account,
          container: env.SWITCHBOARD_REPLICA_CONTAINER ?? "sqlite",
          path: env.SWITCHBOARD_REPLICA_PATH ?? "switchboard",
          syncInterval: env.SWITCHBOARD_REPLICA_SYNC_INTERVAL ?? "1s",
        }
      : null,
  };
}
