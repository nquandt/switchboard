/**
 * The credentials of the upstreams. They stay in the gateway: an agent never sees them. A stored credential is kept
 * by owner (an opaque principal, auth.ts `Caller.owner`) and upstream name.
 */
import type { Caller } from "./auth.ts";
import { credentialFor, type CredentialConfig, type CredentialEntryConfig, type UpstreamConfig } from "./config.ts";
import type { SecretStore } from "./secrets.ts";

export interface CredentialStore {
  /** The secret of this owner for this upstream, or null. Never logged. */
  get(owner: string, upstream: string): Promise<string | null>;
  put(owner: string, upstream: string, secret: string): Promise<void>;
  delete(owner: string, upstream: string): Promise<void>;
  /** Replace the secret only when the row is still there; false when it is gone. */
  update(owner: string, upstream: string, secret: string): Promise<boolean>;
}

export class MemoryCredentialStore implements CredentialStore {
  private readonly secrets = new Map<string, string>();

  private key(owner: string, upstream: string): string {
    return `${owner}\u0000${upstream}`;
  }

  async get(owner: string, upstream: string): Promise<string | null> {
    return this.secrets.get(this.key(owner, upstream)) ?? null;
  }

  async put(owner: string, upstream: string, secret: string): Promise<void> {
    this.secrets.set(this.key(owner, upstream), secret);
  }

  async delete(owner: string, upstream: string): Promise<void> {
    this.secrets.delete(this.key(owner, upstream));
  }

  async update(owner: string, upstream: string, secret: string): Promise<boolean> {
    if (!this.secrets.has(this.key(owner, upstream))) return false;
    this.secrets.set(this.key(owner, upstream), secret);
    return true;
  }
}

export class CredentialMissing extends Error {
  constructor(
    readonly upstream: string,
    message?: string,
  ) {
    super(message ?? `no credential for ${upstream}; connect it in switchboard first`);
  }
}

/**
 * Gives the access token of a credential that switchboard gets or refreshes for the caller: `oauth`, `entra` and
 * `github-app` and `managed-identity` (tokens.ts). Throws CredentialMissing when there is none.
 */
export interface AccessTokens {
  accessToken(caller: Caller, upstream: UpstreamConfig, entry: CredentialEntryConfig): Promise<string>;
}

/** True when the owner keeps their own credential for this upstream: set (`per-user`) or connected (`oauth`, `entra`). */
export function ownCredential(credential: CredentialConfig): boolean {
  return credential.kind === "per-user" || credential.kind === "oauth" || credential.kind === "entra";
}

/** The headers that carry the credential of an upstream for the caller's owner. */
export async function credentialHeaders(
  upstream: UpstreamConfig,
  caller: Caller,
  store: CredentialStore,
  env: Record<string, string | undefined> = process.env,
  tokens?: AccessTokens,
  secrets?: SecretStore,
): Promise<Record<string, string>> {
  const entry = credentialFor(upstream, caller.owner);
  if (!entry) throw new CredentialMissing(upstream.name);
  if (entry.kind === "none") return {};
  let secret: string | null;
  switch (entry.kind) {
    case "static":
      secret = entry.secretName ? (await secrets?.get(entry.secretName)) ?? null : entry.env ? env[entry.env] ?? null : null;
      break;
    case "per-user":
      secret = await store.get(caller.owner, upstream.name);
      break;
    case "oauth":
    case "entra":
    case "github-app":
    case "managed-identity":
      if (!tokens) throw new CredentialMissing(upstream.name);
      secret = await tokens.accessToken(caller, upstream, entry);
      break;
  }
  if (!secret) throw new CredentialMissing(upstream.name);
  return { [entry.header]: entry.scheme ? `${entry.scheme} ${secret}` : secret };
}
