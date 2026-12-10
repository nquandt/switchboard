/**
 * OAuth discovery for credentials with `discover: true`. Switchboard reads protected-resource and authorization-server
 * metadata. It registers dynamically when the server supports DCR, or uses a configured client ID when it does not.
 * Registrations are sealed in the credential store under the owner `client:oauth`.
 * Each request carries the `resource` of RFC 8707 (the URL of the upstream), as the MCP spec asks.
 */
import type { UpstreamConfig } from "./config.ts";
import type { CredentialStore } from "./credentials.ts";
import type { DiscoverClient, OAuthClient } from "./oauth.ts";

type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** The owner of the stored registrations in the credential store. */
export const REGISTRATION_OWNER = "client:oauth";

interface Registration {
  /** The upstream URL and the redirect URI it was made for: a change of either registers again. */
  url: string;
  redirectUri: string;
  authorizationUrl: string;
  tokenUrl: string;
  clientId: string;
  clientSecret: string | null;
  scopes: string[];
}

export class DiscoveryError extends Error {}

export class OAuthDiscovery {
  private readonly fetchImpl: Fetch;
  private readonly running = new Map<string, Promise<Registration>>();

  constructor(
    private readonly store: CredentialStore,
    options: { fetch?: Fetch; clientName?: string } = {},
  ) {
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.clientName = options.clientName ?? "switchboard";
  }

  private readonly clientName: string;

  /** For oauthClients (oauth.ts). */
  readonly client: DiscoverClient = async (upstream, redirectUri, clientId) => {
    const registration = await this.registration(upstream, redirectUri, clientId);
    const found: Partial<OAuthClient> = {
      authorizationUrl: registration.authorizationUrl,
      tokenUrl: registration.tokenUrl,
      clientId: registration.clientId,
      scopes: registration.scopes,
      authorizationParams: { resource: upstream.url },
      tokenParams: { resource: upstream.url },
    };
    if (registration.clientSecret) {
      const secret = registration.clientSecret;
      found.clientAuth = async () => ({ client_secret: secret });
    }
    return found;
  };

  /** The stored registration, or a new one (only with a redirect URI: a refresh never registers). */
  private async registration(upstream: UpstreamConfig, redirectUri: string | null, clientId?: string): Promise<Registration> {
    const raw = await this.store.get(REGISTRATION_OWNER, upstream.name);
    const stored = raw ? (JSON.parse(raw) as Registration) : null;
    if (stored && stored.url === upstream.url && (redirectUri === null || stored.redirectUri === redirectUri) && (!clientId || stored.clientId === clientId)) return stored;
    if (redirectUri === null) throw new DiscoveryError(`switchboard is not registered at the authorization server of ${upstream.name}; connect again`);
    const key = `${upstream.name}\u0000${redirectUri}`;
    let work = this.running.get(key);
    if (!work) {
      work = this.register(upstream, redirectUri, clientId).finally(() => this.running.delete(key));
      this.running.set(key, work);
    }
    return work;
  }

  private async getJson(url: string): Promise<Record<string, unknown> | null> {
    let response: Response;
    try {
      response = await this.fetchImpl(url, { headers: { accept: "application/json" }, redirect: "error", signal: AbortSignal.timeout(15_000) });
    } catch {
      return null;
    }
    if (!response.ok) return null;
    return (await response.json().catch(() => null)) as Record<string, unknown> | null;
  }

  /** Well-known URLs of RFC 8615 with the path of the issuer or resource after the well-known part. */
  private static wellKnown(base: string, name: string): string[] {
    const url = new URL(base);
    const path = url.pathname.replace(/\/+$/, "");
    const urls = [`${url.origin}/.well-known/${name}${path}`];
    if (path) urls.push(`${url.origin}/.well-known/${name}`);
    return urls;
  }

  private async register(upstream: UpstreamConfig, redirectUri: string, clientId?: string): Promise<Registration> {
    // 1. The protected resource metadata names the authorization server; without it, the server is its own.
    let issuer = new URL(upstream.url).origin;
    let scopes: string[] = [];
    for (const url of OAuthDiscovery.wellKnown(upstream.url, "oauth-protected-resource")) {
      const metadata = await this.getJson(url);
      const servers = metadata?.authorization_servers;
      if (Array.isArray(servers) && typeof servers[0] === "string") {
        issuer = servers[0];
        if (Array.isArray(metadata?.scopes_supported)) scopes = metadata.scopes_supported.filter((item): item is string => typeof item === "string");
        break;
      }
    }
    // 2. The authorization server metadata (OpenID configuration as a fallback).
    let server: Record<string, unknown> | null = null;
    for (const url of [...OAuthDiscovery.wellKnown(issuer, "oauth-authorization-server"), ...OAuthDiscovery.wellKnown(issuer, "openid-configuration")]) {
      server = await this.getJson(url);
      if (server) break;
    }
    const authorizationUrl = server?.authorization_endpoint;
    const tokenUrl = server?.token_endpoint;
    const registrationUrl = server?.registration_endpoint;
    if (typeof authorizationUrl !== "string" || typeof tokenUrl !== "string") {
      throw new DiscoveryError(`${upstream.name} does not publish its authorization server; set the OAuth fields by hand`);
    }
    if (clientId) {
      const registration: Registration = { url: upstream.url, redirectUri, authorizationUrl, tokenUrl, clientId, clientSecret: null, scopes };
      await this.store.put(REGISTRATION_OWNER, upstream.name, JSON.stringify(registration));
      return registration;
    }
    if (typeof registrationUrl !== "string") {
      throw new DiscoveryError(`the authorization server of ${upstream.name} has no client registration; set clientId by hand`);
    }
    // 3. Register switchboard as a public client (PKCE).
    let response: Response;
    try {
      response = await this.fetchImpl(registrationUrl, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          client_name: this.clientName,
          redirect_uris: [redirectUri],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        }),
        redirect: "error",
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      throw new DiscoveryError(`the client registration of ${upstream.name} did not answer`);
    }
    const body = (await response.json().catch(() => ({}))) as { client_id?: string; client_secret?: string; error?: string };
    if (!response.ok || typeof body.client_id !== "string") {
      throw new DiscoveryError(`the authorization server of ${upstream.name} refused the client registration: ${body.error ?? `HTTP ${response.status}`}`);
    }
    const registration: Registration = {
      url: upstream.url,
      redirectUri,
      authorizationUrl,
      tokenUrl,
      clientId: body.client_id,
      clientSecret: typeof body.client_secret === "string" ? body.client_secret : null,
      scopes,
    };
    await this.store.put(REGISTRATION_OWNER, upstream.name, JSON.stringify(registration));
    return registration;
  }
}
