/**
 * The configuration of the gateway: upstream MCP servers and policy rules. It comes from one JSON file
 * (`SWITCHBOARD_CONFIG`, default `switchboard.json`). It contains secret references, never values. Static credentials
 * use an environment variable or a SecretStore name; per-user credentials come from the credential store.
 */
import { z } from "zod";
import { matches, PATTERN } from "./pattern.ts";

export const SECRET_NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

export const TIERS = ["read", "write", "destructive"] as const;
export type Tier = (typeof TIERS)[number];

/** The rank of a tier: a rule with max tier `write` allows `read` and `write`. */
export function tierRank(tier: Tier): number {
  return TIERS.indexOf(tier);
}

const Credential = z.discriminatedUnion("kind", [
  /** The upstream needs no credential. */
  z.object({ kind: z.literal("none") }),
  /** One secret for every person, from the environment or the managed secret store. */
  z.object({
    kind: z.literal("static"),
    env: z.string().min(1).optional(),
    secretName: z.string().regex(SECRET_NAME_PATTERN).optional(),
    header: z.string().default("authorization"),
    scheme: z.string().default("Bearer"),
  }).superRefine((entry, ctx) => {
    if (Boolean(entry.env) === Boolean(entry.secretName)) {
      ctx.addIssue({ code: "custom", message: "a static credential has exactly one of env or secretName" });
    }
  }),
  /** A secret of the owner (an API key or a personal access token) that they set, from the credential store. */
  z.object({
    kind: z.literal("per-user"),
    header: z.string().default("authorization"),
    scheme: z.string().default("Bearer"),
  }),
  /**
   * An OAuth 2 account of the owner: they connect it once (authorization code with PKCE, oauth.ts), and switchboard
   * keeps the tokens in the credential store and refreshes the access token. The OAuth app of the upstream must allow
   * the redirect URI `<switchboard>/connect/callback`.
   */
  z.object({
    kind: z.literal("oauth"),
    /**
     * Find the authorization server of the upstream (RFC 9728, RFC 8414) and register switchboard there as a client
     * (RFC 7591), once: for MCP servers that follow the MCP authorization spec. Then the three fields below are not set.
     */
    discover: z.boolean().default(false),
    authorizationUrl: z.url().optional(),
    tokenUrl: z.url().optional(),
    clientId: z.string().min(1).optional(),
    /** The environment variable with the OAuth client secret, for an OAuth app that needs one. */
    clientSecretEnv: z.string().min(1).optional(),
    scopes: z.array(z.string().min(1)).default([]),
    /** A secret in the managed secret store, for an OAuth app that needs one. */
    clientSecretName: z.string().regex(SECRET_NAME_PATTERN).optional(),
    /** More query parameters of the authorization request, such as `{ "audience": "..." }` or `{ "prompt": "consent" }`. */
    authorizationParams: z.record(z.string(), z.string()).default({}),
    header: z.string().default("authorization"),
    scheme: z.string().default("Bearer"),
  }).superRefine((entry, ctx) => {
    if (entry.clientSecretEnv && entry.clientSecretName) {
      ctx.addIssue({ code: "custom", message: "an oauth credential has at most one of clientSecretEnv or clientSecretName" });
    }
  }),
  /**
   * An Entra token of the owner for `resource` (docs/mcp-credentials.md 2.1). A person: on-behalf-of the person's token
   * on the direct interface, else the refresh token the person connected once (Entra as the OAuth provider). An agent
   * identity: the token the caller sends in `x-switchboard-upstream-token`, checked.
   */
  z.object({
    kind: z.literal("entra"),
    /** The application ID URI or client ID of the upstream's resource, such as Azure DevOps' `499b84ac-…`. */
    resource: z.string().min(1),
    /** The scopes, relative to the resource. */
    scopes: z.array(z.string().min(1)).default([".default"]),
    header: z.string().default("authorization"),
    scheme: z.string().default("Bearer"),
  }),
  /**
   * A token of a user-assigned managed identity of switchboard for `resource`, for agent identities whose own Entra
   * principal the upstream does not accept (Azure DevOps cannot add an agent identity as a user). The agent
   * identities of the entry share it: the rules of each owner limit what it can do. The identity must be assigned to
   * the container app (`upstreamIdentityIds` of infra/switchboard.bicep).
   */
  z.object({
    kind: z.literal("managed-identity"),
    /** The client ID of the managed identity. */
    clientId: z.string().regex(/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/, "the client ID (a GUID) of the managed identity").transform((value) => value.toLowerCase()),
    /** The application ID URI or client ID of the upstream's resource. */
    resource: z.string().min(1),
    header: z.string().default("authorization"),
    scheme: z.string().default("Bearer"),
  }),
  /** An installation token of a GitHub App (docs/mcp-credentials.md 2.2), for agent identities. */
  z.object({
    kind: z.literal("github-app"),
    appId: z.string().regex(/^\d+$/),
    /** The private key of the app in Key Vault, `https://<vault>.vault.azure.net/keys/<name>[/<version>]`, used to sign. */
    keyUrl: z.url(),
    /** Owner pattern -> installation ID. The first match is used. */
    installations: z.record(z.string().regex(PATTERN), z.number().int().positive()),
    /** Narrow the token to these permissions, such as `{ "contents": "read", "pull_requests": "write" }`. */
    permissions: z.record(z.string(), z.enum(["read", "write"])).optional(),
    apiUrl: z.url().default("https://api.github.com"),
    header: z.string().default("authorization"),
    scheme: z.string().default("Bearer"),
  }),
]);
export type CredentialConfig = z.infer<typeof Credential>;
export type CredentialKind = CredentialConfig["kind"];

const Owners = z.array(z.string().min(1).regex(PATTERN, "a pattern has at most one '*', at the end")).min(1);

/** One entry of `credentials`: a credential and the owners it serves. */
const CredentialEntry = z.intersection(z.object({ owners: Owners.default(["*"]) }), Credential);
export type CredentialEntryConfig = z.infer<typeof CredentialEntry>;

/**
 * Run the server of an upstream in an Azure Container Apps sandbox for each owner, reached over the iroh tunnel
 * (docs/mcp-hosts.md). The sandbox group must have no managed identity.
 */
const SandboxHost = z.object({
  kind: z.literal("sandbox"),
  subscriptionId: z.string().min(1),
  resourceGroup: z.string().min(1),
  /** The sandbox group. */
  group: z.string().min(1),
  /** The region of the sandbox group, for example `centralus`. */
  region: z.string().regex(/^[a-z0-9]+$/),
  /** The disk image ID in the sandbox group (made from a Dockerfile, scripts/sandbox-disk.sh). */
  diskImage: z.string().min(1),
  cpu: z.string().default("250m"),
  memory: z.string().default("512Mi"),
  /** Suspend the sandbox after this many seconds with no traffic. */
  idleSeconds: z.number().int().min(60).max(86_400).default(300),
  /** Delete the sandbox this many days after it was suspended. A new call makes a new one. */
  deleteAfterDays: z.number().int().min(1).max(365).default(14),
});
export type SandboxHostConfig = z.infer<typeof SandboxHost>;

/**
 * The caller facts that switchboard can send to an upstream that opts in (`callerHeaders`), and their headers. The
 * prefix `x-switchboard-` is switchboard's own: a credential header cannot use it, and switchboard never passes on a
 * header of a caller, so only switchboard sets these headers.
 */
export const CALLER_HEADERS = {
  owner: "x-switchboard-owner",
  user: "x-switchboard-user",
  interface: "x-switchboard-interface",
  profile: "x-switchboard-profile",
} as const;
export type CallerFact = keyof typeof CALLER_HEADERS;
export const CALLER_HEADER_PREFIX = "x-switchboard-";
const CALLER_FACTS = Object.keys(CALLER_HEADERS) as [CallerFact, ...CallerFact[]];

const Upstream = z
  .object({
  /** The namespace of the tools: `<name>__<tool>`. */
  name: z.string().regex(/^[a-z][a-z0-9-]{0,23}$/, "lower case letters, digits and '-', at most 24"),
  /** The Streamable HTTP endpoint of the server. */
  url: z.url(),
  /** One credential for every owner: the short form of `credentials: [{ "owners": ["*"], ... }]`. */
  credential: Credential.optional(),
  /**
   * The credential by owner: the first entry whose `owners` match the owner of the call. No match: the upstream has
   * no credential for that owner (`credential_missing`).
   */
  credentials: z.array(CredentialEntry).optional(),
  /** The preset it was made from (presets/), for the admin area only. */
  preset: z.string().optional(),
  /** Only these tools of the upstream are visible. Missing: all. */
  tools: z.array(z.string()).optional(),
  /** A tier for a tool that overrides the tool's own annotations. */
  tiers: z.record(z.string(), z.enum(TIERS)).default({}),
  /** How long one upstream call may take, in milliseconds. */
  timeoutMs: z.number().int().positive().max(300_000).default(60_000),
  /**
   * Run the server in a sandbox for each owner. `url` then names the address in the sandbox, for example
   * `http://mcp-host/mcp/<organization>`: switchboard keeps its path and sends the call through the tunnel gateway.
   */
  host: SandboxHost.optional(),
  /**
   * Send the caller facts to this upstream as `x-switchboard-*` headers (docs/mcp-credentials.md, "Caller facts"):
   * `true` for all of them, or a list of `owner`, `user`, `interface`, `profile`. Not set or `false`: none.
   */
  callerHeaders: z.union([z.boolean(), z.array(z.enum(CALLER_FACTS)).min(1)]).optional(),
  })
  .superRefine((upstream, ctx) => {
    if (upstream.credential && upstream.credentials) ctx.addIssue({ code: "custom", message: `upstream ${upstream.name} has both credential and credentials` });
    for (const entry of upstream.credentials ?? (upstream.credential ? [upstream.credential] : [])) {
      if ("header" in entry && entry.header.toLowerCase().startsWith(CALLER_HEADER_PREFIX)) {
        ctx.addIssue({ code: "custom", message: `upstream ${upstream.name}: a credential header cannot start with ${CALLER_HEADER_PREFIX} (switchboard's caller facts)` });
      }
      if (entry.kind !== "oauth") continue;
      const explicitUrls = [entry.authorizationUrl, entry.tokenUrl].filter((value) => value !== undefined).length;
      const explicit = [entry.authorizationUrl, entry.tokenUrl, entry.clientId].filter((value) => value !== undefined).length;
      if (entry.discover ? explicitUrls > 0 : explicit < 3) {
        ctx.addIssue({ code: "custom", message: `upstream ${upstream.name}: an oauth credential has authorizationUrl, tokenUrl and clientId, or discover: true with optional clientId` });
      }
    }
  })
  .transform(({ credential, credentials, ...rest }) => ({
    ...rest,
    credentials: credentials ?? [{ owners: ["*"], ...(credential ?? { kind: "none" as const }) }],
  }));
export type UpstreamConfig = z.infer<typeof Upstream>;

/** The caller facts this upstream gets: the facts its `callerHeaders` names. */
export function callerFactsOf(upstream: UpstreamConfig): CallerFact[] {
  const setting = upstream.callerHeaders;
  if (setting === true) return [...CALLER_FACTS];
  if (!setting) return [];
  return CALLER_FACTS.filter((fact) => setting.includes(fact));
}

/** The credential of an upstream for this owner, or null when no entry serves the owner. */
export function credentialFor(upstream: UpstreamConfig, owner: string): CredentialEntryConfig | null {
  return upstream.credentials.find((entry) => entry.owners.some((pattern) => matches(pattern, owner))) ?? null;
}

const ToolPatterns = z.array(z.string().min(1).regex(PATTERN, "a pattern has at most one '*', at the end"));

/** A path to an argument: a name, or names with dots for an argument in an object (`repository.owner`). */
export const ARGUMENT_PATH = /^[A-Za-z_$][A-Za-z0-9_$-]{0,63}(\.[A-Za-z_$][A-Za-z0-9_$-]{0,63}){0,7}$/;

/**
 * A limit on the values of one argument of some tools, for the callers of one rule. For a server that cannot be
 * scoped well itself: allow only some repositories, or block some values.
 */
const ArgumentFilter = z
  .object({
    tools: ToolPatterns.min(1).meta({
      description: "The tools the filter applies to, as <upstream>__<tool> patterns (one '*' at the end at most), such as github__* or github__create_issue.",
      examples: [["github__*"]],
    }),
    argument: z.string().regex(ARGUMENT_PATH, "an argument name, or names with dots for an argument in an object").meta({
      description: "The argument to check, as its name in the input schema of the tool. Names with dots reach into an object: repository.owner.",
      examples: ["owner"],
    }),
    allow: ToolPatterns.min(1).optional().meta({
      description:
        "Only these values are allowed (patterns: an exact value, or a prefix and '*'). A call without the argument is refused. A list argument: each value must be allowed.",
      examples: [["my-org", "acme-*"]],
    }),
    deny: ToolPatterns.default([]).meta({
      description: "These values are refused (patterns as in allow). A list argument: one refused value refuses the call.",
      examples: [["secret-*"]],
    }),
    ignoreCase: z.boolean().default(false).meta({ description: "Compare the values with no difference between upper and lower case (GitHub owners and repositories)." }),
  })
  .meta({ description: "A limit on the values of one argument, for the callers of the rule." })
  .superRefine((filter, ctx) => {
    if (!filter.allow && filter.deny.length === 0) ctx.addIssue({ code: "custom", message: "an argument filter has allow, deny or both" });
  });
export type ArgumentFilterConfig = z.infer<typeof ArgumentFilter>;

export const RuleSchema = z
  .object({
    match: z.record(z.string(), z.string().regex(PATTERN, "a pattern has at most one '*', at the end")).default({}).meta({
      description:
        "The callers of the rule: each attribute here must be on the caller and match the pattern (an exact value, or a prefix and '*'). An empty object matches every caller. Attributes: interface (sand or direct), owner (user:<object ID>, agent:<name>), and on sand label.<key>, sand.sandbox, sand.session.",
      examples: [{ owner: "agent:*", interface: "sand" }],
    }),
    upstreams: z.array(z.string()).min(1).meta({ description: "The upstreams this rule opens, by name.", examples: [["github"]] }),
    maxTier: z.enum(TIERS).default("read").meta({
      description: "The highest tier of tool this rule allows: read, write (read and write) or destructive (all).",
    }),
    denyTools: ToolPatterns.default([]).meta({
      description:
        "Tools this rule does not open, as <upstream>__<tool> patterns. Only this rule's grant is narrowed; another rule that matches the caller can still open the tool.",
      examples: [["github__delete_*"]],
    }),
    arguments: z.array(ArgumentFilter).default([]).meta({
      description:
        "Limits on argument values of the tools this rule opens. Because callers get the union of matching rules, configuration loading refuses rules that overlap on an upstream but have different argument filters.",
    }),
    expires: z.iso
      .datetime({ offset: true })
      .optional()
      .meta({
        description:
          "When the rule ends: an ISO 8601 date and time with a time zone. From that time the rule grants nothing (a call it opened gets the reason grant_expired). Not set: the rule does not end.",
        examples: ["2027-03-31T18:00:00Z"],
      }),
  })
  .meta({ description: "A rule: which callers get which upstreams, up to which tier, with which limits. A caller gets the union of its rules." });
const Rule = RuleSchema;
export type RuleConfig = z.infer<typeof Rule>;

/**
 * A profile (`/mcp/<profile>`) narrows what the rules grant: only these upstreams, at most this tier. The caller
 * picks the profile, thus a profile never adds anything.
 */
export const ProfileSchema = z
  .object({
    upstreams: z.array(z.string()).optional().meta({ description: "Only these upstreams of the grants. Not set: all of them." }),
    maxTier: z.enum(TIERS).optional().meta({ description: "At most this tier. Not set: the tier of the rules." }),
  })
  .meta({ description: "A profile (/mcp/<profile>) narrows what the rules grant. The caller picks it, thus it never adds anything." });
const Profile = ProfileSchema;
export type ProfileConfig = z.infer<typeof Profile>;

/** True when two owner/tool patterns can match the same value. */
function patternsOverlap(a: string, b: string): boolean {
  const aWildcard = a.endsWith("*");
  const bWildcard = b.endsWith("*");
  const aPrefix = aWildcard ? a.slice(0, -1) : a;
  const bPrefix = bWildcard ? b.slice(0, -1) : b;
  if (aWildcard && bWildcard) return aPrefix.startsWith(bPrefix) || bPrefix.startsWith(aPrefix);
  if (aWildcard) return b.startsWith(aPrefix);
  if (bWildcard) return a.startsWith(bPrefix);
  return a === b;
}

function callersOverlap(a: RuleConfig, b: RuleConfig): boolean {
  return Object.entries(a.match).every(([key, pattern]) => b.match[key] === undefined || patternsOverlap(pattern, b.match[key]));
}

function filtersForUpstream(rule: RuleConfig, upstream: string): ArgumentFilterConfig[] {
  const scope = `${upstream}__*`;
  return rule.arguments
    .map((filter) => ({ ...filter, tools: filter.tools.filter((pattern) => patternsOverlap(pattern, scope)) }))
    .filter((filter) => filter.tools.length > 0);
}

export const ConfigSchema = z
  .object({
    upstreams: z.array(Upstream).default([]),
    rules: z.array(Rule).default([]),
    profiles: z.record(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/), Profile).default({}),
  })
  .superRefine((config, ctx) => {
    const names = new Set<string>();
    for (const upstream of config.upstreams) {
      if (names.has(upstream.name)) ctx.addIssue({ code: "custom", message: `upstream ${upstream.name} is twice` });
      names.add(upstream.name);
    }
    for (const rule of config.rules) {
      for (const name of rule.upstreams) {
        if (!names.has(name)) ctx.addIssue({ code: "custom", message: `a rule names the unknown upstream ${name}` });
      }
    }
    for (const [profile, value] of Object.entries(config.profiles)) {
      for (const name of value.upstreams ?? []) {
        if (!names.has(name)) ctx.addIssue({ code: "custom", message: `profile ${profile} names the unknown upstream ${name}` });
      }
    }
    for (let first = 0; first < config.rules.length; first++) {
      const rule = config.rules[first]!;
      for (let second = first + 1; second < config.rules.length; second++) {
        const other = config.rules[second]!;
        if (!callersOverlap(rule, other)) continue;
        for (const name of rule.upstreams.filter((upstream) => other.upstreams.includes(upstream))) {
          const ruleFilters = filtersForUpstream(rule, name);
          const otherFilters = filtersForUpstream(other, name);
          if (ruleFilters.length === 0 && otherFilters.length === 0) continue;
          const sameFilters = (filter: ArgumentFilterConfig, filters: ArgumentFilterConfig[]) => filters.some((item) => JSON.stringify(item) === JSON.stringify(filter));
          if (ruleFilters.every((filter) => sameFilters(filter, otherFilters)) && otherFilters.every((filter) => sameFilters(filter, ruleFilters))) continue;
          ctx.addIssue({
            code: "custom",
            path: ["rules", second],
            message: `rules ${first + 1} and ${second + 1} have overlapping callers and both open ${name}; their argument filters must be identical to prevent a filter bypass`,
          });
        }
      }
    }
  });
export type Config = z.infer<typeof ConfigSchema>;

export function parseConfig(json: unknown): Config {
  return ConfigSchema.parse(json);
}

export async function loadConfig(path: string): Promise<Config> {
  const file = Bun.file(path);
  if (!(await file.exists())) throw new Error(`the configuration file ${path} does not exist`);
  return parseConfig(await file.json());
}

/**
 * The JSON Schema of the part of the configuration that the rule editor changes (`rules` and `profiles`), with the
 * descriptions of each field: for the editor's field help, the generated reference (docs/rules.md) and other tools.
 */
export function rulesJsonSchema(): Record<string, unknown> {
  const schema = z
    .object({
      rules: z.array(RuleSchema).default([]).meta({ description: "The rules. A caller gets the union of the rules whose match it has." }),
      profiles: z.record(z.string().regex(/^[a-z][a-z0-9-]{0,31}$/), ProfileSchema).default({}).meta({ description: "The profiles, by name." }),
    })
    .meta({ title: "switchboard rules and profiles" });
  return z.toJSONSchema(schema, { io: "input", unrepresentable: "any" }) as Record<string, unknown>;
}
