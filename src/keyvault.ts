/**
 * A small client of switchboard's own Key Vault (data plane, REST), with a token of the managed identity. Used by the
 * admin-managed secrets (secrets.ts) and keys (keys.ts). Values and key material are never logged.
 *
 * Names in the vault (docs/deploy.md, "Names in the vault"):
 * - `seal-key`: the seal key of stored credentials (secret; the deploy makes it once).
 * - `static-<env in kebab case>`: a static secret of the deploy (`staticSecrets`), read as an environment variable.
 * - `managed-<name>`: a secret or a key that an admin set in the admin area.
 */
import type { ManagedIdentity } from "./tokens.ts";

export const KEY_VAULT_API_VERSION = "7.4";
const KEY_VAULT_RESOURCE = "https://vault.azure.net";
/** The prefix of the secrets and keys that admins manage. */
export const MANAGED_PREFIX = "managed-";

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface KeyVaultOptions {
  fetch?: Fetch;
  /** Waits between the retries after a recover (tests pass a no-op). */
  sleep?: (ms: number) => Promise<void>;
}

export class KeyVaultError extends Error {}

export class KeyVault {
  readonly base: string;
  private readonly fetchImpl: Fetch;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(vaultUri: string, private readonly identity: ManagedIdentity, options: KeyVaultOptions = {}) {
    const vault = new URL(vaultUri);
    if (vault.protocol !== "https:" || vault.username || vault.password || vault.search || vault.hash || vault.pathname.replace(/\/+$/, "") !== "") {
      throw new KeyVaultError("SWITCHBOARD_SECRETS_VAULT must be the HTTPS URI of a Key Vault, such as https://<name>.vault.azure.net/");
    }
    this.base = vault.origin;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.sleep = options.sleep ?? ((ms) => Bun.sleep(ms));
  }

  url(path: string): string {
    const url = new URL(`${this.base}${path}`);
    url.searchParams.set("api-version", KEY_VAULT_API_VERSION);
    return url.toString();
  }

  async request(urlOrPath: string, init: RequestInit = {}): Promise<Response> {
    const url = urlOrPath.startsWith("/") ? this.url(urlOrPath) : urlOrPath;
    if (new URL(url).origin !== this.base) throw new KeyVaultError("Key Vault returned a link outside its vault");
    const token = await this.identity.token(KEY_VAULT_RESOURCE);
    return this.fetchImpl(url, {
      ...init,
      headers: { ...init.headers, authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(20_000),
    });
  }

  /** Throws with the status and the Key Vault error code (never the body: it can echo what was sent). */
  async requireOk(response: Response, action: string): Promise<void> {
    if (response.ok) return;
    const code = await errorCode(response);
    throw new KeyVaultError(`Key Vault could not ${action}: HTTP ${response.status}${code ? ` ${code}` : ""}`);
  }

  /** Every item of a list (it follows `nextLink`). */
  async list<T>(path: string, action: string): Promise<T[]> {
    const items: T[] = [];
    let next = this.url(path);
    while (next) {
      const response = await this.request(next);
      await this.requireOk(response, action);
      const body = (await response.json()) as { value?: T[]; nextLink?: unknown };
      items.push(...(body.value ?? []));
      next = typeof body.nextLink === "string" ? body.nextLink : "";
    }
    return items;
  }

  /**
   * Runs a write. A soft-deleted object of the same name (the vault has soft delete and purge protection) blocks a new
   * one with 409: the deleted object is recovered first, then the write runs again (the recover takes a few seconds).
   */
  async writeRecovering(write: () => Promise<Response>, recoverPath: string, action: string): Promise<Response> {
    let response = await write();
    if (response.status !== 409) return response;
    const recover = await this.request(recoverPath, { method: "POST" });
    if (!recover.ok && recover.status !== 409) await this.requireOk(recover, `recover the deleted object to ${action}`);
    for (let attempt = 0; attempt < 15; attempt += 1) {
      await this.sleep(2_000);
      response = await write();
      if (response.status !== 409) return response;
    }
    return response;
  }
}

/** The `error.code` of a Key Vault answer, such as `Forbidden` or `ObjectIsDeletedButRecoverable`. */
async function errorCode(response: Response): Promise<string | null> {
  try {
    const value = ((await response.json()) as { error?: { code?: unknown } }).error?.code;
    return typeof value === "string" && /^[A-Za-z]{1,64}$/.test(value) ? value : null;
  } catch {
    return null;
  }
}

/** The last segment of a Key Vault object ID (`https://<vault>/secrets/<name>` or `/keys/<name>[/<version>]`). */
export function objectName(id: unknown, collection: "secrets" | "keys"): string | null {
  if (typeof id !== "string") return null;
  try {
    const parts = new URL(id).pathname.split("/").filter(Boolean);
    return parts[0] === collection && parts[1] ? decodeURIComponent(parts[1]) : null;
  } catch {
    return null;
  }
}

/** An ISO time from a Key Vault attribute (seconds since 1970). */
export function vaultTime(value: unknown): string | null {
  const time = typeof value === "number" ? value * 1000 : typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(time) ? new Date(time).toISOString() : null;
}
