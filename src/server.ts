/**
 * The HTTP routes. Every interface uses the same MCP endpoint:
 *
 * - `POST /mcp` and `POST /mcp/<profile>`: the MCP endpoint. Sand's relay entry is `https://<switchboard>`, thus the
 *   relay calls `<switchboard>/mcp`. A person's harness uses the same address.
 * - `GET /.well-known/oauth-protected-resource[/mcp...]`: where a harness finds the Entra sign-in (RFC 9728).
 * - `/api/me/*`: the person API (api.ts).
 * - `GET /connect/callback`: where an upstream's OAuth sign-in returns (oauth.ts).
 * - `GET /api/config`: the public settings of the web app (no sign-in). `GET /app/*`: the web app (web/).
 * - `GET /healthz` (the service runs) and `GET /ready` (reads work; the state of the writer handoff).
 * - `GET /v1/version` (no sign-in): the version, the API version and what this version needs from other products.
 */
import { adminHandler } from "./admin.ts";
import { apiHandler } from "./api.ts";
import type { AgentIdentity, Authenticators } from "./auth.ts";
import type { Config } from "./config.ts";
import type { Gateway } from "./gateway.ts";
import { mcpHandler } from "./mcp.ts";
import { clearConnectCookie, connectCookieOf, OAuthError, type OAuthFlows } from "./oauth.ts";
import type { ConfigStore, SqliteAuditSink, SqliteCredentialStore } from "./store.ts";
import type { KeyStore } from "./keys.ts";
import { UnavailableError } from "./handoff/handoff.ts";
import type { SecretStore } from "./secrets.ts";

export interface ProtectedResource {
  tenantId: string;
  /** The scope that a harness asks for, for example `api://<client ID>/Switchboard.Use`. */
  scope: string;
}

export interface ServerOptions {
  /**
   * The public address of switchboard, for example `https://switchboard.example.com`: the base of the OAuth redirect
   * URI, of the sign-in metadata and of the MCP URL. Required outside the development mode (main.ts refuses to start
   * without it). Not set (development only): the address of each request, from its headers.
   */
  publicUrl?: string;
  auth: Authenticators;
  gateway: Gateway;
  version: string;
  /** Set when the direct interface is on. */
  protectedResource?: ProtectedResource;
  /** The configuration (for the person API). */
  config?: Config;
  /** The stored credentials. Set with `config`: the person API `/api/me/*` is on. */
  credentials?: SqliteCredentialStore;
  /** Managed secrets for the admin API; absent when secrets are not configured. */
  secrets?: SecretStore;
  /** Managed signing keys for the admin API; only with switchboard's Key Vault. */
  keys?: KeyStore;
  /** The audit store, for the person's history. */
  audit?: SqliteAuditSink;
  /** OAuth connect. Set: `oauth` upstreams can be connected. */
  oauth?: OAuthFlows;
  /** The configuration versions. Set (with `credentials`): the admin API `/api/admin/*` is on. */
  configs?: ConfigStore;
  /** The agent identities switchboard knows (for the admin area). */
  identities?: AgentIdentity[];
  /** The image tag of a deploy, shown by `/healthz`. */
  image?: string | null;
  /** The web app (the explorer). */
  web?: WebOptions;
  /** The state of the writer handoff, for `/ready` (the readiness probe). Not set: always ready. */
  ready?: () => { ready: boolean; role: string; epoch: number };
}

export interface WebOptions {
  /** The built web app (web/dist). Null: `/app/` is not served (the API still is, for `bun run dev:web`). */
  dir: string | null;
  /** The Entra sign-in of the web app; null in the development mode (the dev user header). */
  signIn: { tenantId: string; clientId: string; scope: string } | null;
}

/**
 * The API version of switchboard's interfaces (the MCP endpoint, the sand interface, `/api/me/*`, `/api/admin/*`). A
 * change that breaks a client increments it (README, "Compatibility").
 */
export const API_VERSION = 1;

/** What this version needs from the other products: none. Switchboard calls no other product; they call it. */
export const REQUIRES: Record<string, { version: string; api: number }> = {};

const PROFILE = /^\/mcp(?:\/([a-z][a-z0-9-]{0,31}))?\/?$/;
const METADATA = "/.well-known/oauth-protected-resource";

export function router(options: ServerOptions): (request: Request) => Promise<Response> {
  const resource = options.protectedResource;
  const fixed = options.publicUrl?.replace(/\/$/, "");
  // A deployed service always has `fixed`: request headers (`host`, `x-forwarded-host`) never name the redirect URI.
  const baseOf = (request: Request): string => {
    if (fixed) return fixed;
    const url = new URL(request.url);
    const proto = request.headers.get("x-forwarded-proto") ?? url.protocol.replace(":", "");
    const host = request.headers.get("x-forwarded-host") ?? request.headers.get("host") ?? url.host;
    return `${proto}://${host}`;
  };
  // The base of each request: for the connect link of `credential_missing`, and for the sign-in metadata (direct).
  const mcpFor = (base: string) =>
    mcpHandler({
      auth: options.auth,
      gateway: options.gateway,
      version: options.version,
      appUrl: base,
      ...(resource ? { resourceMetadataUrl: `${base}${METADATA}` } : {}),
    });
  const fixedMcp = fixed ? mcpFor(fixed) : null;
  const api =
    options.credentials && options.config
      ? apiHandler({
          auth: options.auth,
          gateway: options.gateway,
          config: options.config,
          credentials: options.credentials,
          baseOf,
          ...(options.audit ? { audit: options.audit } : {}),
          ...(options.oauth ? { oauth: options.oauth } : {}),
          ...(options.configs
            ? {
                admin: adminHandler({
                  gateway: options.gateway,
                  configs: options.configs,
                  credentials: options.credentials,
                  baseOf,
                  ...(options.audit ? { audit: options.audit } : {}),
                  ...(options.secrets ? { secrets: options.secrets } : {}),
                  ...(options.keys ? { keys: options.keys } : {}),
                  ...(options.oauth ? { oauth: options.oauth } : {}),
                  ...(options.identities ? { identities: options.identities } : {}),
                }),
              }
            : {}),
        })
      : null;
  const callback =
    options.oauth && options.config ? connectCallback(options.oauth, options.gateway, (request) => baseOf(request).startsWith("https://")) : null;
  const route = routes(options, { baseOf, mcpFor, fixedMcp, api, callback, resource });
  // The database is not there for a moment (sqliteless restarts, or a copy that is not the writer): 503 with
  // Retry-After, so the caller tries again. Any other error stays as it was.
  return async (request) => {
    try {
      return await route(request);
    } catch (error) {
      if (!(error instanceof UnavailableError)) throw error;
      return Response.json({ error: error.message }, { status: 503, headers: { "retry-after": String(error.retryAfterSeconds) } });
    }
  };
}

function routes(
  options: ServerOptions,
  parts: {
    baseOf: (request: Request) => string;
    mcpFor: (base: string) => (request: Request, profile: string | null) => Promise<Response>;
    fixedMcp: ((request: Request, profile: string | null) => Promise<Response>) | null;
    api: ((request: Request, path: string[]) => Promise<Response>) | null;
    callback: ((request: Request) => Promise<Response>) | null;
    resource: ProtectedResource | undefined;
  },
): (request: Request) => Promise<Response> {
  const { baseOf, mcpFor, fixedMcp, api, callback, resource } = parts;
  return async (request) => {
    const { pathname } = new URL(request.url);
    if (options.web && pathname === "/api/config") {
      const signIn = options.web.signIn;
      return Response.json(
        { version: options.version, mcpUrl: `${baseOf(request)}/mcp`, ...(signIn ? { mode: "entra", ...signIn } : { mode: "dev" }) },
        { headers: { "cache-control": "no-store" } },
      );
    }
    if (options.web?.dir && (pathname === "/" || pathname === "/app")) return Response.redirect(new URL("/app/", request.url).toString(), 302);
    if (options.web?.dir && pathname.startsWith("/app/")) return serveWeb(options.web.dir, pathname.slice(5));
    if (api && pathname.startsWith("/api/")) {
      let path: string[];
      try {
        path = pathname.slice(5).split("/").filter(Boolean).map(decodeURIComponent);
      } catch {
        return Response.json({ error: "the path is not valid" }, { status: 400 });
      }
      return api(request, path);
    }
    if (callback && pathname === "/connect/callback") {
      if (request.method !== "GET") return new Response(null, { status: 405, headers: { allow: "GET" } });
      return callback(request);
    }
    if (pathname === "/healthz") {
      return Response.json({ ok: true, version: options.version, ...(options.image ? { imageTag: options.image } : {}) });
    }
    if (pathname === "/v1/version") {
      if (request.method !== "GET") return new Response(null, { status: 405, headers: { allow: "GET" } });
      return Response.json(
        { version: options.version, api: API_VERSION, requires: REQUIRES, ...(options.image ? { imageTag: options.image } : {}) },
        { headers: { "cache-control": "no-store" } },
      );
    }
    if (pathname === "/ready") {
      const state = options.ready?.() ?? { ready: true, role: "writer", epoch: 0 };
      return Response.json(state, { status: state.ready ? 200 : 503 });
    }
    const profile = PROFILE.exec(pathname);
    if (profile) return (fixedMcp ?? mcpFor(baseOf(request)))(request, profile[1] ?? null);
    if (resource && (pathname === METADATA || pathname.startsWith(`${METADATA}/`))) {
      const base = baseOf(request);
      return Response.json({
        resource: `${base}${pathname.slice(METADATA.length) || "/mcp"}`,
        authorization_servers: [`https://login.microsoftonline.com/${resource.tenantId}/v2.0`],
        scopes_supported: [resource.scope],
        bearer_methods_supported: ["header"],
      });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  };
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** A small page for a browser with no web app to return to. */
function page(title: string, text: string, status = 200): Response {
  const body = `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${escapeHtml(title)}</title>` +
    `<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:4rem auto;padding:0 1rem"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p></body>`;
  return new Response(body, {
    status,
    headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" },
  });
}

/** Adds a query parameter to a path of switchboard. */
function withParam(path: string, key: string, value: string): string {
  const url = new URL(path, "http://switchboard");
  url.searchParams.set(key, value);
  return `${url.pathname}${url.search}${url.hash}`;
}

/**
 * `GET /connect/callback?code&state` (or `?error&state`): the end of an OAuth connect. It needs the cookie that the
 * start of the connect set in this browser (oauth.ts); without it, or with another browser's, nothing is stored.
 */
function connectCallback(oauth: OAuthFlows, gateway: Gateway, secureOf: (request: Request) => boolean): (request: Request) => Promise<Response> {
  return async (request) => {
    const params = new URL(request.url).searchParams;
    const state = params.get("state");
    const code = params.get("code");
    if (!state) return page("Not connected", "The link has no state. Start the connect again in switchboard.", 400);
    const secure = secureOf(request);
    const answer = (response: Response): Response => {
      response.headers.append("set-cookie", clearConnectCookie(state, secure));
      return response;
    };
    if (!code) {
      const reason = params.get("error_description") ?? params.get("error") ?? "no code";
      return answer(page("Not connected", `The upstream did not connect the account: ${reason}.`, 400));
    }
    try {
      const browser = connectCookieOf(request.headers.get("cookie"), state, secure);
      const done = await oauth.finish(state, code, browser, (name) => gateway.config.upstreams.find((upstream) => upstream.name === name));
      await gateway.forget(done.owner, done.upstream);
      if (done.returnTo) {
        return answer(new Response(null, { status: 303, headers: { location: withParam(done.returnTo, "connected", done.upstream), "cache-control": "no-store" } }));
      }
      return answer(page("Connected", `Your ${done.upstream} account is connected to switchboard. You can close this window.`));
    } catch (error) {
      if (error instanceof OAuthError) return answer(page("Not connected", error.message, 400));
      return answer(page("Not connected", "The connect failed. Try again later.", 502));
    }
  };
}

const WEB_HEADERS = {
  // The app talks only to switchboard and to Entra (its sign-in and token requests).
  "content-security-policy":
    "default-src 'self'; connect-src 'self' https://login.microsoftonline.com; img-src 'self' data:; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
};

/** A file of the built web app; any other path is the app itself (index.html), which routes by its hash. */
async function serveWeb(dir: string, path: string): Promise<Response> {
  const clean = path.split("/").filter((part) => part && part !== "." && part !== "..").join("/");
  if (clean) {
    const file = Bun.file(`${dir}/${clean}`);
    if (await file.exists()) {
      // Vite names the built files by their hash: they never change.
      const cache = clean.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache";
      return new Response(file, { headers: { ...WEB_HEADERS, "cache-control": cache } });
    }
  }
  const index = Bun.file(`${dir}/index.html`);
  if (!(await index.exists())) return Response.json({ error: "the web app is not built" }, { status: 404 });
  return new Response(index, { headers: { ...WEB_HEADERS, "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
}
