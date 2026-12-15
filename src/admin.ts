/**
 * The admin API (`/api/admin/*`), for the admin area of the web app and scripts. A person with the app role
 * `Switchboard.Admin` on the direct interface; everyone else gets 403.
 *
 * - `GET /api/admin`: the agent identities switchboard knows, the presets, the current version.
 * - `GET /api/admin/config`, `PUT` with `{ "config", "basedOn" }`: the whole configuration. A change is a new version
 *   (who and when), checked first, refused with 409 when another change came after `basedOn`, and served at once.
 * - `GET /api/admin/config/versions[?before&limit]`, `GET .../versions/<id>`: the change log.
 * - `PUT /api/admin/upstreams/<name>` with `{ "upstream", "rules"?, "basedOn"? }`: add or replace one upstream (and
 *   add the rules, as a preset suggests them). `DELETE`: remove it, with the rules and profiles that name only it.
 * - `POST /api/admin/upstreams/<name>/test` with `{ "owner"? }`: the tools of the upstream for that owner (default:
 *   the admin), with the tier and where it comes from.
 * - `DELETE /api/admin/upstreams/<name>/connections`: the kill switch of an upstream. It deletes the stored connection
 *   (a token, an API key or OAuth tokens) of every owner for this upstream, and the connects that have started and not
 *   come back. The answer is `{ "upstream", "deleted" }` (the number of connections). Switchboard does not call the
 *   upstream to revoke the tokens. Also for a name that is no longer in the configuration (connections that stayed).
 * - `GET /api/admin/presets`, `POST /api/admin/presets/<name>` with `{ "values" }`: a preset filled in (not saved).
 * - `POST /api/admin/config/check` with `{ "config" }`: the check of a configuration that is not saved: `valid` and
 *   the `error`, the `warnings` (lint.ts, with the admin's tool lists), and the `preview` of what changes for each
 *   known caller (the agent identities, the admin, and the callers of the recent audit). `tools` has the admin's tools
 *   of each upstream (name, tier, argument names) for the suggestions of the editor.
 * - `GET /api/admin/schema`: the JSON Schema of `rules` and `profiles`, with the description of each field.
 * - `POST /api/admin/simulate` with `{ "owner", "interface"?, "attributes"?, "profile"? }`: what that caller gets.
 * - `POST /api/admin/simulate/call` with the same and `{ "tool", "arguments"?, "tier"? }`: what the policy decides for
 *   one call (no call to the upstream). `tier` is needed when the tools of the owner are not listed (another person).
 * - `GET /api/admin/audit?owner&userId&interface&upstream&tool&outcome&since&before&limit`: the audit search.
 * - `GET /api/admin/owners/<owner>/connections`, `PUT .../<upstream>` `{ "secret" }`, `DELETE .../<upstream>`,
 *   `POST .../<upstream>/connect` `{ "returnTo"? }`: the credentials of an agent identity or a service owner (a
 *   service account's token or OAuth connection). Never a person's (`user:`): people set their own.
 * - `GET /api/admin/secrets`: the managed secrets (name, updatedAt, usedBy). `PUT .../<name>` `{ "value" }`, `DELETE`
 *   (409 with the upstreams while one uses it). Audited with the name, never the value.
 *
 * The admin writes of credentials and configuration are audited (`admin.secret.*`, `admin.key.*`,
 * `admin.credential.*`, `admin.config.save`): the admin, the target and the time. Never a value. The kill switch is
 * `admin.credential.delete_all`, with the upstream and the number of connections it deleted. A failure of the audit
 * does not fail the request.
 * - `GET /api/admin/keys`: the managed signing keys (name, kid, updatedAt, usedBy) and the `keyUrlPrefix` of new keys. `PUT .../<name>` `{ "pem" }`
 *   imports an RSA private key into Key Vault (sign only) and returns its key URL and thumbprint; `DELETE` as secrets.
 *
 * Secrets and tokens are never returned.
 */
import { z } from "zod";
import { ADMIN_ROLE, type AgentIdentity, type Caller } from "./auth.ts";
import type { AuditRecord } from "./audit.ts";
import { SECRET_NAME_PATTERN, TIERS, credentialFor, parseConfig, rulesJsonSchema, type Config, type RuleConfig, type UpstreamConfig } from "./config.ts";
import { configWarnings, previewChanges, type PreviewCaller } from "./lint.ts";
import { startedConnect } from "./api.ts";
import { ownCredential } from "./credentials.ts";
import type { Gateway } from "./gateway.ts";
import type { OAuthFlows } from "./oauth.ts";
import { fieldBindings, PresetError, PRESETS, renderPreset } from "./presets.ts";
import { ConfigConflict, type ConfigStore, type SqliteAuditSink, type SqliteCredentialStore } from "./store.ts";
import { KeyFormatError, namesKey, type ImportedKey, type KeyStore } from "./keys.ts";
import type { SecretStore } from "./secrets.ts";

export interface AdminOptions {
  gateway: Gateway;
  configs: ConfigStore;
  credentials: SqliteCredentialStore;
  audit?: SqliteAuditSink;
  /** Admin-managed secrets (Key Vault, or sealed SQLite with no vault). */
  secrets?: SecretStore;
  /** Admin-managed signing keys (Key Vault only). */
  keys?: KeyStore;
  oauth?: OAuthFlows;
  identities?: AgentIdentity[];
  baseOf: (request: Request) => string;
  log?: (line: string) => void;
}

/** An owner an admin may set credentials for: any principal but a person's (and switchboard's own `client:`). */
const OWNER = /^(?!user:|client:)[a-z][a-z0-9-]{0,31}:[^\s\u0000-\u001f]{1,223}$/;

/** The form of an upstream name (config.ts), also for one that is no longer in the configuration. */
const UPSTREAM_NAME = /^[a-z][a-z0-9-]{0,23}$/;

const json = (body: unknown, status = 200) => Response.json(body, { status });
const notFound = () => json({ error: "not found" }, 404);
const method = (allow: string) => new Response(null, { status: 405, headers: { allow } });

async function readBody<T>(request: Request, schema: z.ZodType<T>, empty: unknown = undefined): Promise<T | Response> {
  let value: unknown;
  try {
    const text = await request.text();
    value = text ? JSON.parse(text) : empty;
  } catch {
    return json({ error: "the body is not JSON" }, 400);
  }
  const parsed = schema.safeParse(value);
  if (!parsed.success) return json({ error: issueText(parsed.error) }, 400);
  return parsed.data;
}

function issueText(error: unknown): string {
  const issue = (error as { issues?: { message: string; path: PropertyKey[] }[] }).issues?.[0];
  return issue ? `${issue.path.map(String).join(".") || "body"}: ${issue.message}` : "the body is not valid";
}

const ConfigBody = z.object({ config: z.unknown(), basedOn: z.number().int().nonnegative().optional() }).strict();
const UpstreamBody = z
  .object({ upstream: z.record(z.string(), z.unknown()), rules: z.array(z.unknown()).default([]), basedOn: z.number().int().nonnegative().optional() })
  .strict();
const TestBody = z.object({ owner: z.string().max(256).optional() }).strict();
const PresetBody = z.object({ values: z.record(z.string(), z.string().max(2048)).default({}) }).strict();
const SimulateBody = z
  .object({
    owner: z.string().min(3).max(256),
    interface: z.string().min(1).max(32).default("direct"),
    attributes: z.record(z.string(), z.string().max(256)).default({}),
    profile: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).nullable().optional(),
  })
  .strict();
const SimulateCallBody = z
  .object({
    owner: z.string().min(3).max(256),
    interface: z.string().min(1).max(32).default("direct"),
    attributes: z.record(z.string(), z.string().max(256)).default({}),
    profile: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).nullable().optional(),
    tool: z.string().min(3).max(256),
    arguments: z.record(z.string(), z.unknown()).default({}),
    tier: z.enum(TIERS).optional(),
  })
  .strict();
const CheckBody = z.object({ config: z.unknown() }).strict();
const PutBody = z.object({ secret: z.string().min(1).max(8192) }).strict();
const SecretBody = z.object({ value: z.string().min(1).max(8192) }).strict();
const KeyBody = z.object({ pem: z.string().min(1).max(16384) }).strict();

/** The upstreams whose credentials name a managed secret. */
export function secretUsers(upstreams: UpstreamConfig[], name: string): string[] {
  return upstreams
    .filter((upstream) =>
      upstream.credentials.some((entry) => (entry.kind === "static" && entry.secretName === name) || (entry.kind === "oauth" && entry.clientSecretName === name)),
    )
    .map((upstream) => upstream.name);
}

/** The upstreams whose github-app credentials sign with a key (its URL with no version). */
export function keyUsers(upstreams: UpstreamConfig[], keyUrl: string): string[] {
  return upstreams.filter((upstream) => upstream.credentials.some((entry) => entry.kind === "github-app" && namesKey(entry.keyUrl, keyUrl))).map((upstream) => upstream.name);
}
const ConnectBody = z.object({ returnTo: z.string().max(512).optional() }).strict();

function safeReturn(value: string | undefined | null): string | null {
  if (!value || !value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return null;
  return value;
}

export function adminHandler(options: AdminOptions): (request: Request, path: string[], caller: Caller) => Promise<Response> {
  const log = options.log ?? ((line: string) => console.error(line));

  /** Save a new configuration and serve it. `change` says which admin path made it, for the audit. */
  const save = async (config: unknown, caller: Caller, basedOn: number | undefined, change: Record<string, string> = { change: "config" }): Promise<Response> => {
    try {
      const version = await options.configs.saveVersion(config, caller.owner, new Date(), basedOn);
      options.gateway.reload(version.config);
      adminAudit(caller, "admin.config.save", "config", String(version.id), {
        version: String(version.id),
        ...(basedOn === undefined ? {} : { basedOn: String(basedOn) }),
        ...change,
      });
      log(`admin: ${caller.owner} saved configuration version ${version.id}`);
      return json({ version: { id: version.id, createdAt: version.createdAt, actor: version.actor }, config: version.config });
    } catch (error) {
      if (error instanceof ConfigConflict) return json({ error: error.message, latest: error.latest }, 409);
      return json({ error: `the configuration is not valid: ${issueText(error)}` }, 400);
    }
  };

  const current = async () => {
    const latest = await options.configs.latest();
    return { config: options.gateway.config, version: latest ? { id: latest.id, createdAt: latest.createdAt, actor: latest.actor } : null };
  };

  /**
   * An admin change of a secret, a key, a credential or the configuration: the name, who and when. Never the value.
   * The change is done: a failure of the audit is logged and does not fail the request.
   */
  const adminAudit = (caller: Caller, event: AuditRecord["event"], kind: "secrets" | "keys" | "credentials" | "config", name: string, attributes: Record<string, string> = {}) => {
    try {
      options.audit?.write({
        at: new Date().toISOString(),
        event,
        owner: caller.owner,
        userId: caller.userId,
        interface: caller.interface,
        attributes,
        profile: null,
        requestId: caller.requestId,
        upstream: kind,
        tool: name,
        tier: null,
        outcome: "ok",
        ms: 0,
      });
    } catch (error) {
      log(`audit: the record of ${event} was not written: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  };

  return async (request, path, caller) => {
    if (caller.interface !== "direct" || caller.userId === null || !caller.roles?.includes(ADMIN_ROLE)) {
      return json({ error: `this path needs the app role ${ADMIN_ROLE}` }, 403);
    }
    const [section, name, action, extra] = path;

    if (section === undefined) {
      if (request.method !== "GET") return method("GET");
      return json({
        identities: (options.identities ?? []).map((identity) => ({ name: identity.name, owner: `agent:${identity.name}`, clientId: identity.clientId })),
        presets: PRESETS.map((preset) => {
          const binds = fieldBindings(preset);
          return {
            name: preset.name,
            title: preset.title,
            preview: preset.preview ?? false,
            description: preset.description,
            docs: preset.docs ?? null,
            fields: preset.fields.map((field) => ({ ...field, binds: binds[field.key] ?? [] })),
            setup: preset.setup,
          };
        }),
        version: (await current()).version,
      });
    }

    if (section === "secrets") {
      if (action !== undefined || extra !== undefined) return notFound();
      const upstreams = options.gateway.config.upstreams;
      if (name === undefined) {
        if (request.method !== "GET") return method("GET");
        const secrets = options.secrets ? await options.secrets.list() : [];
        return json({ configured: Boolean(options.secrets), secrets: secrets.map((secret) => ({ ...secret, usedBy: secretUsers(upstreams, secret.name) })) });
      }
      if (!SECRET_NAME_PATTERN.test(name)) return json({ error: "the secret name must match ^[a-z0-9][a-z0-9-]{0,62}$" }, 400);
      if (!options.secrets) return json({ error: "secrets are not configured" }, 503);
      if (request.method === "PUT") {
        const body = await readBody(request, SecretBody);
        if (body instanceof Response) return body;
        await options.secrets.put(name, body.value, caller.owner);
        adminAudit(caller, "admin.secret.put", "secrets", name);
        // An upstream that uses the secret opens a new session with it.
        options.gateway.reload(options.gateway.config);
        log(`admin: ${caller.owner} set the managed secret ${name}`);
        return new Response(null, { status: 204 });
      }
      if (request.method === "DELETE") {
        const users = secretUsers(upstreams, name);
        if (users.length > 0) return json({ error: `the secret ${name} is used by ${users.join(", ")}`, upstreams: users }, 409);
        await options.secrets.delete(name, caller.owner);
        adminAudit(caller, "admin.secret.delete", "secrets", name);
        log(`admin: ${caller.owner} deleted the managed secret ${name}`);
        return new Response(null, { status: 204 });
      }
      return method("PUT, DELETE");
    }

    if (section === "keys") {
      if (action !== undefined || extra !== undefined) return notFound();
      const upstreams = options.gateway.config.upstreams;
      if (name === undefined) {
        if (request.method !== "GET") return method("GET");
        const keys = options.keys ? await options.keys.list() : [];
        return json({ configured: Boolean(options.keys), keyUrlPrefix: options.keys ? options.keys.keyUrl("") : null, keys: keys.map((key) => ({ ...key, usedBy: keyUsers(upstreams, key.kid) })) });
      }
      if (!SECRET_NAME_PATTERN.test(name)) return json({ error: "the key name must match ^[a-z0-9][a-z0-9-]{0,62}$" }, 400);
      if (!options.keys) return json({ error: "keys need switchboard's Key Vault (SWITCHBOARD_SECRETS_VAULT)" }, 503);
      if (request.method === "PUT") {
        const body = await readBody(request, KeyBody);
        if (body instanceof Response) return body;
        let imported: ImportedKey;
        try {
          imported = await options.keys.import(name, body.pem, caller.owner);
        } catch (error) {
          if (error instanceof KeyFormatError) return json({ error: error.message }, 400);
          throw error;
        }
        adminAudit(caller, "admin.key.put", "keys", name, { thumbprint: imported.thumbprint });
        options.gateway.reload(options.gateway.config);
        log(`admin: ${caller.owner} imported the key ${name} (thumbprint ${imported.thumbprint})`);
        return json(imported);
      }
      if (request.method === "DELETE") {
        const users = keyUsers(upstreams, options.keys.keyUrl(name));
        if (users.length > 0) return json({ error: `the key ${name} is used by ${users.join(", ")}`, upstreams: users }, 409);
        await options.keys.delete(name);
        adminAudit(caller, "admin.key.delete", "keys", name);
        log(`admin: ${caller.owner} deleted the key ${name}`);
        return new Response(null, { status: 204 });
      }
      return method("PUT, DELETE");
    }

    if (section === "schema") {
      if (name !== undefined) return notFound();
      if (request.method !== "GET") return method("GET");
      return json(rulesJsonSchema());
    }

    if (section === "config" && name === "check") {
      if (action !== undefined) return notFound();
      if (request.method !== "POST") return method("POST");
      const body = await readBody(request, CheckBody);
      if (body instanceof Response) return body;
      let config: Config;
      try {
        config = parseConfig(body.config);
      } catch (error) {
        return json({ valid: false, error: `the configuration is not valid: ${issueText(error)}`, warnings: [], preview: [], toolErrors: [] });
      }
      const self: Caller = { ...caller, attributes: { ...caller.attributes, via: "admin" } };
      const known = await options.gateway.knownTools(self);
      // An upstream whose configuration changes may have other tools: its tools are not used for the checks.
      for (const upstream of config.upstreams) {
        const now = options.gateway.config.upstreams.find((item) => item.name === upstream.name);
        if (!now || JSON.stringify(now) !== JSON.stringify(upstream)) known.tools.delete(upstream.name);
      }
      return json({
        valid: true,
        warnings: configWarnings(config, known.tools),
        preview: previewChanges(options.gateway.config, config, await knownCallers(options, caller), known.tools),
        toolsChecked: [...known.tools.keys()],
        // The tools for the editor's suggestions: names, tiers and the argument names of each.
        tools: Object.fromEntries(
          [...known.tools].map(([upstream, tools]) => [
            upstream,
            tools.map((tool) => ({
              name: tool.name,
              tier: tool.tier,
              arguments: Object.keys(tool.inputSchema?.properties ?? {}),
              required: tool.inputSchema?.required ?? [],
            })),
          ]),
        ),
        toolErrors: known.errors,
      });
    }

    if (section === "config") {
      if (name === undefined) {
        if (request.method === "GET") return json(await current());
        if (request.method !== "PUT") return method("GET, PUT");
        const body = await readBody(request, ConfigBody);
        if (body instanceof Response) return body;
        return save(body.config, caller, body.basedOn);
      }
      if (name !== "versions" || extra !== undefined) return notFound();
      if (request.method !== "GET") return method("GET");
      if (action === undefined) {
        const params = new URL(request.url).searchParams;
        const before = params.get("before") ? Number(params.get("before")) : undefined;
        const limit = params.get("limit") ? Number(params.get("limit")) : 50;
        if ((before !== undefined && !Number.isInteger(before)) || !Number.isInteger(limit)) return json({ error: "before and limit are numbers" }, 400);
        return json({ versions: await options.configs.versions(limit, before) });
      }
      const id = Number(action);
      const version = Number.isInteger(id) ? await options.configs.version(id) : null;
      return version ? json(version) : notFound();
    }

    if (section === "upstreams") {
      if (!name) return notFound();
      const config = options.gateway.config;
      if (action === "connections") {
        if (extra !== undefined || path.length !== 3) return notFound();
        if (request.method !== "DELETE") return method("DELETE");
        if (!UPSTREAM_NAME.test(name)) return json({ error: "not an upstream name" }, 400);
        const owners = await options.credentials.deleteUpstream(name);
        const pending = (await options.oauth?.dropPending(name)) ?? 0;
        await Promise.all(owners.map((owner) => options.gateway.forget(owner, name)));
        adminAudit(caller, "admin.credential.delete_all", "credentials", name, { upstream: name, count: String(owners.length) });
        log(`admin: ${caller.owner} deleted ${owners.length} connection(s) and ${pending} started connect(s) of ${name}`);
        return json({ upstream: name, deleted: owners.length });
      }
      if (action === "test") {
        if (request.method !== "POST") return method("POST");
        const body = await readBody(request, TestBody, {});
        if (body instanceof Response) return body;
        const upstream = config.upstreams.find((item) => item.name === name);
        if (!upstream) return notFound();
        const owner = (body.owner ?? caller.owner).toLowerCase();
        // A person's credential serves only that person: the admin tests with their own or a non-person owner's.
        if (owner !== caller.owner && !OWNER.test(owner)) return json({ error: "test as yourself, an agent identity or a service owner" }, 400);
        const test: Caller = owner === caller.owner ? { ...caller, attributes: { ...caller.attributes, via: "admin" } } : simulated(owner, "direct", {}, null);
        // Every tool of the upstream, whatever the rules say: a test of the connection and of the tiers.
        const all = { tier: "destructive" as const, rules: [], cappedBy: null, parts: [{ rule: -1, tier: "destructive" as const, denyTools: [] }], cap: null };
        const views = await options.gateway.explain(test, { grants: new Map([[name, all]]) });
        const view = views[0]!;
        return json({
          upstream: name,
          owner,
          credential: credentialFor(upstream, owner)?.kind ?? null,
          status: view.status,
          error: view.error,
          tools: view.tools.map((tool) => ({ name: tool.name, description: tool.description ?? null, inputSchema: tool.inputSchema, tier: tool.tier, tierSource: tool.name.slice(name.length + 2) in upstream.tiers ? "config" : "annotations" })),
        });
      }
      if (action !== undefined) return notFound();
      if (request.method === "PUT") {
        const body = await readBody(request, UpstreamBody);
        if (body instanceof Response) return body;
        if (body.upstream.name !== name) return json({ error: "the name in the path and in the upstream differ" }, 400);
        const upstreams = config.upstreams.filter((item) => item.name !== name);
        const index = config.upstreams.findIndex((item) => item.name === name);
        upstreams.splice(index < 0 ? upstreams.length : index, 0, body.upstream as never);
        return save({ ...config, upstreams, rules: [...config.rules, ...body.rules] }, caller, body.basedOn, { change: "upstream.put", target: name });
      }
      if (request.method === "DELETE") {
        if (!config.upstreams.some((item) => item.name === name)) return notFound();
        const rules = config.rules
          .map((rule) => ({ ...rule, upstreams: rule.upstreams.filter((item) => item !== name) }))
          .filter((rule): rule is RuleConfig => rule.upstreams.length > 0);
        const profiles = Object.fromEntries(
          Object.entries(config.profiles).map(([key, profile]) => [key, profile.upstreams ? { ...profile, upstreams: profile.upstreams.filter((item) => item !== name) } : profile]),
        );
        const basedOn = new URL(request.url).searchParams.get("basedOn");
        return save(
          { ...config, upstreams: config.upstreams.filter((item) => item.name !== name), rules, profiles },
          caller,
          basedOn ? Number(basedOn) : undefined,
          { change: "upstream.delete", target: name },
        );
      }
      return method("PUT, DELETE");
    }

    if (section === "presets") {
      if (name === undefined) {
        if (request.method !== "GET") return method("GET");
        return json({ presets: PRESETS });
      }
      if (action !== undefined) return notFound();
      if (request.method !== "POST") return method("POST");
      const body = await readBody(request, PresetBody, {});
      if (body instanceof Response) return body;
      try {
        return json(renderPreset(name, body.values));
      } catch (error) {
        if (error instanceof PresetError) return json({ error: error.message }, 400);
        throw error;
      }
    }

    if (section === "simulate" && name === "call") {
      if (action !== undefined) return notFound();
      if (request.method !== "POST") return method("POST");
      const body = await readBody(request, SimulateCallBody);
      if (body instanceof Response) return body;
      const owner = body.owner.toLowerCase();
      const listTools = owner === caller.owner || OWNER.test(owner);
      const decision = await options.gateway.checkCall(simulated(owner, body.interface, body.attributes, body.profile ?? null), body.tool, body.arguments, {
        tier: body.tier,
        listTools,
      });
      return json({ ...decision, rules: (decision.rules ?? []).map((index) => ({ index, ...options.gateway.config.rules[index] })) });
    }

    if (section === "simulate") {
      if (name !== undefined) return notFound();
      if (request.method !== "POST") return method("POST");
      const body = await readBody(request, SimulateBody);
      if (body instanceof Response) return body;
      const owner = body.owner.toLowerCase();
      // Another person's tools are not listed with their credential: the grants only.
      const listTools = owner === caller.owner || OWNER.test(owner);
      const views = await options.gateway.explain(simulated(owner, body.interface, body.attributes, body.profile ?? null), { listTools });
      return json({
        upstreams: views.map((view) => ({
          ...view,
          grant: { ...view.grant, rules: view.grant.rules.map((index) => ({ index, ...options.gateway.config.rules[index] })) },
        })),
      });
    }

    if (section === "audit") {
      if (name !== undefined) return notFound();
      if (request.method !== "GET") return method("GET");
      if (!options.audit) return json({ calls: [] });
      const params = new URL(request.url).searchParams;
      const before = params.get("before") ? Number(params.get("before")) : undefined;
      const limit = params.get("limit") ? Number(params.get("limit")) : 50;
      if ((before !== undefined && !Number.isInteger(before)) || !Number.isInteger(limit)) return json({ error: "before and limit are numbers" }, 400);
      const field = (key: string) => params.get(key) || null;
      return json({
        calls: await options.audit.search(
          {
            owner: field("owner"),
            userId: field("userId"),
            interface: field("interface"),
            upstream: field("upstream"),
            tool: field("tool"),
            outcome: field("outcome"),
            since: field("since"),
          },
          limit,
          before,
        ),
      });
    }

    if (section === "owners") {
      const owner = name?.toLowerCase();
      if (!owner || action !== "connections") return notFound();
      if (!OWNER.test(owner)) return json({ error: "an admin sets the credentials of agent identities and services, not of a person" }, 400);
      const own = options.gateway.config.upstreams.flatMap((upstream) => {
        const entry = credentialFor(upstream, owner);
        return entry && ownCredential(entry) && entry.kind !== "entra" ? [{ upstream, entry }] : [];
      });
      if (extra === undefined) {
        if (path.length !== 3) return notFound();
        if (request.method !== "GET") return method("GET");
        const set = new Map((await options.credentials.list(owner)).map((row) => [row.upstream, row.updatedAt]));
        return json({
          owner,
          connections: own.map(({ upstream, entry }) => ({
            upstream: upstream.name,
            kind: entry.kind,
            connect: entry.kind === "per-user" ? "secret" : options.oauth?.connects(upstream, owner) ? "sign-in" : "none",
            connected: set.has(upstream.name),
            updatedAt: set.get(upstream.name) ?? null,
          })),
        });
      }
      const found = own.find((item) => item.upstream.name === extra);
      if (!found) return json({ error: `${extra} has no credential that ${owner} keeps` }, 404);
      if (path.length === 5 && path[4] === "connect") {
        if (request.method !== "POST") return method("POST");
        if (!options.oauth?.connects(found.upstream, owner)) return json({ error: `${extra} does not connect with a sign-in for ${owner}` }, 400);
        const body = await readBody(request, ConnectBody, {});
        if (body instanceof Response) return body;
        try {
          const base = options.baseOf(request);
          const started = await options.oauth.start(owner, found.upstream, `${base}/connect/callback`, safeReturn(body.returnTo));
          log(`admin: ${caller.owner} started a connect of ${owner} to ${extra}`);
          adminAudit(caller, "admin.credential.connect", "credentials", owner, { target: owner, upstream: extra });
          return startedConnect(started, base);
        } catch (error) {
          return json({ error: error instanceof Error ? error.message : "the connect could not start" }, 502);
        }
      }
      if (path.length !== 4) return notFound();
      if (request.method === "PUT") {
        if (found.entry.kind !== "per-user") return json({ error: `${extra} connects with a sign-in: POST .../connect` }, 400);
        const body = await readBody(request, PutBody);
        if (body instanceof Response) return json({ error: 'the body must be { "secret": "<1 to 8192 characters>" }' }, 400);
        await options.credentials.put(owner, extra, body.secret);
        await options.gateway.forget(owner, extra);
        adminAudit(caller, "admin.credential.put", "credentials", owner, { target: owner, upstream: extra });
        log(`admin: ${caller.owner} set the credential of ${owner} for ${extra}`);
        return new Response(null, { status: 204 });
      }
      if (request.method === "DELETE") {
        await options.credentials.delete(owner, extra);
        await options.gateway.forget(owner, extra);
        adminAudit(caller, "admin.credential.delete", "credentials", owner, { target: owner, upstream: extra });
        log(`admin: ${caller.owner} removed the credential of ${owner} for ${extra}`);
        return new Response(null, { status: 204 });
      }
      return method("PUT, DELETE");
    }

    return notFound();
  };
}

/** The callers of the change preview: the agent identities (sand and direct), the admin, and the recent callers in the audit. */
async function knownCallers(options: AdminOptions, admin: Caller): Promise<PreviewCaller[]> {
    const callers = new Map<string, PreviewCaller>();
    const add = (caller: PreviewCaller) => {
      const { interface: _i, owner: _o, via: _v, ...attributes } = caller.attributes;
      const clean = { ...caller, attributes };
      callers.set(JSON.stringify([clean.owner, clean.interface, clean.attributes, clean.profile]), clean);
    };
    add({ owner: admin.owner, interface: "direct", attributes: {}, profile: null });
    for (const identity of options.identities ?? []) {
      for (const iface of ["sand", "direct"]) add({ owner: `agent:${identity.name}`, interface: iface, attributes: {}, profile: null });
    }
    for (const record of (await options.audit?.search({}, 200)) ?? []) {
      if (record.event !== "tool.call") continue;
      add({ owner: record.owner, interface: record.interface, attributes: record.attributes, profile: record.profile });
    }
    return [...callers.values()];
}

/** A caller as the simulator sees it: the attributes an adapter would set, and the ones the admin adds. */
function simulated(owner: string, iface: string, attributes: Record<string, string>, profile: string | null): Caller {
  return {
    owner,
    userId: owner.startsWith("user:") ? owner.slice(5) : null,
    interface: iface,
    attributes: { ...attributes, interface: iface, owner },
    profile,
    requestId: null,
  };
}
