/**
 * The tokens that switchboard gets for a call (docs/mcp-credentials.md 2): `oauth` connections, `entra` and
 * `github-app`. Switchboard never holds a credential that signs in as an Entra identity:
 *
 * - `entra`, a person (`user:` owner): on-behalf-of the person's own token when the call has it (direct interface),
 *   else the refresh token the person connected once (Entra as the OAuth provider of oauth.ts).
 * - `entra`, an agent identity or another owner: the token the caller sent in `x-switchboard-upstream-token`, checked
 *   (signature, tenant, audience, an app token of that agent identity). Entra has no on-behalf-of for app tokens.
 * - `github-app`: an installation token, from a JWT of the app that Key Vault signs (the private key stays there).
 * - `managed-identity`: a token of a user-assigned managed identity of the container, shared by the owners of the entry.
 *
 * Tokens are cached until a minute (GitHub: five minutes) before they end. Tokens are never logged.
 */
import { jwtVerify, type JWTVerifyGetKey } from "jose";
import { appOf, entraKeys, isAppToken, type Caller } from "./auth.ts";
import type { CredentialEntryConfig, UpstreamConfig } from "./config.ts";
import { CredentialMissing, type AccessTokens } from "./credentials.ts";
import type { OAuthClient, OAuthClients, OAuthFlows } from "./oauth.ts";
import { matches } from "./pattern.ts";

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;
type EntraEntry = Extract<CredentialEntryConfig, { kind: "entra" }>;
type GitHubAppEntry = Extract<CredentialEntryConfig, { kind: "github-app" }>;
type ManagedIdentityEntry = Extract<CredentialEntryConfig, { kind: "managed-identity" }>;

const ENTRA_EARLY_MS = 60_000;
const GITHUB_EARLY_MS = 5 * 60_000;
const AUTHORITY = "https://login.microsoftonline.com";

/** Switchboard's own Entra app: the client of on-behalf-of and of the `entra` connect. */
export interface EntraClientSettings {
  tenantId: string;
  /** The client ID of switchboard's API app registration. */
  clientId: string;
  /** Its client credential at the token URL: a secret, or a federated assertion of the managed identity. */
  clientAuth: () => Promise<Record<string, string>>;
  authority?: string;
}

/** No usable credential, with the reason (the agent sees it as `credential_missing`). */
export class TokenError extends CredentialMissing {
  constructor(message: string) {
    super("", message);
  }
}

/** The scopes of an `entra` entry, in full: `<resource>/<scope>`. */
export function entraScopes(entry: EntraEntry): string[] {
  const resource = entry.resource.replace(/\/+$/, "");
  return entry.scopes.map((scope) => (scope.includes("://") ? scope : `${resource}/${scope}`));
}

/** The Entra connect of a person for `entra` entries: the OAuth client that oauth.ts uses. */
export function entraOAuthClients(settings: EntraClientSettings): OAuthClients {
  const authority = `${settings.authority ?? AUTHORITY}/${settings.tenantId}/oauth2/v2.0`;
  return (upstream, owner): OAuthClient | null => {
    const entry = upstream.credentials.find((item) => item.owners.some((pattern) => matches(pattern, owner)));
    if (entry?.kind !== "entra" || !owner.startsWith("user:")) return null;
    return {
      authorizationUrl: `${authority}/authorize`,
      tokenUrl: `${authority}/token`,
      clientId: settings.clientId,
      scopes: [...entraScopes(entry), "offline_access"],
      authorizationParams: {},
      refreshWithScope: true,
      clientAuth: settings.clientAuth,
    };
  };
}

/**
 * The client credential of switchboard's API app: `SWITCHBOARD_CLIENT_SECRET`, else a token of the managed identity
 * for `api://AzureADTokenExchange` (a federated credential on the app registration). Null when neither is there.
 */
export function entraClientAuth(env: Record<string, string | undefined>, identity: ManagedIdentity | null): (() => Promise<Record<string, string>>) | null {
  const secret = env.SWITCHBOARD_CLIENT_SECRET;
  if (secret) return async () => ({ client_secret: secret });
  if (!identity) return null;
  return async () => ({
    client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    client_assertion: await identity.token("api://AzureADTokenExchange"),
  });
}

/** Tokens of the container's managed identity (Container Apps: IDENTITY_ENDPOINT and IDENTITY_HEADER). */
export class ManagedIdentity {
  private readonly cache = new Map<string, { token: string; until: number }>();

  constructor(
    private readonly endpoint: string,
    private readonly secret: string,
    private readonly clientId: string | null,
    private readonly fetchImpl: Fetch = (input, init) => fetch(input, init),
    private readonly now: () => number = Date.now,
  ) {}

  static fromEnv(env: Record<string, string | undefined>): ManagedIdentity | null {
    if (!env.IDENTITY_ENDPOINT || !env.IDENTITY_HEADER) return null;
    return new ManagedIdentity(env.IDENTITY_ENDPOINT, env.IDENTITY_HEADER, env.AZURE_CLIENT_ID ?? null);
  }

  /** The other user-assigned identities of the container, by client ID (`managed-identity` credentials). Null: none. */
  static byClientId(env: Record<string, string | undefined>): ((clientId: string) => ManagedIdentity) | null {
    const endpoint = env.IDENTITY_ENDPOINT;
    const secret = env.IDENTITY_HEADER;
    if (!endpoint || !secret) return null;
    const identities = new Map<string, ManagedIdentity>();
    return (clientId) => {
      let identity = identities.get(clientId);
      if (!identity) identities.set(clientId, (identity = new ManagedIdentity(endpoint, secret, clientId)));
      return identity;
    };
  }

  async token(resource: string): Promise<string> {
    const cached = this.cache.get(resource);
    if (cached && cached.until > this.now()) return cached.token;
    const url = new URL(this.endpoint);
    url.searchParams.set("api-version", "2019-08-01");
    url.searchParams.set("resource", resource);
    if (this.clientId) url.searchParams.set("client_id", this.clientId);
    const response = await this.fetchImpl(url.toString(), { headers: { "x-identity-header": this.secret }, signal: AbortSignal.timeout(20_000) });
    if (!response.ok) throw new TokenError(`the managed identity has no token for ${resource}: HTTP ${response.status}`);
    const body = (await response.json()) as { access_token?: string; expires_on?: string | number };
    if (!body.access_token) throw new TokenError(`the managed identity has no token for ${resource}`);
    const ends = Number(body.expires_on) * 1000;
    this.cache.set(resource, { token: body.access_token, until: (Number.isFinite(ends) ? ends : this.now() + 5 * 60_000) - ENTRA_EARLY_MS });
    return body.access_token;
  }
}

/** Signs RS256 with a key that stays in Key Vault: returns the signature of the SHA-256 of `data`. */
export type Signer = (keyUrl: string, data: Uint8Array) => Promise<Uint8Array>;

/** The Key Vault `sign` operation, with a token of the managed identity ("Key Vault Crypto Officer" on the vault). */
export function keyVaultSigner(identity: ManagedIdentity, fetchImpl: Fetch = (input, init) => fetch(input, init)): Signer {
  const kids = new Map<string, string>();
  return async (keyUrl, data) => {
    const token = await identity.token("https://vault.azure.net");
    const headers = { authorization: `Bearer ${token}`, "content-type": "application/json" };
    // The sign operation needs the key version: a URL without it is resolved to the current version once.
    let kid = kids.get(keyUrl);
    if (!kid) {
      const path = new URL(keyUrl).pathname.split("/").filter(Boolean);
      if (path.length >= 3) kid = keyUrl.replace(/\/+$/, "");
      else {
        const response = await fetchImpl(`${keyUrl.replace(/\/+$/, "")}?api-version=7.4`, { headers, signal: AbortSignal.timeout(20_000) });
        if (!response.ok) throw new TokenError(`Key Vault did not give the key ${keyUrl}: HTTP ${response.status}`);
        kid = ((await response.json()) as { key?: { kid?: string } }).key?.kid;
        if (!kid) throw new TokenError(`Key Vault did not give the key ${keyUrl}`);
      }
      kids.set(keyUrl, kid);
    }
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(data)));
    const response = await fetchImpl(`${kid}/sign?api-version=7.4`, {
      method: "POST",
      headers,
      body: JSON.stringify({ alg: "RS256", value: Buffer.from(digest).toString("base64url") }),
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new TokenError(`Key Vault did not sign with ${keyUrl}: HTTP ${response.status}`);
    const value = ((await response.json()) as { value?: string }).value;
    if (!value) throw new TokenError(`Key Vault did not sign with ${keyUrl}`);
    return new Uint8Array(Buffer.from(value, "base64url"));
  };
}

export interface TokenBrokerOptions {
  /** The OAuth connections (`oauth`, and the `entra` connect of a person). */
  oauth: OAuthFlows;
  /** Switchboard's Entra app, for on-behalf-of. Not set: no on-behalf-of; a person uses a connection. */
  entra?: EntraClientSettings | null;
  /** The tenant of agent identity tokens (default: `entra.tenantId`). */
  tenantId?: string | null;
  /** The keys of Entra tokens (default: the tenant's JWKS). */
  keys?: JWTVerifyGetKey;
  /** Signs the JWT of a GitHub App. Not set: `github-app` has no credential. */
  signer?: Signer | null;
  /** The managed identity of a client ID. Not set: `managed-identity` has no credential. */
  managedIdentity?: ((clientId: string) => ManagedIdentity) | null;
  fetch?: Fetch;
  now?: () => number;
}

interface Cached {
  token: string;
  until: number;
}

export class TokenBroker implements AccessTokens {
  private readonly fetchImpl: Fetch;
  private readonly now: () => number;
  private readonly cache = new Map<string, Cached>();
  private readonly running = new Map<string, Promise<Cached>>();
  private keys: JWTVerifyGetKey | null;

  constructor(private readonly options: TokenBrokerOptions) {
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? Date.now;
    this.keys = options.keys ?? null;
  }

  async accessToken(caller: Caller, upstream: UpstreamConfig, entry: CredentialEntryConfig): Promise<string> {
    switch (entry.kind) {
      case "oauth":
        return this.options.oauth.accessToken(caller.owner, upstream);
      case "entra":
        return this.entra(caller, upstream, entry);
      case "github-app":
        return this.githubApp(caller, upstream, entry);
      case "managed-identity":
        return this.managed(upstream, entry);
      default:
        throw new CredentialMissing(upstream.name);
    }
  }

  private async managed(upstream: UpstreamConfig, entry: ManagedIdentityEntry): Promise<string> {
    const identity = this.options.managedIdentity?.(entry.clientId);
    if (!identity) throw new CredentialMissing(upstream.name, `${upstream.name}: switchboard runs with no managed identity (IDENTITY_ENDPOINT) for its managed-identity credential`);
    try {
      return await identity.token(entry.resource);
    } catch (error) {
      // An identity that is not assigned to the container app: IMDS refuses its client ID.
      throw new CredentialMissing(upstream.name, `${upstream.name}: the managed identity ${entry.clientId} gave no token (is it assigned to the container app?): ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Once per key at a time; the result is cached until `until`. */
  private async cached(key: string, get: () => Promise<Cached>): Promise<string> {
    const hit = this.cache.get(key);
    if (hit && hit.until > this.now()) return hit.token;
    let work = this.running.get(key);
    if (!work) {
      work = get().finally(() => this.running.delete(key));
      this.running.set(key, work);
    }
    const fresh = await work;
    this.cache.set(key, fresh);
    return fresh.token;
  }

  private async entra(caller: Caller, upstream: UpstreamConfig, entry: EntraEntry): Promise<string> {
    if (!caller.owner.startsWith("user:")) return this.callerToken(caller, upstream, entry);
    const settings = this.options.entra;
    if (caller.assertion && settings) {
      const scope = entraScopes(entry).join(" ");
      return this.cached(`obo\u0000${caller.owner}\u0000${scope}`, () => this.onBehalfOf(settings, caller.assertion!, scope, upstream));
    }
    return this.options.oauth.accessToken(caller.owner, upstream);
  }

  private async onBehalfOf(settings: EntraClientSettings, assertion: string, scope: string, upstream: UpstreamConfig): Promise<Cached> {
    const body = new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      requested_token_use: "on_behalf_of",
      client_id: settings.clientId,
      assertion,
      scope,
      ...(await settings.clientAuth()),
    });
    const url = `${settings.authority ?? AUTHORITY}/${settings.tenantId}/oauth2/v2.0/token`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new TokenError("Entra did not answer the on-behalf-of request");
    }
    const json = (await response.json().catch(() => ({}))) as { access_token?: string; expires_in?: number | string; error?: string; error_description?: string };
    if (!response.ok || !json.access_token) {
      // Consent or conditional access the person must satisfy: they connect the upstream in the browser instead.
      if (json.error === "invalid_grant" || json.error === "interaction_required") throw new CredentialMissing(upstream.name);
      throw new TokenError(`Entra refused the on-behalf-of request for ${upstream.name}: ${json.error ?? `HTTP ${response.status}`}`);
    }
    const seconds = Number(json.expires_in);
    return { token: json.access_token, until: this.now() + (Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : 5 * 60_000) - ENTRA_EARLY_MS };
  }

  /** An agent identity's token for the upstream, sent by the caller: checked before it is passed on. */
  private async callerToken(caller: Caller, upstream: UpstreamConfig, entry: EntraEntry): Promise<string> {
    const token = caller.upstreamTokens?.[entry.resource];
    if (!token) throw new CredentialMissing(upstream.name);
    const tenantId = this.options.tenantId ?? this.options.entra?.tenantId;
    if (!tenantId) throw new TokenError("switchboard has no tenant to check an upstream token with");
    this.keys ??= entraKeys(tenantId);
    const bare = entry.resource.replace(/^api:\/\//, "").replace(/\/+$/, "");
    let payload;
    try {
      ({ payload } = await jwtVerify(token, this.keys, {
        issuer: [`${AUTHORITY}/${tenantId}/v2.0`, `https://sts.windows.net/${tenantId}/`],
        audience: [...new Set([entry.resource, bare, `api://${bare}`])],
        currentDate: new Date(this.now()),
      }));
    } catch {
      throw new TokenError(`the token for ${entry.resource} is not valid`);
    }
    if (payload.tid !== tenantId) throw new TokenError(`the token for ${entry.resource} is from a different tenant`);
    if (!isAppToken(payload)) throw new TokenError(`the token for ${entry.resource} is not an app token`);
    const app = appOf(payload)?.toLowerCase() ?? null;
    if (caller.agentClientId) {
      if (app !== caller.agentClientId.toLowerCase()) throw new TokenError(`the token for ${entry.resource} is not of ${caller.owner}`);
    } else if (caller.interface !== "sand") {
      // Only Sand's relay may vouch for an agent that switchboard does not know.
      throw new TokenError(`switchboard does not know the agent identity ${caller.owner}`);
    }
    return token;
  }

  private async githubApp(caller: Caller, upstream: UpstreamConfig, entry: GitHubAppEntry): Promise<string> {
    const installation = Object.entries(entry.installations).find(([pattern]) => matches(pattern, caller.owner))?.[1];
    const signer = this.options.signer;
    if (installation === undefined || !signer) throw new CredentialMissing(upstream.name);
    const key = `gh\u0000${entry.apiUrl}\u0000${entry.appId}\u0000${installation}\u0000${JSON.stringify(entry.permissions ?? null)}`;
    return this.cached(key, async () => {
      const jwt = await this.appJwt(entry, signer);
      let response: Response;
      try {
        response = await this.fetchImpl(`${entry.apiUrl.replace(/\/+$/, "")}/app/installations/${installation}/access_tokens`, {
          method: "POST",
          headers: {
            accept: "application/vnd.github+json",
            authorization: `Bearer ${jwt}`,
            "x-github-api-version": "2022-11-28",
            "content-type": "application/json",
          },
          body: JSON.stringify(entry.permissions ? { permissions: entry.permissions } : {}),
          redirect: "error",
          signal: AbortSignal.timeout(20_000),
        });
      } catch {
        throw new TokenError(`GitHub did not answer for the app of ${upstream.name}`);
      }
      const json = (await response.json().catch(() => ({}))) as { token?: string; expires_at?: string; message?: string };
      if (!response.ok || !json.token) throw new TokenError(`GitHub refused an installation token for ${upstream.name}: ${json.message ?? `HTTP ${response.status}`}`);
      const ends = json.expires_at ? Date.parse(json.expires_at) : NaN;
      return { token: json.token, until: (Number.isFinite(ends) ? ends : this.now() + 60 * 60_000) - GITHUB_EARLY_MS };
    });
  }

  /** The app's JWT: ten minutes at most, back-dated a minute for clock drift. */
  private async appJwt(entry: GitHubAppEntry, signer: Signer): Promise<string> {
    const seconds = Math.floor(this.now() / 1000);
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const input = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({ iat: seconds - 60, exp: seconds + 540, iss: entry.appId })}`;
    const signature = await signer(entry.keyUrl, new TextEncoder().encode(input));
    return `${input}.${Buffer.from(signature).toString("base64url")}`;
  }
}
