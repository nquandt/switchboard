/**
 * The person API (`/api/me/*`), for the explorer web app and scripts. A person signs in with the direct interface
 * (their own Entra token); a call through Sand's relay gets 403, since an agent must not manage credentials. A call
 * here is the person's direct caller with the attribute `via: web`, so the explorer sees and calls what the person's
 * own harness does, through the same gateway path (policy, credentials, audit).
 *
 * - `GET /api/me`: who the caller is (owner, person), the profiles, and whether they are an admin.
 * - `/api/admin/*`: the admin API (admin.ts), for the app role `Switchboard.Admin`.
 * - `GET /api/me/tools[?profile=<name>]`: each upstream the policy opens, with the reason (the rules, a profile cap),
 *   the status (`ok`, `credential_missing`, `upstream_error`) and the tools with their tiers.
 * - `POST /api/me/tools/call` with `{ "name", "arguments", "profile"? }`: call a tool. The answer is the MCP tool
 *   result; a gateway error is a result with `isError` and `structuredContent.code`.
 * - `GET /api/me/history[?before=<id>&limit=<n>]`: the person's own calls on every interface, newest first.
 * - `GET /api/me/connections`: the upstreams with a credential of the person (`per-user` or `oauth`), and whether it
 *   is set.
 * - `PUT /api/me/connections/<upstream>` with `{ "secret": "..." }`: set a `per-user` credential (an API key or a
 *   personal access token).
 * - `POST /api/me/connections/<upstream>/connect` with `{ "returnTo"? }`: start the OAuth connect of an `oauth`
 *   upstream; the answer `{ "url" }` is where the browser goes (oauth.ts). The answer also sets a cookie that binds the
 *   connect to this browser: the browser that calls this must be the one that opens the URL.
 * - `DELETE /api/me/connections/<upstream>`: remove the credential.
 *
 * Secrets and tokens are never returned.
 */
import { z } from "zod";
import { ADMIN_ROLE, AuthError, type Authenticators, type Caller } from "./auth.ts";
import { ownCredential } from "./credentials.ts";
import type { Gateway } from "./gateway.ts";
import { connectCookie, type OAuthFlows } from "./oauth.ts";
import type { SqliteAuditSink, SqliteCredentialStore } from "./store.ts";
import { credentialFor, type Config } from "./config.ts";

export interface ApiOptions {
  auth: Authenticators;
  gateway: Gateway;
  config: Config;
  credentials: SqliteCredentialStore;
  audit?: SqliteAuditSink;
  oauth?: OAuthFlows;
  /** The public address of switchboard (for the OAuth redirect URI): the configured one outside dev mode. */
  baseOf: (request: Request) => string;
  /** The admin API (admin.ts), under `/api/admin/*`. */
  admin?: (request: Request, path: string[], caller: Caller) => Promise<Response>;
}

const PutBody = z.object({ secret: z.string().min(1).max(8192) }).strict();
const ConnectBody = z.object({ returnTo: z.string().max(512).optional() }).strict();
const CallBody = z
  .object({
    name: z.string().min(1).max(256),
    arguments: z.record(z.string(), z.unknown()).default({}),
    profile: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).nullable().optional(),
  })
  .strict();

/** A path of switchboard to return to: `/...`, not `//host` (an open redirect). */
export function safeReturn(value: string | undefined | null): string | null {
  if (!value || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return null;
  return value;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });
const notFound = () => json({ error: "not found" }, 404);
const method = (allow: string) => new Response(null, { status: 405, headers: { allow } });

async function readBody<T>(request: Request, schema: z.ZodType<T>, empty: unknown = undefined): Promise<T | Response> {
  try {
    const text = await request.text();
    return schema.parse(text ? JSON.parse(text) : empty);
  } catch {
    return json({ error: "the body is not valid" }, 400);
  }
}

/**
 * The answer to a started OAuth connect: `{ url }`, and the cookie that binds the connect to this browser (oauth.ts).
 * The browser keeps the cookie of this same-origin answer and sends it back at `/connect/callback`.
 */
export function startedConnect(started: { url: string; state: string; browser: string }, base: string): Response {
  return Response.json(
    { url: started.url },
    { headers: { "set-cookie": connectCookie(started, base.startsWith("https://")), "cache-control": "no-store" } },
  );
}

export function apiHandler(options: ApiOptions): (request: Request, path: string[]) => Promise<Response> {
  const base = options.baseOf;
  return async (request, path) => {
    let caller: Caller;
    try {
      caller = await options.auth.authenticate(request, null);
    } catch (error) {
      if (error instanceof AuthError) return json({ error: error.message }, error.status);
      throw error;
    }
    if (caller.interface === "sand" || caller.userId === null) return json({ error: "this path is for a person, not an agent" }, 403);
    if (path[0] === "admin" && options.admin) return options.admin(request, path.slice(1), caller);
    caller = { ...caller, attributes: { ...caller.attributes, via: "web" } };
    if (path[0] !== "me") return notFound();
    const withProfile = (profile: string | null | undefined): Caller => ({ ...caller, profile: profile ?? null });
    const kindFor = (name: string) => {
      const upstream = options.gateway.config.upstreams.find((item) => item.name === name);
      return upstream ? (credentialFor(upstream, caller.owner)?.kind ?? null) : null;
    };

    if (path.length === 1) {
      if (request.method !== "GET") return method("GET");
      return json({
        owner: caller.owner,
        userId: caller.userId,
        interface: caller.interface,
        profiles: Object.keys(options.gateway.config.profiles),
        admin: Boolean(options.admin) && (caller.roles ?? []).includes(ADMIN_ROLE),
      });
    }

    if (path[1] === "tools") {
      if (path.length === 2) {
        if (request.method !== "GET") return method("GET");
        const profile = new URL(request.url).searchParams.get("profile");
        if (profile !== null && !(profile in options.gateway.config.profiles)) return json({ error: `no profile ${profile}` }, 404);
        const views = await options.gateway.explain(withProfile(profile));
        return json({
          upstreams: views.map((view) => ({
            ...view,
            grant: { ...view.grant, rules: view.grant.rules.map((index) => ({ index, ...options.gateway.config.rules[index] })) },
            credential: kindFor(view.upstream),
          })),
        });
      }
      if (path.length === 3 && path[2] === "call") {
        if (request.method !== "POST") return method("POST");
        const body = await readBody(request, CallBody);
        if (body instanceof Response) return body;
        if (body.profile && !(body.profile in options.gateway.config.profiles)) return json({ error: `no profile ${body.profile}` }, 404);
        return json(await options.gateway.callTool(withProfile(body.profile), body.name, body.arguments, { appUrl: options.baseOf(request) }));
      }
      return notFound();
    }

    if (path[1] === "history") {
      if (path.length !== 2) return notFound();
      if (request.method !== "GET") return method("GET");
      if (!options.audit || !caller.userId) return json({ calls: [] });
      const params = new URL(request.url).searchParams;
      const before = params.get("before") ? Number(params.get("before")) : undefined;
      const limit = params.get("limit") ? Number(params.get("limit")) : 50;
      if ((before !== undefined && !Number.isInteger(before)) || !Number.isInteger(limit)) return json({ error: "before and limit are numbers" }, 400);
      // A person sees the reason of a refusal, not the rules of the admin.
      const calls = (await options.audit.history(caller.userId, limit, before)).map(({ detail, ...call }) => ({
        ...call,
        detail: typeof detail?.reason === "string" ? { reason: detail.reason } : null,
      }));
      return json({ calls });
    }

    if (path[1] !== "connections") return notFound();
    const own = options.gateway.config.upstreams.flatMap((upstream) => {
      const entry = credentialFor(upstream, caller.owner);
      return entry && ownCredential(entry) ? [{ upstream, entry }] : [];
    });

    if (path.length === 2) {
      if (request.method !== "GET") return method("GET");
      const set = new Map((await options.credentials.list(caller.owner)).map((row) => [row.upstream, row.updatedAt]));
      return json({
        connections: own.map(({ upstream, entry }) => ({
          upstream: upstream.name,
          kind: entry.kind,
          /** How the person connects: a secret to set, a sign-in in the browser, or nothing (on-behalf-of). */
          connect: entry.kind === "per-user" ? "secret" : options.oauth?.connects(upstream, caller.owner) ? "sign-in" : "none",
          connected: set.has(upstream.name),
          updatedAt: set.get(upstream.name) ?? null,
        })),
      });
    }

    const upstream = own.find((item) => item.upstream.name === path[2])?.upstream;
    const entry = own.find((item) => item.upstream.name === path[2])?.entry;
    if (!upstream || !entry) return json({ error: "no upstream with a credential of its own has this name" }, 404);

    if (path.length === 4 && path[3] === "connect") {
      if (request.method !== "POST") return method("POST");
      if (!options.oauth?.connects(upstream, caller.owner)) return json({ error: `${upstream.name} does not connect with a sign-in for you` }, 400);
      const body = await readBody(request, ConnectBody, {});
      if (body instanceof Response) return body;
      return startedConnect(await options.oauth.start(caller.owner, upstream, `${base(request)}/connect/callback`, safeReturn(body.returnTo)), base(request));
    }
    if (path.length !== 3) return notFound();

    if (request.method === "PUT") {
      if (entry.kind !== "per-user") return json({ error: `${upstream.name} connects with a sign-in: POST .../connect` }, 400);
      const body = await readBody(request, PutBody);
      if (body instanceof Response) return json({ error: 'the body must be { "secret": "<1 to 8192 characters>" }' }, 400);
      await options.credentials.put(caller.owner, upstream.name, body.secret);
      await options.gateway.forget(caller.owner, upstream.name);
      return new Response(null, { status: 204 });
    }
    if (request.method === "DELETE") {
      await options.credentials.delete(caller.owner, upstream.name);
      await options.gateway.forget(caller.owner, upstream.name);
      return new Response(null, { status: 204 });
    }
    return method("PUT, DELETE");
  };
}
