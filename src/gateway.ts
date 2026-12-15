/**
 * The gateway: it joins the tools of the upstreams that the policy opens for a caller, and routes a tool call to
 * its upstream with the credential of the person. A tool is `<upstream>__<tool>`.
 */
import type { AuditRecord, AuditSink } from "./audit.ts";
import { userOwner, type Caller, type Refusal } from "./auth.ts";
import { CALLER_HEADERS, callerFactsOf, credentialFor, tierRank, type Config, type Tier, type UpstreamConfig } from "./config.ts";
import { matchesAny } from "./pattern.ts";
import type { KnownTool } from "./lint.ts";
import { CredentialMissing, credentialHeaders, type AccessTokens, type CredentialStore } from "./credentials.ts";
import { argumentDenial, DENIED_HINT, denyingRules, explainGrants, toolLimits, type ToolLimit, toolAllowed, toolDenial, toolExpiredDenial, toolGrant, toolTier, upstreamDenial, type Denial, type GrantReason } from "./policy.ts";
import { UpstreamClient, UpstreamError, type Fetch, type Route, type ToolResult, type UpstreamTool } from "./upstream.ts";
import type { Hosts } from "./hosts.ts";
import type { SecretStore } from "./secrets.ts";

export const SEPARATOR = "__";
const TOOL_CACHE_MS = 60_000;
/** The longest wait for the tools of one upstream in a listing (explain, tools/list); the others do not wait for it. */
const LIST_TIMEOUT_MS = 10_000;

/** One upstream did not list its tools in time; its listing goes on in the background and fills the cache. */
class ListTimeout extends UpstreamError {}

export interface GatewayTool extends UpstreamTool {
  /** The tier, also in `_meta` for the agent. */
  tier: Tier;
  /** The argument filters for this caller (policy.ts toolLimits). Not set or empty: no limit. */
  limits?: ToolLimit[];
}

/** An upstream as the explorer shows it: the grant and its reason, and the tools or why there are none. */
export interface UpstreamView {
  upstream: string;
  grant: GrantReason;
  /** `not_checked`: the tools were not listed (the admin simulator for another person). */
  status: "ok" | "credential_missing" | "upstream_error" | "not_checked";
  error: string | null;
  tools: GatewayTool[];
  /** Tools in the grant's tier that `denyTools` of every rule opening them leaves out, with those rules. */
  denied: { name: string; tier: Tier; rules: number[] }[];
}

/** The answer of `checkCall`. */
export interface CallDecision {
  decision: "allowed" | "denied" | "unknown_tool" | "error";
  tier: Tier | null;
  message: string;
  reason?: Denial["reason"];
  /** Denied: the rules that refused. Allowed: the rules that allow the call. */
  rules?: number[];
  argument?: string | null;
}

export interface GatewayOptions {
  config: Config;
  credentials: CredentialStore;
  /** The tokens of `oauth`, `entra` and `github-app` credentials (tokens.ts). Not set: those have no credential. */
  tokens?: AccessTokens;
  /** Managed static secrets; absent when secrets are not configured. */
  secrets?: SecretStore;
  audit: AuditSink;
  fetch?: Fetch;
  /** MCP hosts in sandboxes (hosts.ts): for an upstream with `host`. Not set: such an upstream fails. */
  hosts?: Hosts;
  env?: Record<string, string | undefined>;
  now?: () => number;
  log?: (line: string) => void;
  /** The longest wait for the tools of one upstream in a listing (ms, default 10 s). */
  listTimeoutMs?: number;
  /**
   * Arms the listing timeout of one upstream: calls `fire` after `ms`, and returns a function that cancels it.
   * Default: setTimeout. Tests pass their own, to decide when the timeout of each upstream fires.
   */
  listTimer?: ListTimer;
}

export type ListTimer = (upstream: string, ms: number, fire: () => void) => () => void;

const realListTimer: ListTimer = (_upstream, ms, fire) => {
  const timer = setTimeout(fire, ms);
  return () => clearTimeout(timer);
};

interface CachedTools {
  at: number;
  tools: UpstreamTool[];
}

export class Gateway {
  private readonly upstreams = new Map<string, { config: UpstreamConfig; client: UpstreamClient }>();
  private readonly toolCache = new Map<string, CachedTools>();
  /** The tools/list calls in progress, by upstream and owner: one at a time, and a caller may stop waiting for one. */
  private readonly listing = new Map<string, Promise<UpstreamTool[]>>();
  private readonly now: () => number;
  private readonly log: (line: string) => void;

  private current: Config;

  constructor(private readonly options: GatewayOptions) {
    this.current = options.config;
    this.now = options.now ?? Date.now;
    this.log = options.log ?? ((line) => console.error(line));
    this.reload(options.config);
  }

  private routeOf(upstream: UpstreamConfig): Route | undefined {
    if (!upstream.host) return undefined;
    const hosts = this.options.hosts;
    if (!hosts) {
      return () => {
        throw new UpstreamError(upstream.name, "this switchboard has no MCP host gateway (SWITCHBOARD_MCP_GATEWAY)");
      };
    }
    return (owner) => hosts.route(upstream, owner);
  }

  /** The configuration it serves now. */
  get config(): Config {
    return this.current;
  }

  /**
   * Serve a new configuration, with no restart. An upstream whose configuration did not change keeps its sessions;
   * the others start again. The cached tool lists are dropped (tiers and tools may have changed).
   */
  reload(config: Config): void {
    const old = new Map(this.upstreams);
    this.upstreams.clear();
    for (const upstream of config.upstreams) {
      const kept = old.get(upstream.name);
      if (kept && JSON.stringify(kept.config) === JSON.stringify(upstream)) {
        this.upstreams.set(upstream.name, kept);
        old.delete(upstream.name);
      } else this.upstreams.set(upstream.name, { config: upstream, client: new UpstreamClient(upstream, this.options.fetch, this.routeOf(upstream)) });
    }
    for (const gone of old.values()) void gone.client.close();
    this.toolCache.clear();
    this.current = config;
  }

  /** The tools this caller can use. An upstream that fails or has no credential is left out. */
  async listTools(caller: Caller): Promise<GatewayTool[]> {
    return (await this.explain(caller)).flatMap((view) => view.tools);
  }

  /** Each upstream the policy opens for this caller, with the reason, and its tools or why it has none. */
  async explain(caller: Caller, options: { grants?: Map<string, GrantReason>; listTools?: boolean } = {}): Promise<UpstreamView[]> {
    const grants = options.grants ?? explainGrants(this.current, caller.attributes, caller.profile, this.now());
    return Promise.all(
      [...grants].flatMap(([name, grant]) => {
        const upstream = this.upstreams.get(name);
        if (!upstream) return [];
        return [
          (async (): Promise<UpstreamView> => {
            if (options.listTools === false) return { upstream: name, grant, status: "not_checked", error: null, tools: [], denied: [] };
            try {
              const tools = await this.withinListTime(name, this.upstreamTools(caller, upstream.config, upstream.client));
              const allowed: GatewayTool[] = [];
              const denied: UpstreamView["denied"] = [];
              for (const tool of tools) {
                const qualified = `${name}${SEPARATOR}${tool.name}`;
                const tier = toolTier(upstream.config, tool.name, tool.annotations);
                if (toolAllowed(upstream.config, tool.name, tier, toolGrant(grant, qualified))) {
                  const limits = toolLimits(grant, qualified, tier);
                  allowed.push({ ...tool, name: qualified, tier, ...(limits.length > 0 ? { limits } : {}) });
                }
                else if (toolAllowed(upstream.config, tool.name, tier, grant.tier)) denied.push({ name: qualified, tier, rules: denyingRules(grant, qualified) });
              }
              return { upstream: name, grant, status: "ok", error: null, tools: allowed, denied };
            } catch (error) {
              if (error instanceof CredentialMissing) return { upstream: name, grant, status: "credential_missing", error: error.message, tools: [], denied: [] };
              if (error instanceof ListTimeout) this.log(`tools/list of ${name} is slow: no answer in ${this.listTimeoutMs / 1000} s; listed without it`);
              else this.log(`tools/list of ${name} failed: ${error instanceof Error ? error.message : "unknown error"}`);
              const message = error instanceof UpstreamError ? error.message : "the upstream failed";
              return { upstream: name, grant, status: "upstream_error", error: message, tools: [], denied: [] };
            }
          })(),
        ];
      }),
    );
  }

  /** The audit record of a request that the adapter refused after the token check (auth.ts `Refusal`). */
  recordRefusal(refusal: Refusal): void {
    const { caller } = refusal;
    this.options.audit.write({
      at: new Date(this.now()).toISOString(),
      event: "request.denied",
      owner: caller.owner,
      userId: caller.userId,
      interface: caller.interface,
      attributes: caller.attributes,
      profile: caller.profile,
      requestId: caller.requestId,
      upstream: "",
      tool: "",
      tier: null,
      outcome: "denied",
      ms: 0,
      detail: refusal.detail,
    });
  }

  /**
   * Call a tool for the caller. `appUrl` is the public address of switchboard (no `/` at the end): with it, a
   * `credential_missing` result gives the page of the web app where the upstream is connected (connectLink).
   */
  async callTool(caller: Caller, name: string, args: Record<string, unknown>, options: { appUrl?: string } = {}): Promise<ToolResult> {
    const started = this.now();
    const split = name.indexOf(SEPARATOR);
    const upstreamName = split > 0 ? name.slice(0, split) : "";
    const toolName = split > 0 ? name.slice(split + SEPARATOR.length) : name;
    const record = (outcome: AuditRecord["outcome"], tier: Tier | null, detail: AuditRecord["detail"] = null) =>
      this.options.audit.write({
        at: new Date(started).toISOString(),
        event: "tool.call",
        owner: caller.owner,
        userId: caller.userId,
        interface: caller.interface,
        attributes: caller.attributes,
        profile: caller.profile,
        requestId: caller.requestId,
        upstream: upstreamName,
        tool: toolName,
        tier,
        outcome,
        ms: this.now() - started,
        detail,
      });
    const deny = (denial: Denial, tier: Tier | null) => {
      record("denied", tier, { reason: denial.reason, ...(denial.argument ? { argument: denial.argument } : {}), ...(denial.rules ? { rules: denial.rules } : {}) });
      return toolError("denied", `${denial.message} ${DENIED_HINT}`, {
        reason: denial.reason,
        tool: name,
        ...(tier ? { tier } : {}),
        ...(denial.argument ? { argument: denial.argument } : {}),
      });
    };

    const upstream = this.upstreams.get(upstreamName);
    const reason = explainGrants(this.current, caller.attributes, caller.profile, this.now()).get(upstreamName);
    if (!upstream) {
      record("unknown_tool", null);
      return toolError("unknown_tool", `no tool ${name}`);
    }
    if (reason === undefined) {
      const withoutProfile = caller.profile !== null && explainGrants(this.current, caller.attributes, null, this.now()).has(upstreamName);
      const beforeExpiry = explainGrants(this.current, caller.attributes, null, null).has(upstreamName);
      return deny(upstreamDenial(upstreamName, name, caller.profile, withoutProfile, beforeExpiry), null);
    }
    let tools: UpstreamTool[];
    try {
      tools = await this.upstreamTools(caller, upstream.config, upstream.client);
    } catch (error) {
      return this.failure(error, record, caller, upstream.config, options.appUrl);
    }
    const tool = tools.find((candidate) => candidate.name === toolName);
    if (!tool) {
      record("unknown_tool", null);
      return toolError("unknown_tool", `no tool ${name}`);
    }
    const tier = toolTier(upstream.config, tool.name, tool.annotations);
    const denial = this.denial(caller, upstream.config, tool.name, name, tier, reason, args);
    if (denial) return deny(denial, tier);
    try {
      const headers = await credentialHeaders(upstream.config, caller, this.options.credentials, this.options.env, this.options.tokens, this.options.secrets);
      const result = await upstream.client.callTool(caller.owner, headers, toolName, args, callerFactHeaders(upstream.config, caller));
      record(result.isError ? "tool_error" : "ok", tier);
      return result;
    } catch (error) {
      return this.failure(error, (outcome) => record(outcome, tier), caller, upstream.config, options.appUrl);
    }
  }

  /**
   * What the policy decides for a call, with no call to the upstream (the "test a call" of the admin simulator).
   * `tier` replaces the tier of the tool; it is needed when the tools are not listed (`listTools: false`).
   */
  async checkCall(caller: Caller, name: string, args: Record<string, unknown>, options: { tier?: Tier; listTools?: boolean } = {}): Promise<CallDecision> {
    const split = name.indexOf(SEPARATOR);
    const upstreamName = split > 0 ? name.slice(0, split) : "";
    const toolName = split > 0 ? name.slice(split + SEPARATOR.length) : name;
    const upstream = this.upstreams.get(upstreamName);
    if (!upstream) return { decision: "unknown_tool", tier: null, message: `no upstream ${upstreamName || name}` };
    const reason = explainGrants(this.current, caller.attributes, caller.profile, this.now()).get(upstreamName);
    const denied = (denial: Denial, tier: Tier | null): CallDecision => ({ decision: "denied", tier, message: denial.message, reason: denial.reason, rules: denial.rules ?? [], argument: denial.argument ?? null });
    if (reason === undefined) {
      const withoutProfile = caller.profile !== null && explainGrants(this.current, caller.attributes, null, this.now()).has(upstreamName);
      const beforeExpiry = explainGrants(this.current, caller.attributes, null, null).has(upstreamName);
      return denied(upstreamDenial(upstreamName, name, caller.profile, withoutProfile, beforeExpiry), null);
    }
    let tier = options.tier ?? null;
    if (options.listTools !== false) {
      try {
        const tools = await this.upstreamTools(caller, upstream.config, upstream.client);
        const tool = tools.find((candidate) => candidate.name === toolName);
        if (!tool) return { decision: "unknown_tool", tier: null, message: `${upstreamName} has no tool ${toolName}` };
        tier ??= toolTier(upstream.config, tool.name, tool.annotations);
      } catch (error) {
        if (tier === null) return { decision: "error", tier: null, message: error instanceof Error ? error.message : "the tools could not be listed" };
      }
    }
    if (tier === null) return { decision: "error", tier: null, message: "the tools of this caller are not listed: give the tier of the tool" };
    const denial = this.denial(caller, upstream.config, toolName, name, tier, reason, args);
    if (denial) return denied(denial, tier);
    const rules = reason.parts.filter((part) => !matchesAny(part.denyTools, name) && tierRank(tier) <= tierRank(part.tier)).map((part) => part.rule);
    return { decision: "allowed", tier, message: `Allowed: ${name} (${tier}) with these arguments.`, rules };
  }

  /**
   * Every tool of each upstream as this caller sees it with its credential, whatever the rules say: for the checks of
   * the rule editor (lint.ts). An upstream that fails is in `errors`.
   */
  async knownTools(caller: Caller): Promise<{ tools: Map<string, KnownTool[]>; errors: { upstream: string; error: string }[] }> {
    const tools = new Map<string, KnownTool[]>();
    const errors: { upstream: string; error: string }[] = [];
    await Promise.all(
      [...this.upstreams.values()].map(async ({ config, client }) => {
        try {
          const list = await this.upstreamTools(caller, config, client);
          tools.set(
            config.name,
            list.map((tool) => ({ name: `${config.name}${SEPARATOR}${tool.name}`, tier: toolTier(config, tool.name, tool.annotations), inputSchema: tool.inputSchema as KnownTool["inputSchema"] })),
          );
        } catch (error) {
          errors.push({ upstream: config.name, error: error instanceof Error ? error.message : "the tools could not be listed" });
        }
      }),
    );
    return { tools, errors };
  }

  /**
   * Why the policy refuses this call, or null. When a rule that has ended would allow it (a higher tier, a tool or
   * arguments that only that rule opened), the reason is `grant_expired`, not the refusal of the rules that remain.
   */
  private denial(caller: Caller, upstream: UpstreamConfig, tool: string, qualified: string, tier: Tier, reason: GrantReason, args: Record<string, unknown>): Denial | null {
    const denial = toolDenial(upstream, tool, qualified, tier, reason) ?? argumentDenial(reason, qualified, tier, args);
    if (!denial || denial.reason === "tool_not_listed") return denial;
    const before = explainGrants(this.current, caller.attributes, caller.profile, null).get(upstream.name);
    if (before && !(toolDenial(upstream, tool, qualified, tier, before) ?? argumentDenial(before, qualified, tier, args))) return toolExpiredDenial(qualified);
    return denial;
  }

  /** Drop the cached tools and the upstream session of this owner, after their credential for the upstream changed. */
  async forget(owner: string, upstream: string): Promise<void> {
    const key = `${upstream}\u0000${owner}`;
    // With caller facts, a key has the facts after the owner (upstreamTools).
    const ofOwner = (candidate: string) => candidate === key || candidate.startsWith(`${key}\u0000`);
    for (const cached of [...this.toolCache.keys()].filter(ofOwner)) this.toolCache.delete(cached);
    for (const running of [...this.listing.keys()].filter(ofOwner)) this.listing.delete(running);
    await this.upstreams.get(upstream)?.client.forget(owner);
  }

  /** The upstreams of the configuration (for the connections API). */
  upstreamConfigs(): UpstreamConfig[] {
    return [...this.upstreams.values()].map((upstream) => upstream.config);
  }

  private failure(
    error: unknown,
    record: (outcome: AuditRecord["outcome"], tier: Tier | null) => void,
    caller: Caller,
    upstream: UpstreamConfig,
    appUrl: string | undefined,
  ): ToolResult {
    if (error instanceof CredentialMissing) {
      record("credential_missing", null);
      const link = appUrl ? connectLink(upstream, caller, appUrl) : null;
      if (!link) return toolError("credential_missing", error.message, { upstream: upstream.name });
      // The default message says "connect it in switchboard first": the link replaces it. A message with a reason stays.
      const reason = error.message === new CredentialMissing(upstream.name).message ? "" : `${error.message} `;
      const text =
        link.connectBy === "user"
          ? `${reason}No connection to ${upstream.name} for this person. Ask the person to connect ${upstream.name} at ${link.connectUrl}, then call again.`
          : `${reason}No connection to ${upstream.name} for ${caller.owner}. Only an admin of switchboard can connect it, at ${link.connectUrl}.`;
      return toolError("credential_missing", text, { upstream: upstream.name, ...link });
    }
    if (error instanceof UpstreamError) {
      record("upstream_error", null);
      return toolError("upstream_error", `${error.upstream}: ${error.message}`);
    }
    throw error;
  }

  private get listTimeoutMs(): number {
    return this.options.listTimeoutMs ?? LIST_TIMEOUT_MS;
  }

  /** The tools of one upstream in a listing, or a ListTimeout; the listing itself goes on (fetchTools). */
  private withinListTime<T>(upstream: string, work: Promise<T>): Promise<T> {
    const arm = this.options.listTimer ?? realListTimer;
    let cancel = () => {};
    const timeout = new Promise<never>((_, reject) => {
      cancel = arm(upstream, this.listTimeoutMs, () => reject(new ListTimeout(upstream, `the tools were not listed in ${this.listTimeoutMs / 1000} s`)));
    });
    work.catch(() => {});
    return Promise.race([work, timeout]).finally(() => cancel());
  }

  /**
   * The tools of an upstream as this caller sees them: from the cache (60 s), else from the upstream. An upstream
   * with a host (hosts.ts) answers from its stored tool list when there is one, at once: the real tools/list, and
   * with it the resume of the caller's host, runs in the background and refreshes the list. So a listing never waits
   * for a suspended host, also after a restart of switchboard. With no stored list (the first use of the upstream),
   * the listing waits for the host; explain bounds that wait (LIST_TIMEOUT_MS).
   */
  private async upstreamTools(caller: Caller, config: UpstreamConfig, client: UpstreamClient): Promise<UpstreamTool[]> {
    // An upstream with caller facts gets the facts of each caller: the cache and the listing are by owner and facts.
    const facts = callerFactHeaders(config, caller);
    const factEntries = Object.entries(facts).sort();
    const key = `${config.name}\u0000${caller.owner}${factEntries.length > 0 ? `\u0000${JSON.stringify(factEntries)}` : ""}`;
    const cached = this.toolCache.get(key);
    if (cached && this.now() - cached.at < TOOL_CACHE_MS) return cached.tools;
    const headers = await credentialHeaders(config, caller, this.options.credentials, this.options.env, this.options.tokens, this.options.secrets);
    const stored = config.host ? await this.options.hosts?.storedTools(config) : null;
    if (stored) {
      this.toolCache.set(key, { at: this.now(), tools: stored });
      this.fetchTools(key, caller.owner, config, client, headers, facts).catch((error: unknown) =>
        this.log(`tools/list of ${config.name} (in the background) failed: ${error instanceof Error ? error.message : "unknown error"}`),
      );
      return stored;
    }
    return this.fetchTools(key, caller.owner, config, client, headers, facts);
  }

  /** The real tools/list of the upstream, one at a time for each upstream and owner; it fills the cache and the store. */
  private fetchTools(
    key: string,
    owner: string,
    config: UpstreamConfig,
    client: UpstreamClient,
    headers: Record<string, string>,
    facts: Record<string, string>,
  ): Promise<UpstreamTool[]> {
    const running = this.listing.get(key);
    if (running) return running;
    let work: Promise<UpstreamTool[]> | undefined;
    work = (async () => {
      const tools = await client.listTools(owner, headers, facts);
      // Not after a reload that changed this upstream, or a forget: the list may be of the old configuration.
      if (this.upstreams.get(config.name)?.client === client && this.listing.get(key) === work) {
        this.toolCache.set(key, { at: this.now(), tools });
        if (config.host) void this.options.hosts?.storeTools(config, tools);
      }
      return tools;
    })().finally(() => {
      if (this.listing.get(key) === work) this.listing.delete(key);
    });
    this.listing.set(key, work);
    return work;
  }
}

/**
 * Where the owner's connection of an upstream is made, for a `credential_missing` result: the person's own connections
 * page when the owner is the person of the call (`user:<userId>`), else the admin page of the owner (an agent identity
 * or a service owner: only an admin connects it). Null when the credential of the upstream for this owner is not one
 * that is connected (`static`, `github-app`, `managed-identity`, no entry), or for an agent's `entra` token (its runtime
 * sends it, `x-switchboard-upstream-token`).
 */
export function connectLink(upstream: UpstreamConfig, caller: Caller, appUrl: string): { connectUrl: string; connectBy: "user" | "admin" } | null {
  const entry = credentialFor(upstream, caller.owner);
  if (!entry) return null;
  const base = appUrl.replace(/\/$/, "");
  const person = caller.userId !== null && caller.owner === userOwner(caller.userId);
  if (person && (entry.kind === "per-user" || entry.kind === "oauth" || entry.kind === "entra")) {
    return { connectUrl: `${base}/app/#/connections`, connectBy: "user" };
  }
  if (!person && (entry.kind === "per-user" || entry.kind === "oauth")) {
    return { connectUrl: `${base}/app/#/admin/agents/${encodeURIComponent(caller.owner)}`, connectBy: "admin" };
  }
  return null;
}

export function toolError(code: string, message: string, details: Record<string, unknown> = {}): ToolResult {
  return { content: [{ type: "text", text: message }], structuredContent: { code, message, ...details }, isError: true };
}

/**
 * The caller-fact headers for an upstream that opted in (`callerHeaders`), else none. The values come from the
 * caller that an adapter made after its token check, never from a header of the request: switchboard does not pass
 * on any header of a caller to an upstream. A fact the caller does not have (no person, no profile) is left out.
 */
export function callerFactHeaders(upstream: UpstreamConfig, caller: Caller): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const fact of callerFactsOf(upstream)) {
    const value = fact === "owner" ? caller.owner : fact === "user" ? caller.userId : fact === "interface" ? caller.interface : caller.profile;
    if (value) headers[CALLER_HEADERS[fact]] = value;
  }
  return headers;
}
