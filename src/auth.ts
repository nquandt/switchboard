/**
 * Who calls the gateway. Every interface calls the same endpoint (`POST /mcp`); the token tells which adapter
 * checks the call. Each adapter turns its call into the same `Caller`, so the gateway, the policy and the audit do
 * not depend on the interface.
 *
 * - `sand`: Sand's relay. An app token of Sand's managed identity with the app role `Switchboard.Relay`, and the
 *   headers `x-sand-principal`, `x-sand-user`, `x-sand-sandbox`, `x-sand-session`, `x-sand-labels`,
 *   `x-sand-profile`, `x-sand-request-id`. The headers are trusted only after the token check.
 * - `direct`: a person's own harness (Claude Code, Cursor, a script). A delegated Entra token for switchboard with
 *   the scope `Switchboard.Use`.
 *
 * The development mode (`SWITCHBOARD_DEV_AUTH=1`) skips the token and reads the same headers.
 */
import { createRemoteJWKSet, decodeJwt, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";

export const RELAY_ROLE = "Switchboard.Relay";
export const USER_SCOPE = "Switchboard.Use";

export interface Caller {
  /**
   * Whose connections the call uses: an opaque principal `<kind>:<id>`, in lower case. `user:<Entra object ID>` for a
   * person on every interface; for sand the sandbox owner from `x-sand-principal` (`agent:<identity>` for a sandbox
   * with an agent identity). Switchboard never reads the kind: stored credentials, upstream sessions and the `owner`
   * policy attribute use the whole string.
   */
  owner: string;
  /** The Entra object ID of the person behind the call, for the audit. Null when no person is involved (an agent). */
  userId: string | null;
  /** The interface of the call: "sand", "direct", or a later adapter. */
  interface: string;
  /**
   * Facts about the call that the policy can match and the audit records, with the same names on every interface:
   * `interface`, `owner`, and for sand `sand.sandbox`, `sand.session` and `label.<key>` for each session label. The
   * explorer adds `via: web`. Only an adapter sets them, after its token check.
   */
  attributes: Record<string, string>;
  /**
   * From `/mcp/<profile>`, or for sand from `x-sand-profile` (the profile that Sand fixed for the session). It can only
   * narrow what the rules grant (see policy.ts); it is never a policy attribute.
   */
  profile: string | null;
  requestId: string | null;
  /**
   * The person's own token for switchboard (direct interface only): the assertion of an on-behalf-of exchange for an
   * `entra` upstream. Never logged or stored.
   */
  assertion?: string | null;
  /**
   * Upstream tokens that the caller sent for an agent identity (`x-switchboard-upstream-token: <resource>=<token>`),
   * by resource. Checked before use (tokens.ts). Only an adapter sets them, after its token check.
   */
  upstreamTokens?: Record<string, string>;
  /** The client ID of the agent identity when the owner is one and it is known (its tokens have it as `azp`). */
  agentClientId?: string | null;
  /** The app roles of a person's token (direct interface), such as `Switchboard.Admin`. */
  roles?: string[];
}

/** The app role of an admin of switchboard (the admin area and `/api/admin/*`). */
export const ADMIN_ROLE = "Switchboard.Admin";

/** The header of an agent identity's upstream token: `<resource>=<token>`, one header per resource. */
export const UPSTREAM_TOKEN_HEADER = "x-switchboard-upstream-token";

/** The upstream tokens of a request, by resource. A value that is not `<resource>=<token>` is refused. */
export function upstreamTokensOf(headers: Headers): Record<string, string> {
  const raw = headers.get(UPSTREAM_TOKEN_HEADER);
  if (!raw) return {};
  const tokens: Record<string, string> = {};
  // Several headers of one name arrive joined with ", "; a token has no comma or space.
  for (const item of raw.split(/,\s*/)) {
    const at = item.indexOf("=");
    const resource = item.slice(0, at).trim();
    const token = item.slice(at + 1).trim();
    if (at <= 0 || !token || /\s/.test(token)) throw new AuthError(401, `${UPSTREAM_TOKEN_HEADER} must be <resource>=<token>`);
    tokens[resource] = token;
  }
  return tokens;
}

/** The agent identities that switchboard knows: the same JSON as Sand's SAND_IDENTITIES (name and clientId are read). */
export interface AgentIdentity {
  name: string;
  clientId: string;
}

export function parseIdentities(json: string | undefined): AgentIdentity[] {
  if (!json) return [];
  const value = JSON.parse(json) as { identities?: unknown } | unknown[];
  const list = Array.isArray(value) ? value : (value as { identities?: unknown }).identities;
  if (!Array.isArray(list)) throw new Error("the agent identities must be a list, or { identities: [...] }");
  return list.map((item) => {
    const { name, clientId } = item as { name?: unknown; clientId?: unknown };
    if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}$/.test(name) || typeof clientId !== "string") {
      throw new Error("each agent identity needs a name (lower case, digits, -) and a clientId");
    }
    return { name, clientId: clientId.toLowerCase() };
  });
}

/** A profile name: the same as the path `/mcp/<profile>` (server.ts) and the names in the configuration. */
export const PROFILE_NAME = /^[a-z][a-z0-9-]{0,31}$/;

/**
 * A refusal of a caller that passed the token check, for the audit: the caller (as far as it is known) and why.
 * `profile_mismatch`: Sand's `x-sand-profile` and the path `/mcp/<profile>` name two profiles.
 */
export interface Refusal {
  reason: "profile_mismatch";
  caller: Caller;
  detail: Record<string, unknown>;
}

export class AuthError extends Error {
  constructor(
    readonly status: 401 | 403,
    message: string,
    /** Set when the request is refused after the token check: the MCP endpoint writes an audit record of it. */
    readonly refusal?: Refusal,
  ) {
    super(message);
  }
}

/** The part of the request that an adapter sees. */
export interface AuthRequest {
  headers: Headers;
  /** The bearer token, or null. */
  token: string | null;
  /** From `/mcp/<profile>`, or null. */
  profile: string | null;
}

export interface Authenticator {
  readonly name: string;
  /** True when this adapter handles a token with these (not yet verified) claims. */
  accepts(claims: JWTPayload | null, request: AuthRequest): boolean;
  authenticate(request: AuthRequest): Promise<Caller>;
}

export interface EntraSettings {
  tenantId: string;
  /** The application ID URI or client ID of switchboard's API app. */
  audience: string;
}

export function entraKeys(tenantId: string): JWTVerifyGetKey {
  return createRemoteJWKSet(new URL(`https://login.microsoftonline.com/${tenantId}/discovery/v2.0/keys`));
}

async function verifyEntra(token: string, settings: EntraSettings, keys: JWTVerifyGetKey): Promise<JWTPayload> {
  const bare = settings.audience.replace(/^api:\/\//, "");
  let payload: JWTPayload;
  try {
    ({ payload } = await jwtVerify(token, keys, {
      issuer: [`https://login.microsoftonline.com/${settings.tenantId}/v2.0`, `https://sts.windows.net/${settings.tenantId}/`],
      audience: [...new Set([settings.audience, bare, `api://${bare}`])],
    }));
  } catch {
    throw new AuthError(401, "the token is not valid");
  }
  if (payload.tid !== settings.tenantId) throw new AuthError(401, "the token is from a different tenant");
  return payload;
}

/**
 * An app-only token (no person in it). Entra sends `idtyp` only as an optional claim of the resource app: with no
 * `idtyp`, an app token has no `scp` and its `oid` is its `sub` (a managed identity's token, for example). A token with
 * `idtyp` is judged by it alone.
 */
export function isAppToken(claims: JWTPayload | null): boolean {
  if (!claims) return false;
  if (claims.idtyp !== undefined) return claims.idtyp === "app";
  if (claims.scp !== undefined) return false;
  return typeof claims.oid === "string" && claims.oid === claims.sub;
}

export function appOf(claims: JWTPayload | null): string | null {
  if (!claims) return null;
  if (typeof claims.azp === "string") return claims.azp;
  if (typeof claims.appid === "string") return claims.appid;
  return null;
}

export interface SandRelaySettings extends EntraSettings {
  /** The client ID of Sand's managed identity. */
  callerAppId: string;
  /** The agent identities (for the client ID of an `agent:` owner). */
  identities?: AgentIdentity[];
}

/** The sand adapter: Sand's relay token and the `x-sand-*` headers. */
export class SandRelayAuth implements Authenticator {
  readonly name = "sand";
  private readonly keys: JWTVerifyGetKey;

  constructor(
    private readonly settings: SandRelaySettings,
    keys?: JWTVerifyGetKey,
  ) {
    this.keys = keys ?? entraKeys(settings.tenantId);
  }

  accepts(claims: JWTPayload | null): boolean {
    return isAppToken(claims) && appOf(claims)?.toLowerCase() === this.settings.callerAppId.toLowerCase();
  }

  async authenticate(request: AuthRequest): Promise<Caller> {
    if (!request.token) throw new AuthError(401, "a bearer token is required");
    const payload = await verifyEntra(request.token, this.settings, this.keys);
    if (appOf(payload)?.toLowerCase() !== this.settings.callerAppId.toLowerCase()) throw new AuthError(401, "the token is not from Sand");
    if (!isAppToken(payload)) throw new AuthError(401, "the token is not an app token");
    const roles = Array.isArray(payload.roles) ? payload.roles : [];
    if (!roles.includes(RELAY_ROLE)) throw new AuthError(403, `the token does not have the role ${RELAY_ROLE}`);
    return sandCaller(request, this.settings.identities);
  }
}

/** The direct adapter: a person's own delegated Entra token for switchboard. */
export class EntraUserAuth implements Authenticator {
  readonly name = "direct";
  private readonly keys: JWTVerifyGetKey;

  constructor(
    private readonly settings: EntraSettings,
    keys?: JWTVerifyGetKey,
  ) {
    this.keys = keys ?? entraKeys(settings.tenantId);
  }

  accepts(claims: JWTPayload | null): boolean {
    return claims !== null && !isAppToken(claims) && typeof claims.scp === "string";
  }

  async authenticate(request: AuthRequest): Promise<Caller> {
    if (!request.token) throw new AuthError(401, "a bearer token is required");
    const payload = await verifyEntra(request.token, this.settings, this.keys);
    const scopes = typeof payload.scp === "string" ? payload.scp.split(" ") : [];
    if (!scopes.includes(USER_SCOPE)) throw new AuthError(403, `the token does not have the scope ${USER_SCOPE}`);
    if (typeof payload.oid !== "string") throw new AuthError(401, "the token has no oid");
    const roles = Array.isArray(payload.roles) ? payload.roles.filter((role): role is string => typeof role === "string") : [];
    return { ...directCaller(payload.oid, request), assertion: request.token, roles };
  }
}

export const AGENT_ROLE = "Switchboard.Agent";

/**
 * The agent adapter: an agent identity's own app token for switchboard, on the direct interface (an agent runtime
 * that is not sand). The token's client ID must be a known agent identity, and it needs the app role
 * `Switchboard.Agent`. The owner is `agent:<name>`.
 */
export class EntraAgentAuth implements Authenticator {
  readonly name = "agent";
  private readonly keys: JWTVerifyGetKey;

  constructor(
    private readonly settings: EntraSettings & { identities: AgentIdentity[]; sandAppId?: string | null },
    keys?: JWTVerifyGetKey,
  ) {
    this.keys = keys ?? entraKeys(settings.tenantId);
  }

  private identityOf(claims: JWTPayload | null): AgentIdentity | undefined {
    const app = appOf(claims)?.toLowerCase();
    return app ? this.settings.identities.find((identity) => identity.clientId === app) : undefined;
  }

  accepts(claims: JWTPayload | null): boolean {
    return isAppToken(claims) && this.identityOf(claims) !== undefined;
  }

  async authenticate(request: AuthRequest): Promise<Caller> {
    if (!request.token) throw new AuthError(401, "a bearer token is required");
    const payload = await verifyEntra(request.token, this.settings, this.keys);
    const identity = this.identityOf(payload);
    if (!identity || !isAppToken(payload)) throw new AuthError(401, "the token is not of a known agent identity");
    const roles = Array.isArray(payload.roles) ? payload.roles : [];
    if (!roles.includes(AGENT_ROLE)) throw new AuthError(403, `the token does not have the role ${AGENT_ROLE}`);
    const owner = `agent:${identity.name}`;
    return {
      owner,
      userId: null,
      interface: "direct",
      attributes: { interface: "direct", owner },
      profile: request.profile,
      requestId: request.headers.get("x-request-id"),
      upstreamTokens: upstreamTokensOf(request.headers),
      agentClientId: identity.clientId,
    };
  }
}

/**
 * Development only: no token. `x-sand-user` or `x-sand-principal` makes a sand caller (with the other headers);
 * `x-switchboard-user` makes a direct caller, with the app roles of `x-switchboard-roles` (comma separated).
 */
export class DevAuth implements Authenticator {
  readonly name = "dev";

  accepts(): boolean {
    return true;
  }

  async authenticate(request: AuthRequest): Promise<Caller> {
    if (request.headers.get("x-sand-user") || request.headers.get("x-sand-principal")) return sandCaller(request);
    const userId = request.headers.get("x-switchboard-user");
    if (!userId) throw new AuthError(401, "x-sand-user, x-sand-principal or x-switchboard-user is required");
    const roles = (request.headers.get("x-switchboard-roles") ?? "").split(",").map((role) => role.trim()).filter(Boolean);
    return { ...directCaller(userId, request), roles };
  }
}

/** Picks the adapter from the token's claims. The claims are only read here; the adapter verifies them. */
export class Authenticators {
  constructor(private readonly adapters: Authenticator[]) {}

  async authenticate(request: Request, profile: string | null): Promise<Caller> {
    const match = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "");
    const token = match?.[1] ?? null;
    let claims: JWTPayload | null = null;
    if (token) {
      try {
        claims = decodeJwt(token);
      } catch {
        throw new AuthError(401, "the token is not valid");
      }
    }
    const auth: AuthRequest = { headers: request.headers, token, profile };
    const adapter = this.adapters.find((candidate) => candidate.accepts(claims, auth));
    if (!adapter) {
      if (!token) throw new AuthError(401, "a bearer token is required");
      // The app ID and the token type are not secret; they tell an operator which adapter did not match.
      const app = appOf(claims) ?? "none";
      const kind = isAppToken(claims) ? "app" : typeof claims?.scp === "string" ? "delegated" : "unknown";
      throw new AuthError(401, `this kind of token is not accepted (app ${app}, token type ${kind})`);
    }
    return adapter.authenticate(auth);
  }
}

/** A principal: `<kind>:<id>`, at most 256 characters, no spaces or control characters. */
const PRINCIPAL = /^[a-z][a-z0-9-]{0,31}:[^\s\u0000-\u001f]{1,223}$/;

/** The owner of a person: `user:<object ID>`. */
export function userOwner(userId: string): string {
  return `user:${userId.toLowerCase()}`;
}

function directCaller(userId: string, request: AuthRequest): Caller {
  const owner = userOwner(userId);
  return {
    owner,
    userId: userId.toLowerCase(),
    interface: "direct",
    attributes: { interface: "direct", owner },
    profile: request.profile,
    requestId: request.headers.get("x-request-id"),
  };
}

/**
 * Sand's headers. The owner is `x-sand-principal` (the sandbox owner, passed through as it is); a Sand without it
 * sends only `x-sand-user`, whose owner is `user:<x-sand-user>`. `x-sand-user` is the person who started the sandbox,
 * and is absent for an agent sandbox that no person started.
 *
 * `x-sand-profile` is the profile that Sand fixed for the session. With no profile in the path it is the caller's
 * profile; with the same profile in the path nothing changes; with another profile in the path the request is refused
 * (403, `profile_mismatch`), so that a sandbox cannot leave the profile of its session by its choice of path. Only
 * this function reads the header: the direct and agent adapters ignore it.
 */
export function sandCaller(request: AuthRequest, identities: AgentIdentity[] = []): Caller {
  const headers = request.headers;
  const userId = headers.get("x-sand-user")?.toLowerCase() || null;
  const principal = headers.get("x-sand-principal")?.toLowerCase() || null;
  if (principal !== null && !PRINCIPAL.test(principal)) throw new AuthError(401, "x-sand-principal must be <kind>:<id>");
  const owner = principal ?? (userId ? userOwner(userId) : null);
  if (!owner) throw new AuthError(401, "x-sand-principal or x-sand-user is required");
  const attributes: Record<string, string> = { interface: "sand", owner };
  const sandbox = headers.get("x-sand-sandbox");
  const session = headers.get("x-sand-session");
  if (sandbox) attributes["sand.sandbox"] = sandbox;
  if (session) attributes["sand.session"] = session;
  const raw = headers.get("x-sand-labels");
  if (raw) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new AuthError(401, "x-sand-labels is not JSON");
    }
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof value === "string") attributes[`label.${key}`] = value;
      }
    }
  }
  const fixed = headers.get("x-sand-profile") || null;
  if (fixed !== null && !PROFILE_NAME.test(fixed)) throw new AuthError(401, "x-sand-profile must be a profile name (a-z, 0-9, -)");
  const agent = identities.find((identity) => `agent:${identity.name}` === owner);
  const caller: Caller = {
    owner,
    userId,
    upstreamTokens: upstreamTokensOf(headers),
    agentClientId: agent?.clientId ?? null,
    interface: "sand",
    attributes,
    profile: request.profile ?? fixed,
    requestId: headers.get("x-sand-request-id"),
  };
  if (fixed !== null && request.profile !== null && request.profile !== fixed) {
    throw new AuthError(403, `the session's profile is ${fixed}, and the path asks for the profile ${request.profile}`, {
      reason: "profile_mismatch",
      caller,
      detail: { reason: "profile_mismatch", sandProfile: fixed },
    });
  }
  return caller;
}
