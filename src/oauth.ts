/**
 * OAuth connect: an owner connects their account of an upstream once, and switchboard keeps the tokens.
 *
 * The authorization code flow with PKCE (RFC 6749, RFC 7636), switchboard as the OAuth client of the upstream:
 * 1. `start`: the explorer (or a script) asks for a connect URL with the person's token. Switchboard stores a state
 *    (single use, 10 minutes) with the owner, the upstream and the PKCE verifier, and returns the authorization URL.
 *    The state also keeps the hash of a browser nonce; the answer to `start` sets the nonce in an HttpOnly cookie
 *    (`connectCookie`), so only the browser that started the connect can finish it.
 * 2. The browser signs in at the upstream, which redirects to `<switchboard>/connect/callback?code&state`.
 * 3. `finish`: switchboard takes the state (once), checks the browser's cookie against the state, trades the code for
 *    tokens at the token URL, and stores them sealed in the credential store, by owner and upstream.
 * 4. `accessToken`: the gateway asks for the access token of each call; one that ends within a minute is refreshed
 *    with the refresh token first. A refresh the upstream refuses removes the connection: the owner connects again.
 *
 * The callback carries no sign-in (the web app signs in with a bearer token, not a cookie), so the state names the
 * owner and the cookie binds it to the browser of that owner. A link with someone else's state, opened in another
 * browser, has no cookie or a wrong one and is refused before the code is traded. Tokens are never returned to a
 * caller or logged.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import { credentialFor, type UpstreamConfig } from "./config.ts";
import { CredentialMissing, type CredentialStore } from "./credentials.ts";
import { Writer, type DbSource } from "./db.ts";
import { DiscoveryError } from "./discovery.ts";

import type { SecretStore } from "./secrets.ts";
const STATE_MS = 10 * 60_000;
/** Refresh an access token that ends within this time. */
const EARLY_MS = 60_000;

/** The stored form of a connection (sealed in the credential store as JSON). */
export interface TokenSet {
  accessToken: string;
  refreshToken: string | null;
  /** Epoch milliseconds, or null when the upstream gave no lifetime. */
  expiresAt: number | null;
  scope: string | null;
}

/** A started connect: the URL of the upstream's sign-in, the state, and the browser nonce for `connectCookie`. */
export interface StartedConnect {
  url: string;
  state: string;
  browser: string;
}

function sha256(text: string): Buffer {
  return createHash("sha256").update(text).digest();
}

/** The name of the cookie that binds a connect to its browser: one for each state, so connects can run side by side. */
export function connectCookieName(state: string, secure: boolean): string {
  // `__Host-` (Secure, Path=/, no Domain): no other host, such as a sibling subdomain, can set or replace it.
  return `${secure ? "__Host-" : ""}switchboard-connect-${sha256(state).subarray(0, 12).toString("base64url")}`;
}

/**
 * The `set-cookie` value of a started connect. HttpOnly, SameSite=Lax (the upstream's redirect back is a top-level
 * GET, which carries a Lax cookie), Secure when switchboard is served over HTTPS, and as long as the state lives.
 */
export function connectCookie(started: { state: string; browser: string }, secure: boolean): string {
  return `${connectCookieName(started.state, secure)}=${started.browser}; Path=/; Max-Age=${STATE_MS / 1000}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

/** The `set-cookie` value that removes the cookie of a connect (at its callback). */
export function clearConnectCookie(state: string, secure: boolean): string {
  return `${connectCookieName(state, secure)}=; Path=/; Max-Age=0; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

/** The browser nonce of a connect from the request's `cookie` header, or null. */
export function connectCookieOf(cookieHeader: string | null, state: string, secure: boolean): string | null {
  if (!cookieHeader) return null;
  const name = connectCookieName(state, secure);
  for (const part of cookieHeader.split(";")) {
    const index = part.indexOf("=");
    if (index > 0 && part.slice(0, index).trim() === name) return part.slice(index + 1).trim() || null;
  }
  return null;
}

export class OAuthError extends Error {
  constructor(
    readonly code: "invalid_state" | "upstream_refused" | "not_oauth",
    message: string,
  ) {
    super(message);
  }
}

export interface OAuthOptions {
  source: DbSource;
  writer?: Writer;
  credentials: CredentialStore;
  env?: Record<string, string | undefined>;
  /** The OAuth clients; default: the `oauth` entries with secrets from `env` or `secrets`. */
  clients?: OAuthClients;
  /** Admin-managed OAuth client secrets. */
  secrets?: SecretStore;
  fetch?: (input: string, init?: RequestInit) => Promise<Response>;
  now?: () => number;
}

/**
 * An OAuth client of an upstream for one owner: the `oauth` credential, or Entra for an `entra` credential (the
 * connect of a person, tokens.ts). `clientAuth` gives the client's own credential for the token URL.
 */
export interface OAuthClient {
  authorizationUrl: string;
  tokenUrl: string;
  clientId: string;
  scopes: string[];
  authorizationParams: Record<string, string>;
  /** Also send the scopes with a refresh (Entra needs them). */
  refreshWithScope: boolean;
  clientAuth: () => Promise<Record<string, string>>;
  /** More parameters of each token request, such as the `resource` of RFC 8707. */
  tokenParams?: Record<string, string>;
  /**
   * A client found by discovery (discovery.ts): fills in the URLs and the client ID, registering switchboard first when
   * it must. `redirectUri` is null for a refresh (no registration then).
   */
  resolve?: (redirectUri: string | null) => Promise<Partial<OAuthClient>>;
}

/** Finds the OAuth client of an upstream for an owner, or null when that owner's credential does not connect. */
export type OAuthClients = (upstream: UpstreamConfig, owner: string) => OAuthClient | null;

/** Finds the OAuth client of an upstream with `discover: true` (discovery.ts). */
export type DiscoverClient = (upstream: UpstreamConfig, redirectUri: string | null, clientId?: string) => Promise<Partial<OAuthClient>>;

/** The OAuth client of an `oauth` credential entry. */
export function oauthClients(env: Record<string, string | undefined>, entra?: OAuthClients, discover?: DiscoverClient, secrets?: SecretStore): OAuthClients {
  return (upstream, owner) => {
    const entry = credentialFor(upstream, owner);
    if (entry?.kind === "entra") return entra?.(upstream, owner) ?? null;
    if (entry?.kind !== "oauth") return null;
    if (entry.discover && !discover) return null;
    return {
      authorizationUrl: entry.authorizationUrl ?? "",
      tokenUrl: entry.tokenUrl ?? "",
      clientId: entry.clientId ?? "",
      ...(entry.discover && discover ? { resolve: (redirectUri: string | null) => discover(upstream, redirectUri, entry.clientId) } : {}),
      scopes: entry.scopes,
      authorizationParams: entry.authorizationParams,
      refreshWithScope: false,
      clientAuth: async (): Promise<Record<string, string>> => {
        if (entry.clientSecretName) {
          const secret = await secrets?.get(entry.clientSecretName);
          if (!secret) throw new Error(`managed secret ${entry.clientSecretName} (the client secret of ${upstream.name}) is not set`);
          return { client_secret: secret };
        }
        if (!entry.clientSecretEnv) return {};
        const secret = env[entry.clientSecretEnv];
        if (!secret) throw new Error(`${entry.clientSecretEnv} (the client secret of ${upstream.name}) is not set`);
        return { client_secret: secret };
      },
    };
  };
}

function random(bytes: number): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(bytes))).toString("base64url");
}

async function challenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return Buffer.from(digest).toString("base64url");
}

/** True when the nonce is there and its hash is the one the state keeps (a state with no hash matches nothing). */
function sameBrowser(browser: string | null, stored: string): boolean {
  if (!browser || !stored) return false;
  const given = sha256(browser);
  const expected = Buffer.from(stored, "base64url");
  return expected.length === given.length && timingSafeEqual(given, expected);
}

export class OAuthFlows {
  private readonly writer: Writer;
  private readonly clients: OAuthClients;
  private readonly fetchImpl: (input: string, init?: RequestInit) => Promise<Response>;
  private readonly now: () => number;
  /** One refresh at a time for each owner and upstream: a second caller waits for the first. */
  private readonly refreshing = new Map<string, Promise<TokenSet>>();

  constructor(private readonly options: OAuthOptions) {
    this.writer = options.writer ?? new Writer(options.source);
    this.clients = options.clients ?? oauthClients(options.env ?? process.env, undefined, undefined, options.secrets);
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.now = options.now ?? Date.now;
  }

  /** True when this owner connects to the upstream with a sign-in in the browser. */
  connects(upstream: UpstreamConfig, owner: string): boolean {
    return this.clients(upstream, owner) !== null;
  }

  private async clientOf(upstream: UpstreamConfig, owner: string, redirectUri: string | null): Promise<OAuthClient> {
    const client = this.clients(upstream, owner);
    if (!client) throw new OAuthError("not_oauth", `${upstream.name} has no sign-in for ${owner}`);
    if (!client.resolve) return client;
    const found = await client.resolve(redirectUri);
    // Scopes set in the configuration win over the ones the server publishes.
    return { ...client, ...found, scopes: client.scopes.length > 0 ? client.scopes : (found.scopes ?? []) };
  }

  /**
   * A new connect for this owner: returns the authorization URL of the upstream, the state and the browser nonce. The
   * caller sets the nonce in the browser with `connectCookie`; the callback refuses the state without it.
   * `redirectUri` is `<switchboard>/connect/callback` (from the configured public address, never from the request);
   * `returnTo` is where the browser goes after the callback (a path of switchboard).
   */
  async start(owner: string, upstream: UpstreamConfig, redirectUri: string, returnTo: string | null): Promise<StartedConnect> {
    const credential = await this.clientOf(upstream, owner, redirectUri);
    const state = random(32);
    const browser = random(32);
    const verifier = random(48);
    const expires = new Date(this.now() + STATE_MS).toISOString();
    await this.writer.run((db) => {
      db.query("DELETE FROM oauth_states WHERE expires_at < ?").run(new Date(this.now()).toISOString());
      db.query(
        "INSERT INTO oauth_states (state, owner, upstream, verifier, redirect_uri, return_to, expires_at, browser_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(state, owner, upstream.name, verifier, redirectUri, returnTo, expires, sha256(browser).toString("base64url"));
    });
    const url = new URL(credential.authorizationUrl);
    for (const [key, value] of Object.entries(credential.authorizationParams)) url.searchParams.set(key, value);
    url.searchParams.set("response_type", "code");
    url.searchParams.set("client_id", credential.clientId);
    url.searchParams.set("redirect_uri", redirectUri);
    if (credential.scopes.length > 0) url.searchParams.set("scope", credential.scopes.join(" "));
    url.searchParams.set("state", state);
    url.searchParams.set("code_challenge", await challenge(verifier));
    url.searchParams.set("code_challenge_method", "S256");
    return { url: url.toString(), state, browser };
  }

  /**
   * The callback: takes the state once, checks the browser nonce (the cookie of `start`), trades the code for tokens
   * and stores them. Returns the owner, the upstream name and where the browser goes next. `upstreams` finds the
   * configuration of the upstream by name.
   */
  async finish(
    state: string,
    code: string,
    browser: string | null,
    upstreams: (name: string) => UpstreamConfig | undefined,
  ): Promise<{ owner: string; upstream: string; returnTo: string | null }> {
    const row = await this.writer.run((db) => {
      const found = db.query("SELECT * FROM oauth_states WHERE state = ?").get(state) as
        | { owner: string; upstream: string; verifier: string; redirect_uri: string; return_to: string | null; expires_at: string; browser_hash: string }
        | null;
      if (found) db.query("DELETE FROM oauth_states WHERE state = ?").run(state);
      return found;
    });
    if (!row || row.expires_at < new Date(this.now()).toISOString()) {
      throw new OAuthError("invalid_state", "this connect link is not valid or has expired; start again");
    }
    if (!sameBrowser(browser, row.browser_hash)) {
      throw new OAuthError("invalid_state", "this connect was not started in this browser; start it again here, in switchboard");
    }
    const upstream = upstreams(row.upstream);
    if (!upstream) throw new OAuthError("invalid_state", `the upstream ${row.upstream} is not in the configuration any more`);
    const tokens = await this.tokenRequest(upstream, await this.clientOf(upstream, row.owner, row.redirect_uri), {
      grant_type: "authorization_code",
      code,
      redirect_uri: row.redirect_uri,
      code_verifier: row.verifier,
    });
    await this.options.credentials.put(row.owner, upstream.name, JSON.stringify(tokens));
    return { owner: row.owner, upstream: upstream.name, returnTo: row.return_to };
  }

  /** Drop the connects of this upstream that have started and not come back (the kill switch). Returns how many. */
  async dropPending(upstream: string): Promise<number> {
    return this.writer.run((db) => db.query("DELETE FROM oauth_states WHERE upstream = ?").run(upstream).changes);
  }

  /** The access token of the owner's connection, refreshed when it ends within a minute. */
  async accessToken(owner: string, upstream: UpstreamConfig): Promise<string> {
    const stored = await this.options.credentials.get(owner, upstream.name);
    if (!stored) throw new CredentialMissing(upstream.name);
    let tokens = JSON.parse(stored) as TokenSet;
    if (this.ending(tokens)) tokens = await this.refresh(owner, upstream);
    return tokens.accessToken;
  }

  private ending(tokens: TokenSet): boolean {
    return tokens.expiresAt !== null && tokens.expiresAt - EARLY_MS <= this.now();
  }

  /**
   * One refresh at a time. The work reads the stored tokens again first: a caller that read the old tokens while
   * another refresh ran gets the new tokens, and does not send a refresh token that the upstream rotated or refused.
   */
  private refresh(owner: string, upstream: UpstreamConfig): Promise<TokenSet> {
    const key = `${owner}\u0000${upstream.name}`;
    const running = this.refreshing.get(key);
    if (running) return running;
    const work = (async () => {
      const latest = await this.options.credentials.get(owner, upstream.name);
      if (!latest) throw new CredentialMissing(upstream.name);
      const current = JSON.parse(latest) as TokenSet;
      if (!this.ending(current)) return current;
      const refreshToken = current.refreshToken;
      if (!refreshToken) throw new CredentialMissing(upstream.name);
      let tokens: TokenSet;
      try {
        const client = await this.clientOf(upstream, owner, null);
        tokens = await this.tokenRequest(upstream, client, {
          grant_type: "refresh_token",
          refresh_token: refreshToken,
          ...(client.refreshWithScope && client.scopes.length > 0 ? { scope: client.scopes.join(" ") } : {}),
        });
      } catch (error) {
        // The upstream refused the refresh token (revoked, expired): the owner connects again.
        if (error instanceof OAuthError && error.code === "upstream_refused") {
          await this.options.credentials.delete(owner, upstream.name);
          throw new CredentialMissing(upstream.name);
        }
        if (error instanceof DiscoveryError) throw new CredentialMissing(upstream.name, error.message);
        throw error;
      }
      // An upstream that does not rotate refresh tokens sends none: keep the one we have.
      const kept = { ...tokens, refreshToken: tokens.refreshToken ?? refreshToken };
      // Only over the row that is still there: an admin may have deleted every connection of the upstream (the kill
      // switch) while the refresh ran. Then the new tokens are dropped and the owner connects again.
      if (!(await this.options.credentials.update(owner, upstream.name, JSON.stringify(kept)))) throw new CredentialMissing(upstream.name);
      return kept;
    })();
    this.refreshing.set(key, work);
    return work.finally(() => this.refreshing.delete(key));
  }

  private async tokenRequest(upstream: UpstreamConfig, credential: OAuthClient, params: Record<string, string>): Promise<TokenSet> {
    const body = new URLSearchParams({ ...params, ...credential.tokenParams, client_id: credential.clientId, ...(await credential.clientAuth()) });
    let response: Response;
    try {
      response = await this.fetchImpl(credential.tokenUrl, {
        method: "POST",
        // GitHub answers in a form unless asked for JSON.
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body,
        redirect: "error",
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new Error(`the token URL of ${upstream.name} did not answer`);
    }
    const text = await response.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = Object.fromEntries(new URLSearchParams(text));
    }
    if (!response.ok || typeof json.error === "string" || typeof json.access_token !== "string") {
      const reason = typeof json.error === "string" ? json.error : `HTTP ${response.status}`;
      if (response.status >= 500) throw new Error(`the token URL of ${upstream.name} failed: ${reason}`);
      throw new OAuthError("upstream_refused", `${upstream.name} refused the token request: ${reason}`);
    }
    const expiresIn = Number(json.expires_in);
    return {
      accessToken: json.access_token as string,
      refreshToken: typeof json.refresh_token === "string" ? json.refresh_token : null,
      expiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? this.now() + expiresIn * 1000 : null,
      scope: typeof json.scope === "string" ? json.scope : null,
    };
  }
}
