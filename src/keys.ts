/**
 * Admin-managed signing keys: the private keys of GitHub Apps (credential kind `github-app`). An admin uploads the PEM
 * once; switchboard imports it into its own Key Vault as an RSA key that can only sign (`key_ops: ["sign"]`), as the
 * key `managed-<name>`. Key Vault never gives a private key back, and switchboard keeps no copy: the PEM is not stored,
 * logged, audited or returned. The audit has the name and the RFC 7638 thumbprint of the public key.
 *
 * Keys need the vault: with no vault (a local run) there is no key store.
 */
import { createHash, createPrivateKey } from "node:crypto";
import { SECRET_NAME_PATTERN } from "./config.ts";
import { KeyVault, MANAGED_PREFIX, objectName, vaultTime, type KeyVaultOptions } from "./keyvault.ts";
import type { ManagedIdentity } from "./tokens.ts";

export interface KeyInfo {
  name: string;
  /** The key ID with no version: the URL an upstream's `keyUrl` names. */
  kid: string;
  updatedAt: string | null;
}

export interface ImportedKey {
  name: string;
  keyUrl: string;
  /** The key ID with its version. */
  kid: string;
  thumbprint: string;
}

export interface KeyStore {
  /** Imports the PEM of an RSA private key. Throws KeyFormatError for anything else. */
  import(name: string, pem: string, by: string): Promise<ImportedKey>;
  delete(name: string): Promise<void>;
  list(): Promise<KeyInfo[]>;
  /** The key URL of a name (no version). */
  keyUrl(name: string): string;
}

export class KeyFormatError extends Error {}

/** The members of an RSA JWK (RFC 7518 6.3), base64url. */
interface RsaJwk {
  kty?: string;
  n?: string;
  e?: string;
  d?: string;
  p?: string;
  q?: string;
  dp?: string;
  dq?: string;
  qi?: string;
}

/** The RSA private key of a PEM as a JWK, and the thumbprint of its public part. Never logs the key. */
export function rsaPrivateJwk(pem: string): { jwk: RsaJwk; thumbprint: string } {
  if (!/-----BEGIN (RSA )?PRIVATE KEY-----/.test(pem)) {
    throw new KeyFormatError("the PEM is not an unencrypted private key (BEGIN RSA PRIVATE KEY or BEGIN PRIVATE KEY)");
  }
  let jwk: RsaJwk;
  try {
    const key = createPrivateKey({ key: pem, format: "pem" });
    if (key.asymmetricKeyType !== "rsa") throw new KeyFormatError("the key is not an RSA key");
    jwk = key.export({ format: "jwk" }) as RsaJwk;
  } catch (error) {
    if (error instanceof KeyFormatError) throw error;
    throw new KeyFormatError("the PEM is not a readable private key");
  }
  if (jwk.kty !== "RSA" || !jwk.n || !jwk.e || !jwk.d) throw new KeyFormatError("the key is not an RSA private key");
  // RFC 7638: the SHA-256 of the required members in lexical order, with no spaces.
  const thumbprint = createHash("sha256").update(JSON.stringify({ e: jwk.e, kty: "RSA", n: jwk.n })).digest("base64url");
  return { jwk, thumbprint };
}

function checkName(name: string): void {
  if (!SECRET_NAME_PATTERN.test(name)) throw new KeyFormatError("a key name must match ^[a-z0-9][a-z0-9-]{0,62}$");
}

export class KeyVaultKeyStore implements KeyStore {
  private readonly vault: KeyVault;

  constructor(vaultUri: string, identity: ManagedIdentity, options: KeyVaultOptions = {}) {
    this.vault = new KeyVault(vaultUri, identity, options);
  }

  keyUrl(name: string): string {
    return `${this.vault.base}/keys/${MANAGED_PREFIX}${name}`;
  }

  async import(name: string, pem: string, by: string): Promise<ImportedKey> {
    checkName(name);
    const { jwk, thumbprint } = rsaPrivateJwk(pem);
    const vaultName = encodeURIComponent(MANAGED_PREFIX + name);
    const key = { kty: "RSA", n: jwk.n, e: jwk.e, d: jwk.d, p: jwk.p, q: jwk.q, dp: jwk.dp, dq: jwk.dq, qi: jwk.qi, key_ops: ["sign"] };
    const response = await this.vault.writeRecovering(
      () =>
        this.vault.request(`/keys/${vaultName}`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ key, attributes: { enabled: true }, tags: { updatedBy: by, thumbprint } }),
        }),
      `/deletedkeys/${vaultName}/recover`,
      "import a key",
    );
    await this.vault.requireOk(response, "import a key");
    const kid = ((await response.json()) as { key?: { kid?: unknown } }).key?.kid;
    if (typeof kid !== "string") throw new Error("Key Vault did not return the key ID");
    return { name, keyUrl: this.keyUrl(name), kid, thumbprint };
  }

  async delete(name: string): Promise<void> {
    checkName(name);
    const response = await this.vault.request(`/keys/${encodeURIComponent(MANAGED_PREFIX + name)}`, { method: "DELETE" });
    if (response.status !== 404) await this.vault.requireOk(response, "delete a key");
  }

  async list(): Promise<KeyInfo[]> {
    const items = await this.vault.list<{ kid?: unknown; attributes?: { updated?: unknown; created?: unknown } }>("/keys", "list the keys");
    const found: KeyInfo[] = [];
    for (const item of items) {
      const full = objectName(item.kid, "keys");
      if (!full?.startsWith(MANAGED_PREFIX)) continue;
      const name = full.slice(MANAGED_PREFIX.length);
      if (!SECRET_NAME_PATTERN.test(name)) continue;
      found.push({ name, kid: this.keyUrl(name), updatedAt: vaultTime(item.attributes?.updated ?? item.attributes?.created) });
    }
    return found.sort((a, b) => a.name.localeCompare(b.name));
  }
}

/** Whether a `keyUrl` of the configuration names this key (with or without a version). */
export function namesKey(keyUrl: string, key: string): boolean {
  const base = key.replace(/\/+$/, "");
  return keyUrl === base || keyUrl.startsWith(`${base}/`);
}
