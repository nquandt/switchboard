/**
 * The SQLite stores: the configuration (with each version kept), the per-user credentials (sealed), and the audit.
 * Every call is async (db.ts: the file store or sqliteless); a change is one statement or one batch.
 */
import type { AuditRecord, AuditSink } from "./audit.ts";
import { parseConfig, type Config } from "./config.ts";
import { CredentialMissing, type CredentialStore } from "./credentials.ts";
import type { Db } from "./db.ts";
import type { Sealer } from "./seal.ts";

/** A stored version of the configuration. */
export interface ConfigVersion {
  id: number;
  createdAt: string;
  actor: string;
}

/** The configuration changed since the version the change was based on. */
export class ConfigConflict extends Error {
  constructor(readonly latest: number) {
    super(`the configuration changed (now version ${latest}); load it again and repeat the change`);
  }
}

export class ConfigStore {
  constructor(private readonly db: Db) {}

  /** The newest configuration, or null when there is none yet. */
  async current(): Promise<Config | null> {
    return (await this.latest())?.config ?? null;
  }

  /** The newest version with its configuration, or null. */
  async latest(): Promise<(ConfigVersion & { config: Config }) | null> {
    const row = await this.db.get<VersionRow>("SELECT id, created_at, actor, json FROM config_versions ORDER BY id DESC LIMIT 1");
    return row ? { ...versionOf(row), config: parseConfig(JSON.parse(row.json)) } : null;
  }

  /** The id of the newest version (cheap: to see whether another revision changed it). */
  async latestId(): Promise<number | null> {
    const row = await this.db.get<{ id: number | null }>("SELECT MAX(id) AS id FROM config_versions");
    return row?.id ?? null;
  }

  /** The versions, newest first: the change log. */
  async versions(limit = 50, before?: number): Promise<ConfigVersion[]> {
    const rows = await this.db.all<VersionRow>(
      "SELECT id, created_at, actor, '' AS json FROM config_versions WHERE id < ? ORDER BY id DESC LIMIT ?",
      before ?? Number.MAX_SAFE_INTEGER,
      Math.min(Math.max(limit, 1), 200),
    );
    return rows.map(versionOf);
  }

  /** One version with its configuration (as it was stored). */
  async version(id: number): Promise<(ConfigVersion & { config: unknown }) | null> {
    const row = await this.db.get<VersionRow>("SELECT id, created_at, actor, json FROM config_versions WHERE id = ?", id);
    return row ? { ...versionOf(row), config: JSON.parse(row.json) } : null;
  }

  /**
   * Store a new version. The configuration is checked first; the old versions stay as the change log. With
   * `basedOn`, the change is refused (ConfigConflict) when another change came after that version.
   */
  async save(config: unknown, actor: string, now = new Date(), basedOn?: number): Promise<Config> {
    return (await this.saveVersion(config, actor, now, basedOn)).config;
  }

  async saveVersion(config: unknown, actor: string, now = new Date(), basedOn?: number): Promise<ConfigVersion & { config: Config }> {
    const parsed = parseConfig(config);
    const values = [now.toISOString(), actor, JSON.stringify(parsed)];
    // One statement: with `basedOn` the insert happens only when the newest version is still that one.
    const inserted =
      basedOn === undefined
        ? await this.db.run<{ id: number }>("INSERT INTO config_versions (created_at, actor, json) VALUES (?, ?, ?) RETURNING id", ...values)
        : await this.db.run<{ id: number }>(
            `INSERT INTO config_versions (created_at, actor, json)
             SELECT ?, ?, ? WHERE (SELECT COALESCE(MAX(id), 0) FROM config_versions) = ? RETURNING id`,
            ...values,
            basedOn,
          );
    const id = inserted.rows[0]?.id;
    if (id === undefined) throw new ConfigConflict((await this.latestId()) ?? 0);
    return { id: Number(id), createdAt: now.toISOString(), actor, config: parsed };
  }

  /** The configuration in the database, or the seed on the first start. */
  async currentOrSeed(seed: () => Config): Promise<Config> {
    return (await this.current()) ?? this.save(seed(), "seed");
  }
}

interface VersionRow {
  id: number;
  created_at: string;
  actor: string;
  json: string;
}

function versionOf(row: VersionRow): ConfigVersion {
  return { id: row.id, createdAt: row.created_at, actor: row.actor };
}

export class SqliteCredentialStore implements CredentialStore {
  constructor(
    private readonly db: Db,
    private readonly sealer: Sealer,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /**
   * The associated data of a sealed value: it binds the value to its row. Version 1 (before owners) used the bare
   * user ID; a row keeps its version until it is written again.
   */
  private context(owner: string, upstream: string, aad: number): string {
    const id = aad === 1 ? owner.replace(/^user:/, "") : owner;
    return `credential\u0000${id}\u0000${upstream}`;
  }

  async get(owner: string, upstream: string): Promise<string | null> {
    const row = await this.db.get<{ sealed: Uint8Array | ArrayBuffer; aad: number }>("SELECT sealed, aad FROM credentials WHERE owner = ? AND upstream = ?", owner, upstream);
    if (!row) return null;
    try {
      return await this.sealer.open(new Uint8Array(row.sealed), this.context(owner, upstream, row.aad));
    } catch {
      // Sealed with another key (a new SWITCHBOARD_SEAL_KEY, or a dev run with no key) or changed: a missing
      // credential that a new connect replaces, not a failure of the call.
      throw new CredentialMissing(upstream, `the stored connection to ${upstream} cannot be opened; connect it again in switchboard`);
    }
  }

  async put(owner: string, upstream: string, secret: string): Promise<void> {
    const sealed = await this.sealer.seal(secret, this.context(owner, upstream, 2));
    const at = this.now().toISOString();
    await this.db.run(
      `INSERT INTO credentials (owner, upstream, sealed, aad, created_at, updated_at) VALUES (?, ?, ?, 2, ?, ?)
       ON CONFLICT (owner, upstream) DO UPDATE SET sealed = excluded.sealed, aad = 2, updated_at = excluded.updated_at`,
      owner,
      upstream,
      sealed,
      at,
      at,
    );
  }

  async delete(owner: string, upstream: string): Promise<void> {
    await this.db.run("DELETE FROM credentials WHERE owner = ? AND upstream = ?", owner, upstream);
  }

  /** Replace the secret of a row that is still there; false when it is gone (deleted while a refresh ran). */
  async update(owner: string, upstream: string, secret: string): Promise<boolean> {
    const sealed = await this.sealer.seal(secret, this.context(owner, upstream, 2));
    const at = this.now().toISOString();
    const result = await this.db.run("UPDATE credentials SET sealed = ?, aad = 2, updated_at = ? WHERE owner = ? AND upstream = ?", sealed, at, owner, upstream);
    return result.changes > 0;
  }

  /**
   * Delete the stored connection of every owner for one upstream (the kill switch of the admin API). The OAuth client
   * registration of switchboard itself (owner `client:*`, discovery.ts) stays. Returns the owners whose row was deleted.
   */
  async deleteUpstream(upstream: string): Promise<string[]> {
    // One statement: the rows it deleted are the owners (RETURNING has no order).
    const deleted = await this.db.run<{ owner: string }>("DELETE FROM credentials WHERE upstream = ? AND owner NOT LIKE 'client:%' RETURNING owner", upstream);
    return deleted.rows.map((row) => row.owner).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  }

  /** The upstreams this owner has a credential for, with the time of the last change. Never the secret. */
  async list(owner: string): Promise<{ upstream: string; updatedAt: string }[]> {
    const rows = await this.db.all<{ upstream: string; updated_at: string }>("SELECT upstream, updated_at FROM credentials WHERE owner = ? ORDER BY upstream", owner);
    return rows.map((row) => ({ upstream: row.upstream, updatedAt: row.updated_at }));
  }
}

/** The fields of an audit search; each one given must match exactly. `since` is an ISO time. */
export interface AuditFilter {
  userId?: string | null;
  owner?: string | null;
  interface?: string | null;
  upstream?: string | null;
  tool?: string | null;
  outcome?: string | null;
  since?: string | null;
}

export class SqliteAuditSink implements AuditSink {
  /** The writes not yet done, for `flush`. */
  private readonly pending = new Set<Promise<unknown>>();

  constructor(
    private readonly db: Db,
    private readonly log: (line: string) => void = (line) => console.error(line),
  ) {}

  /** The write does not hold the tool call: it runs in the background, and a failure is logged. */
  write(record: AuditRecord): void {
    const work = this.db
      .run(
        `INSERT INTO audit (at, event, owner, user_id, interface, profile, request_id, upstream, tool, tier, outcome, ms, attributes, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        record.at,
        record.event,
        record.owner,
        record.userId,
        record.interface,
        record.profile,
        record.requestId,
        record.upstream,
        record.tool,
        record.tier,
        record.outcome,
        record.ms,
        JSON.stringify(record.attributes),
        record.detail ? JSON.stringify(record.detail) : null,
      )
      .catch((error: unknown) => this.log(`audit: the record was not stored: ${error instanceof Error ? error.message : "unknown error"}`));
    this.pending.add(work);
    void work.finally(() => this.pending.delete(work));
  }

  /** The newest records of this person (on every interface), newest first. Reads may lag the last sync. */
  history(userId: string, limit = 50, before?: number): Promise<(AuditRecord & { id: number })[]> {
    return this.search({ userId }, limit, before);
  }

  /** The records that match every given field, newest first (the admin audit search). */
  async search(filter: AuditFilter, limit = 50, before?: number): Promise<(AuditRecord & { id: number })[]> {
    const where = ["id < ?"];
    const values: (string | number)[] = [before ?? Number.MAX_SAFE_INTEGER];
    const columns: Record<Exclude<keyof AuditFilter, "since">, string> = {
      userId: "user_id",
      owner: "owner",
      interface: "interface",
      upstream: "upstream",
      tool: "tool",
      outcome: "outcome",
    };
    for (const [key, column] of Object.entries(columns) as [Exclude<keyof AuditFilter, "since">, string][]) {
      const value = filter[key];
      if (value === undefined || value === null || value === "") continue;
      where.push(`${column} = ?`);
      values.push(key === "userId" || key === "owner" ? value.toLowerCase() : value);
    }
    if (filter.since) {
      where.push("at >= ?");
      values.push(filter.since);
    }
    values.push(Math.min(Math.max(limit, 1), 200));
    const rows = await this.db.all<{
      id: number;
      at: string;
      event: "tool.call";
      owner: string;
      user_id: string | null;
      interface: string;
      profile: string | null;
      request_id: string | null;
      upstream: string;
      tool: string;
      tier: AuditRecord["tier"];
      outcome: AuditRecord["outcome"];
      ms: number;
      attributes: string;
      detail: string | null;
    }>(
      `SELECT id, at, event, owner, user_id, interface, profile, request_id, upstream, tool, tier, outcome, ms, attributes, detail
       FROM audit WHERE ${where.join(" AND ")} ORDER BY id DESC LIMIT ?`,
      ...values,
    );
    return rows.map((row) => ({
      id: row.id,
      at: row.at,
      event: row.event,
      owner: row.owner,
      userId: row.user_id,
      interface: row.interface,
      attributes: JSON.parse(row.attributes) as Record<string, string>,
      profile: row.profile,
      requestId: row.request_id,
      upstream: row.upstream,
      tool: row.tool,
      tier: row.tier,
      outcome: row.outcome,
      ms: row.ms,
      detail: row.detail ? (JSON.parse(row.detail) as Record<string, unknown>) : null,
    }));
  }

  /** Wait for the records written so far (tests, shutdown). */
  async flush(): Promise<void> {
    await Promise.all([...this.pending]);
  }

  /** Delete the records older than `days`. Returns the number deleted. */
  async prune(days: number, now = new Date()): Promise<number> {
    const before = new Date(now.getTime() - days * 86_400_000).toISOString();
    return (await this.db.run("DELETE FROM audit WHERE at < ?", before)).changes;
  }
}
