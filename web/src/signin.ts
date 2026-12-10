// The Entra sign-in of the web app: the authorization code flow with PKCE and a redirect, with no MSAL dependency.
// The same method as Orchestra's web app (orchestra: packages/client-core/src/signin.ts).

/** `GET /api/config` with Entra sign-in. All values are public. */
export interface EntraConfig {
  tenantId: string;
  /** The client ID of the app registration that has `<switchboard>/app/` as a SPA redirect URI. */
  clientId: string;
  /** The full scope of the API, `api://<API client ID>/Switchboard.Use`. */
  scope: string;
}

interface Tokens {
  access: string;
  refresh?: string;
  expires: number;
}

const TOKENS = "switchboard.web.tokens";
const PKCE = "switchboard.web.pkce";
const RESTART = "switchboard.web.restart";
/** A token that expires in less than this time gets a refresh first. */
const MARGIN_MS = 60_000;
const PKCE_MAX_AGE_MS = 15 * 60_000;
const RESTART_GAP_MS = 2 * 60_000;

const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

export class SignInError extends Error {}

export class EntraSignIn {
  private refreshing: Promise<string | null> | null = null;

  constructor(
    private readonly config: EntraConfig,
    private readonly redirectUri: string,
    private readonly storage: Storage = localStorage,
  ) {}

  private get authority(): string {
    return `https://login.microsoftonline.com/${encodeURIComponent(this.config.tenantId)}/oauth2/v2.0`;
  }

  private read<T>(key: string): T | null {
    try {
      return JSON.parse(this.storage.getItem(key) ?? "null") as T | null;
    } catch {
      return null;
    }
  }

  /** Goes to the sign-in page of Entra. The page goes away. */
  async start(): Promise<void> {
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
    const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
    this.storage.setItem(PKCE, JSON.stringify({ verifier, state, at: Date.now(), hash: location.hash }));
    location.assign(
      `${this.authority}/authorize?` +
        new URLSearchParams({
          client_id: this.config.clientId,
          response_type: "code",
          redirect_uri: this.redirectUri,
          response_mode: "query",
          scope: `${this.config.scope} offline_access openid profile`,
          state,
          code_challenge: challenge,
          code_challenge_method: "S256",
        }),
    );
  }

  /**
   * Completes a sign-in when the query has the answer of Entra. Returns the page (hash) to go back to, or null when
   * the query had no answer.
   */
  async complete(search: string): Promise<string | null> {
    const query = new URLSearchParams(search);
    if (!query.has("code") && !query.has("error")) return null;
    const pkce = this.read<{ verifier: string; state: string; at: number; hash: string }>(PKCE);
    this.storage.removeItem(PKCE);
    if (query.has("error")) throw new SignInError(query.get("error_description") || query.get("error") || "the sign-in failed");
    if (!pkce || pkce.state !== query.get("state")) throw new SignInError("the sign-in answer does not agree with the request");
    if (Date.now() - pkce.at > PKCE_MAX_AGE_MS) throw new SignInError("the sign-in request is too old");
    this.save(
      await this.tokenRequest({ grant_type: "authorization_code", code: query.get("code")!, redirect_uri: this.redirectUri, code_verifier: pkce.verifier }),
    );
    return pkce.hash || "";
  }

  /** Removes the tokens and signs in again, at most once in two minutes (no redirect loop). */
  restart(): boolean {
    const last = Number(this.storage.getItem(RESTART) ?? 0);
    if (Date.now() - last < RESTART_GAP_MS) return false;
    this.storage.setItem(RESTART, String(Date.now()));
    this.storage.removeItem(TOKENS);
    void this.start();
    return true;
  }

  signOut(): void {
    this.storage.removeItem(TOKENS);
    this.storage.removeItem(PKCE);
    location.assign(`${this.authority}/logout?` + new URLSearchParams({ post_logout_redirect_uri: this.redirectUri }));
  }

  get signedIn(): boolean {
    return this.read<Tokens>(TOKENS) !== null;
  }

  /** A usable access token, after a refresh if needed. Null: sign in. */
  async token(): Promise<string | null> {
    const tokens = this.read<Tokens>(TOKENS);
    if (tokens && tokens.expires > Date.now() + MARGIN_MS) return tokens.access;
    if (!tokens?.refresh) return null;
    this.refreshing ??= this.tokenRequest({ grant_type: "refresh_token", refresh_token: tokens.refresh, scope: `${this.config.scope} offline_access` })
      .then(
        (updated) => {
          this.save(updated);
          return updated.access;
        },
        () => {
          this.storage.removeItem(TOKENS);
          return null;
        },
      )
      .finally(() => {
        this.refreshing = null;
      });
    return this.refreshing;
  }

  private save(tokens: Tokens): void {
    this.storage.setItem(TOKENS, JSON.stringify({ ...tokens, refresh: tokens.refresh ?? this.read<Tokens>(TOKENS)?.refresh }));
  }

  private async tokenRequest(fields: Record<string, string>): Promise<Tokens> {
    const answer = await fetch(`${this.authority}/token`, { method: "POST", body: new URLSearchParams({ client_id: this.config.clientId, ...fields }) });
    const value = (await answer.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; expires_in?: number; error?: string; error_description?: string };
    if (!answer.ok || !value.access_token) throw new SignInError(value.error_description || value.error || `the token request answered ${answer.status}`);
    return {
      access: value.access_token,
      expires: Date.now() + (value.expires_in ?? 3600) * 1000,
      ...(value.refresh_token ? { refresh: value.refresh_token } : {}),
    };
  }
}
