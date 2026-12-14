// The person API of switchboard (src/api.ts in the service). Every call carries the person's Entra token; in the
// development mode of the service, the header x-switchboard-user instead.
import { EntraSignIn, type EntraConfig } from "./signin.ts";

export type Tier = "read" | "write" | "destructive";

export type AppConfig = { version: string; mcpUrl: string } & ({ mode: "dev" } | ({ mode: "entra" } & EntraConfig));

export interface Me {
  owner: string;
  userId: string | null;
  interface: string;
  profiles: string[];
  /** The app role Switchboard.Admin: the admin area. */
  admin: boolean;
}

export interface Tool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  annotations?: Record<string, unknown>;
  tier: Tier;
  /** The argument filters of the rules that open the tool for you (each rule's set). Not set: no limit. */
  limits?: { rule: number; filters: ArgumentFilter[] }[];
}

/** A limit on the values of one argument of some tools (src/config.ts ArgumentFilter). */
export interface ArgumentFilter {
  tools: string[];
  argument: string;
  allow?: string[];
  deny?: string[];
  ignoreCase?: boolean;
}

export interface Rule {
  index: number;
  match: Record<string, string>;
  upstreams: string[];
  maxTier: Tier;
  denyTools: string[];
  arguments?: ArgumentFilter[];
}

/** A warning of the checks of meaning (src/lint.ts). */
export interface RuleWarning {
  rule: number | null;
  profile?: string;
  code: string;
  message: string;
}

export interface PreviewCaller {
  owner: string;
  interface: string;
  attributes: Record<string, string>;
  profile: string | null;
}

export interface PreviewChange {
  upstream: string;
  tool: string | null;
  before: Tier | null;
  after: Tier | null;
  filters?: { before: string[]; after: string[] };
}

/** POST /api/admin/config/check. */
export interface CheckResult {
  valid: boolean;
  error?: string;
  warnings: RuleWarning[];
  preview: { caller: PreviewCaller; changes: PreviewChange[] }[];
  toolsChecked?: string[];
  tools?: Record<string, ToolInfo[]>;
  toolErrors: { upstream: string; error: string }[];
}

/** A tool of an upstream as the check sees it (for the suggestions of the editor). */
export interface ToolInfo {
  name: string;
  tier: Tier;
  arguments: string[];
  required: string[];
}

/** POST /api/admin/simulate/call. */
export interface CallDecision {
  decision: "allowed" | "denied" | "unknown_tool" | "error";
  tier: Tier | null;
  message: string;
  reason?: string;
  argument?: string | null;
  rules: Rule[];
}

export interface UpstreamView {
  upstream: string;
  /** The kind of the credential for you, or null when the upstream has none for you. */
  credential?: CredentialKind | null;
  grant: { tier: Tier; rules: Rule[]; cappedBy: string | null };
  /** not_checked: the admin simulator did not list another person's tools. */
  status: "ok" | "credential_missing" | "upstream_error" | "not_checked";
  error: string | null;
  tools: Tool[];
  /** Tools of the grant's tier that a rule's denyTools leaves out, with those rules (by index). */
  denied: { name: string; tier: Tier; rules: number[] }[];
}

export type CredentialKind = "none" | "static" | "per-user" | "oauth" | "entra" | "github-app" | "managed-identity";

export interface Connection {
  upstream: string;
  kind: "per-user" | "oauth" | "entra";
  /** How you connect: a secret, a sign-in in the browser, or nothing to do (switchboard uses your sign-in). */
  connect: "secret" | "sign-in" | "none";
  connected: boolean;
  updatedAt: string | null;
}

export interface HistoryItem {
  id: number;
  at: string;
  owner: string;
  interface: string;
  attributes: Record<string, string>;
  profile: string | null;
  upstream: string;
  tool: string;
  tier: Tier | null;
  outcome: string;
  ms: number;
  /** More about the outcome: the reason of a denied call (and for an admin, the rules that refused it). */
  detail?: { reason?: string; rules?: number[] } | null;
}

export interface ToolResult {
  content?: ({ type: "text"; text: string } | { type: string; [key: string]: unknown })[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

export interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  description?: string;
  enum?: unknown[];
  default?: unknown;
  items?: JsonSchema;
  title?: string;
}

export class ApiFailure extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const DEV_USER = "switchboard.web.dev-user";

export class Api {
  readonly signIn: EntraSignIn | null;

  constructor(readonly config: AppConfig) {
    this.signIn = config.mode === "entra" ? new EntraSignIn(config, `${location.origin}/app/`) : null;
  }

  get devUser(): string {
    return localStorage.getItem(DEV_USER) ?? "dev-user";
  }

  set devUser(value: string) {
    localStorage.setItem(DEV_USER, value);
  }

  private async headers(): Promise<Record<string, string>> {
    // The development mode: the dev user is an admin.
    if (!this.signIn) return { "x-switchboard-user": this.devUser, "x-switchboard-roles": "Switchboard.Admin" };
    const token = await this.signIn.token();
    if (!token) {
      if (!this.signIn.restart()) throw new ApiFailure(401, "Sign in again.");
      throw new ApiFailure(401, "Signing in…");
    }
    return { authorization: `Bearer ${token}` };
  }

  async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const answer = await fetch(path, {
      method,
      headers: { ...(await this.headers()), ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (answer.status === 401 && this.signIn) {
      this.signIn.restart();
      throw new ApiFailure(401, "Sign in again.");
    }
    if (answer.status === 204) return undefined as T;
    const value = (await answer.json().catch(() => ({}))) as { error?: string };
    if (!answer.ok) throw new ApiFailure(answer.status, value.error ?? `switchboard answered ${answer.status}`);
    return value as T;
  }

  me = () => this.request<Me>("GET", "/api/me");
  tools = (profile: string | null) =>
    this.request<{ upstreams: UpstreamView[] }>("GET", `/api/me/tools${profile ? `?profile=${encodeURIComponent(profile)}` : ""}`).then((r) => r.upstreams);
  call = (name: string, args: Record<string, unknown>, profile: string | null) =>
    this.request<ToolResult>("POST", "/api/me/tools/call", { name, arguments: args, profile });
  history = (before?: number) =>
    this.request<{ calls: HistoryItem[] }>("GET", `/api/me/history${before ? `?before=${before}` : ""}`).then((r) => r.calls);
  connections = () => this.request<{ connections: Connection[] }>("GET", "/api/me/connections").then((r) => r.connections);
  setSecret = (upstream: string, secret: string) => this.request<void>("PUT", `/api/me/connections/${encodeURIComponent(upstream)}`, { secret });
  disconnect = (upstream: string) => this.request<void>("DELETE", `/api/me/connections/${encodeURIComponent(upstream)}`);
  /** Starts an OAuth connect: the browser goes to the upstream's sign-in, then back to the connections page. */
  async connect(upstream: string): Promise<void> {
    const { url } = await this.request<{ url: string }>("POST", `/api/me/connections/${encodeURIComponent(upstream)}/connect`, {
      returnTo: "/app/#/connections",
    });
    location.assign(url);
  }
}

// The admin API (src/admin.ts).

export interface Version {
  id: number;
  createdAt: string;
  actor: string;
}

export type Json = Record<string, unknown>;

export interface UpstreamConfig {
  name: string;
  url: string;
  preset?: string;
  credentials: ({ owners: string[]; kind: CredentialKind } & Json)[];
  tools?: string[];
  tiers: Record<string, Tier>;
  timeoutMs: number;
  /** Send the caller facts as x-switchboard-* headers: true (all) or the named facts. */
  callerHeaders?: boolean | ("owner" | "user" | "interface" | "profile")[];
}

export interface Config {
  upstreams: UpstreamConfig[];
  rules: Omit<Rule, "index">[];
  profiles: Record<string, { upstreams?: string[]; maxTier?: Tier }>;
}

export interface PresetField {
  key: string;
  label: string;
  help?: string;
  default?: string;
  /** `secret`: a password input, stored as a managed secret. `key`: a private key (.pem), imported into Key Vault. */
  type?: "string" | "number" | "secret" | "key";
  required?: boolean;
  requiredWhen?: string;
  /** Where the value goes in the upstream: the credential kind and property. */
  binds?: { kind: string; property: string }[];
}

export interface SetupStep {
  title: string;
  /** Short Markdown with `{{baseUrl}}` and `{{callbackUrl}}`. */
  body: string;
}

export interface PresetInfo {
  name: string;
  title: string;
  /** The tool names and tiers are not yet checked against the live server. */
  preview: boolean;
  description: string;
  docs: string | null;
  fields: PresetField[];
  setup: SetupStep[];
}

export interface AdminInfo {
  identities: { name: string; owner: string; clientId: string }[];
  presets: PresetInfo[];
  version: Version | null;
}

export interface TestResult {
  upstream: string;
  owner: string;
  credential: CredentialKind | null;
  status: UpstreamView["status"];
  error: string | null;
  tools: { name: string; description: string | null; inputSchema?: JsonSchema; tier: Tier; tierSource: "config" | "annotations" }[];
}

export interface OwnerConnections {
  owner: string;
  connections: Connection[];
}

export interface AuditFilter {
  owner?: string;
  userId?: string;
  interface?: string;
  upstream?: string;
  tool?: string;
  outcome?: string;
  since?: string;
}

export interface SecretInfo {
  name: string;
  updatedAt: string | null;
  /** The upstreams that name the secret. */
  usedBy: string[];
}

export interface SecretCatalog {
  configured: boolean;
  secrets: SecretInfo[];
}

export interface KeyInfo {
  name: string;
  /** The key URL with no version, as a `keyUrl` names it. */
  kid: string;
  updatedAt: string | null;
  usedBy: string[];
}

export interface KeyCatalog {
  configured: boolean;
  /** The key URL of a new key is this prefix and its name. */
  keyUrlPrefix: string | null;
  keys: KeyInfo[];
}

const enc = encodeURIComponent;

export class AdminApi {
  constructor(private readonly api: Api) {}

  info = () => this.api.request<AdminInfo>("GET", "/api/admin");
  config = () => this.api.request<{ config: Config; version: Version | null }>("GET", "/api/admin/config");
  saveConfig = (config: Config, basedOn: number | undefined) =>
    this.api.request<{ config: Config; version: Version }>("PUT", "/api/admin/config", { config, ...(basedOn === undefined ? {} : { basedOn }) });
  versions = (before?: number) =>
    this.api.request<{ versions: Version[] }>("GET", `/api/admin/config/versions${before ? `?before=${before}` : ""}`).then((r) => r.versions);
  version = (id: number) => this.api.request<Version & { config: Config }>("GET", `/api/admin/config/versions/${id}`);
  saveUpstream = (upstream: Json, rules: Json[], basedOn: number | undefined) =>
    this.api.request<{ config: Config; version: Version }>("PUT", `/api/admin/upstreams/${enc(String(upstream.name))}`, {
      upstream,
      rules,
      ...(basedOn === undefined ? {} : { basedOn }),
    });
  removeUpstream = (name: string, basedOn: number | undefined) =>
    this.api.request<{ config: Config; version: Version }>("DELETE", `/api/admin/upstreams/${enc(name)}${basedOn === undefined ? "" : `?basedOn=${basedOn}`}`);
  /** The kill switch: delete the stored connection of every owner for this upstream. */
  disconnectAll = (name: string) => this.api.request<{ upstream: string; deleted: number }>("DELETE", `/api/admin/upstreams/${enc(name)}/connections`);
  test = (name: string, owner: string | null) => this.api.request<TestResult>("POST", `/api/admin/upstreams/${enc(name)}/test`, owner ? { owner } : {});
  secrets = () => this.api.request<SecretCatalog>("GET", "/api/admin/secrets");
  setManagedSecret = (name: string, value: string) => this.api.request<void>("PUT", `/api/admin/secrets/${enc(name)}`, { value });
  deleteManagedSecret = (name: string) => this.api.request<void>("DELETE", `/api/admin/secrets/${enc(name)}`);
  keys = () => this.api.request<KeyCatalog>("GET", "/api/admin/keys");
  importKey = (name: string, pem: string) =>
    this.api.request<{ name: string; keyUrl: string; kid: string; thumbprint: string }>("PUT", `/api/admin/keys/${enc(name)}`, { pem });
  deleteKey = (name: string) => this.api.request<void>("DELETE", `/api/admin/keys/${enc(name)}`);

  preset = (name: string, values: Record<string, string>) =>
    this.api.request<{ upstream: UpstreamConfig; rules: Config["rules"] }>("POST", `/api/admin/presets/${enc(name)}`, { values });
  simulate = (owner: string, iface: string, attributes: Record<string, string>, profile: string | null) =>
    this.api
      .request<{ upstreams: UpstreamView[] }>("POST", "/api/admin/simulate", { owner, interface: iface, attributes, profile })
      .then((r) => r.upstreams);
  check = (config: Config) => this.api.request<CheckResult>("POST", "/api/admin/config/check", { config });
  schema = () => this.api.request<Json>("GET", "/api/admin/schema");
  simulateCall = (
    caller: { owner: string; iface: string; attributes: Record<string, string>; profile: string | null },
    tool: string,
    args: Json,
    tier: Tier | null,
  ) =>
    this.api.request<CallDecision>("POST", "/api/admin/simulate/call", {
      owner: caller.owner,
      interface: caller.iface,
      attributes: caller.attributes,
      profile: caller.profile,
      tool,
      arguments: args,
      ...(tier ? { tier } : {}),
    });
  audit = (filter: AuditFilter, before?: number) => {
    const params = new URLSearchParams(Object.entries(filter).filter(([, value]) => value) as [string, string][]);
    if (before) params.set("before", String(before));
    return this.api.request<{ calls: HistoryItem[] }>("GET", `/api/admin/audit?${params}`).then((r) => r.calls);
  };
  connections = (owner: string) => this.api.request<OwnerConnections>("GET", `/api/admin/owners/${enc(owner)}/connections`);
  setSecret = (owner: string, upstream: string, secret: string) =>
    this.api.request<void>("PUT", `/api/admin/owners/${enc(owner)}/connections/${enc(upstream)}`, { secret });
  disconnect = (owner: string, upstream: string) => this.api.request<void>("DELETE", `/api/admin/owners/${enc(owner)}/connections/${enc(upstream)}`);
  /** Connect an OAuth account (a service account) for this owner: the browser signs in as that account. */
  async connect(owner: string, upstream: string): Promise<void> {
    const { url } = await this.api.request<{ url: string }>("POST", `/api/admin/owners/${enc(owner)}/connections/${enc(upstream)}/connect`, {
      returnTo: `/app/#/admin/agents/${enc(owner)}`,
    });
    location.assign(url);
  }
}

export async function loadConfig(): Promise<AppConfig> {
  const answer = await fetch("/api/config");
  if (!answer.ok) throw new ApiFailure(answer.status, "switchboard did not give its configuration");
  return (await answer.json()) as AppConfig;
}
