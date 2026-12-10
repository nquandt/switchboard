/**
 * Admin-managed secrets. In Azure they are in switchboard's own Key Vault (keyvault.ts); with no vault (a local run)
 * they are sealed in SQLite with the seal key. A value is never returned by list() and never logged.
 */
import { Writer, type DbSource } from "./db.ts";
import { SECRET_NAME_PATTERN } from "./config.ts";
import type { Sealer } from "./seal.ts";
import { KeyVault, KeyVaultError, MANAGED_PREFIX, objectName, vaultTime, type KeyVaultOptions } from "./keyvault.ts";
import type { ManagedIdentity } from "./tokens.ts";

const SECRET_NAME = SECRET_NAME_PATTERN;
const CACHE_MS = 5 * 60_000;

export interface SecretInfo {
  name: string;
  updatedAt: string | null;
}

export interface SecretStore {
  get(name: string): Promise<string | null>;
  put(name: string, value: string, by: string): Promise<void>;
  delete(name: string, by: string): Promise<void>;
  list(): Promise<SecretInfo[]>;
}

function checkName(name: string): void {
  if (!SECRET_NAME.test(name)) throw new Error("a secret name must match ^[a-z0-9][a-z0-9-]{0,62}$");
}

export class SealedSecretStore implements SecretStore {
  private readonly writer: Writer;

  constructor(
    private readonly source: DbSource,
    private readonly sealer: Sealer,
    private readonly now: () => Date = () => new Date(),
    writer?: Writer,
  ) {
    this.writer = writer ?? new Writer(source);
  }

  async get(name: string): Promise<string | null> {
    checkName(name);
    const row = this.source.read().query("SELECT sealed FROM admin_secrets WHERE name = ?").get(name) as { sealed: Uint8Array } | null;
    return row ? this.sealer.open(new Uint8Array(row.sealed), `admin-secret\u0000${name}`) : null;
  }

  async put(name: string, value: string, by: string): Promise<void> {
    checkName(name);
    const sealed = await this.sealer.seal(value, `admin-secret\u0000${name}`);
    const at = this.now().toISOString();
    await this.writer.run((db) =>
      db.query(
        `INSERT INTO admin_secrets (name, sealed, updated_at, updated_by) VALUES (?, ?, ?, ?)
         ON CONFLICT (name) DO UPDATE SET sealed = excluded.sealed, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
      ).run(name, sealed, at, by),
    );
  }

  async delete(name: string, _by: string): Promise<void> {
    checkName(name);
    await this.writer.run((db) => db.query("DELETE FROM admin_secrets WHERE name = ?").run(name));
  }

  async list(): Promise<SecretInfo[]> {
    return this.source.read().query("SELECT name, updated_at FROM admin_secrets ORDER BY name").all().map((row) => {
      const item = row as { name: string; updated_at: string };
      return { name: item.name, updatedAt: item.updated_at };
    });
  }
}

export interface KeyVaultSecretStoreOptions extends KeyVaultOptions {
  now?: () => number;
}

/** Admin-managed secrets in switchboard's own Key Vault, as the secrets `managed-<name>`. */
export class KeyVaultSecretStore implements SecretStore {
  private readonly vault: KeyVault;
  private readonly now: () => number;
  private readonly cache = new Map<string, { value: string; until: number }>();

  constructor(vaultUri: string, identity: ManagedIdentity, options: KeyVaultSecretStoreOptions = {}) {
    this.vault = new KeyVault(vaultUri, identity, options);
    this.now = options.now ?? Date.now;
  }

  private path(name: string): string {
    return `/secrets/${encodeURIComponent(MANAGED_PREFIX + name)}`;
  }

  async get(name: string): Promise<string | null> {
    checkName(name);
    const cached = this.cache.get(name);
    if (cached && cached.until > this.now()) return cached.value;
    const response = await this.vault.request(this.path(name));
    if (response.status === 404) return null;
    await this.vault.requireOk(response, "read a managed secret");
    const body = (await response.json()) as { value?: unknown };
    if (typeof body.value !== "string") throw new KeyVaultError("Key Vault returned a secret without a value");
    this.cache.set(name, { value: body.value, until: this.now() + CACHE_MS });
    return body.value;
  }

  async put(name: string, value: string, by: string): Promise<void> {
    checkName(name);
    const response = await this.vault.writeRecovering(
      () =>
        this.vault.request(this.path(name), {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ value, tags: { updatedBy: by } }),
        }),
      `/deletedsecrets/${encodeURIComponent(MANAGED_PREFIX + name)}/recover`,
      "write a managed secret",
    );
    await this.vault.requireOk(response, "write a managed secret");
    this.cache.delete(name);
  }

  async delete(name: string, _by: string): Promise<void> {
    checkName(name);
    const response = await this.vault.request(this.path(name), { method: "DELETE" });
    if (response.status !== 404) await this.vault.requireOk(response, "delete a managed secret");
    this.cache.delete(name);
  }

  async list(): Promise<SecretInfo[]> {
    const items = await this.vault.list<{ id?: unknown; attributes?: { updated?: unknown; created?: unknown } }>("/secrets", "list the managed secrets");
    const found: SecretInfo[] = [];
    for (const item of items) {
      const full = objectName(item.id, "secrets");
      if (!full?.startsWith(MANAGED_PREFIX)) continue;
      const name = full.slice(MANAGED_PREFIX.length);
      if (!SECRET_NAME.test(name)) continue;
      found.push({ name, updatedAt: vaultTime(item.attributes?.updated ?? item.attributes?.created) });
    }
    return found.sort((a, b) => a.name.localeCompare(b.name));
  }
}
