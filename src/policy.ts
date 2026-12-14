/**
 * The policy: which upstreams a caller can use, and the highest tier of tool for each. A caller gets the union of
 * the rules whose `match` attributes it has, on any interface. No rule: no tools. A profile then narrows the
 * grants; an unknown profile grants nothing. The tier of a tool comes from the configuration, else from the
 * MCP annotations of the tool: `readOnlyHint` is read, `destructiveHint: false` is write, everything else is
 * destructive (the MCP default for `destructiveHint` is true).
 */
import { tierRank, type ArgumentFilterConfig, type Config, type Tier, type UpstreamConfig } from "./config.ts";
import { matches, matchesAny } from "./pattern.ts";

export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  [key: string]: unknown;
}

/** The highest tier that the session may use on each upstream. */
export type Grants = Map<string, Tier>;

/** Why a caller has an upstream: the rules (by index in the configuration) that open it, and the profile's cap. */
export interface GrantReason {
  tier: Tier;
  rules: number[];
  /** Set when the profile lowered the tier of the rules to its `maxTier`. */
  cappedBy: string | null;
  /** What each rule opens: its tier, the tools it leaves out (`denyTools`) and its argument filters, before the profile's cap. */
  parts: GrantPart[];
  /** The profile's `maxTier`, or null. */
  cap: Tier | null;
}

export interface GrantPart {
  rule: number;
  tier: Tier;
  denyTools: string[];
  arguments?: ArgumentFilterConfig[];
}

/**
 * The highest tier this grant allows for one tool (`<upstream>__<tool>`): the rules that do not deny the tool, capped
 * by the profile. Undefined: every rule that opens the upstream denies the tool.
 */
export function toolGrant(reason: GrantReason, qualified: string): Tier | undefined {
  let best: Tier | undefined;
  for (const part of reason.parts) {
    if (matchesAny(part.denyTools, qualified)) continue;
    if (best === undefined || tierRank(part.tier) > tierRank(best)) best = part.tier;
  }
  if (best !== undefined && reason.cap && tierRank(best) > tierRank(reason.cap)) best = reason.cap;
  return best;
}

/** The rules that deny this tool, for the "why" of the explorer. */
export function denyingRules(reason: GrantReason, qualified: string): number[] {
  return reason.parts.filter((part) => matchesAny(part.denyTools, qualified)).map((part) => part.rule);
}

export function grantsFor(config: Config, attributes: Record<string, string>, profile: string | null = null, at: number | null = Date.now()): Grants {
  return new Map([...explainGrants(config, attributes, profile, at)].map(([name, reason]) => [name, reason.tier]));
}

/** True when the rule has ended at `at` (milliseconds). A rule with no `expires` never ends. */
export function ruleExpired(rule: { expires?: string | undefined }, at: number): boolean {
  return rule.expires !== undefined && Date.parse(rule.expires) <= at;
}

/**
 * The grants with their reasons ("why can I see this"), for the explorer and the admin simulator. `at`: the time
 * (milliseconds) at which a rule with `expires` ends; null: no rule ends (to tell `grant_expired` from `no_rule`).
 */
export function explainGrants(config: Config, attributes: Record<string, string>, profile: string | null = null, at: number | null = Date.now()): Map<string, GrantReason> {
  const grants = new Map<string, GrantReason>();
  const narrow = profile === null ? null : config.profiles[profile];
  if (narrow === undefined) return grants;
  config.rules.forEach((rule, index) => {
    if (at !== null && ruleExpired(rule, at)) return;
    const match = Object.entries(rule.match).every(([key, pattern]) => attributes[key] !== undefined && matches(pattern, attributes[key]));
    if (!match) return;
    for (const name of rule.upstreams) {
      const part: GrantPart = { rule: index, tier: rule.maxTier, denyTools: rule.denyTools, arguments: rule.arguments };
      const current = grants.get(name);
      if (!current) grants.set(name, { tier: rule.maxTier, rules: [index], cappedBy: null, parts: [part], cap: null });
      else {
        current.rules.push(index);
        current.parts.push(part);
        if (tierRank(rule.maxTier) > tierRank(current.tier)) current.tier = rule.maxTier;
      }
    }
  });
  if (narrow) {
    for (const [name, reason] of grants) {
      if (narrow.upstreams && !narrow.upstreams.includes(name)) grants.delete(name);
      else if (narrow.maxTier) {
        reason.cap = narrow.maxTier;
        if (tierRank(reason.tier) > tierRank(narrow.maxTier)) {
          reason.tier = narrow.maxTier;
          reason.cappedBy = profile;
        }
      }
    }
  }
  return grants;
}

/** Why the policy refuses a call (the `reason` of a `denied` tool error and of its audit record). */
export type DenyReason =
  | "no_rule"
  | "grant_expired"
  | "profile_narrowed"
  | "tool_not_listed"
  | "tool_denied"
  | "tier_too_high"
  | "argument_missing"
  | "argument_not_allowed"
  | "argument_denied";

export interface Denial {
  reason: DenyReason;
  /** For the agent: what the policy refused and why. It names no rule and no other caller. */
  message: string;
  /** For the audit: the rules that refused the tool (`tool_denied`, `argument_*`), by index in the configuration. */
  rules?: number[];
  /** For an `argument_*` reason: the argument (its path). */
  argument?: string;
}

export const DENIED_HINT = "This is a policy refusal, not a failure: do not do the same work with another tool. Ask the person if you need this access.";

/**
 * Why a caller with no grant on the upstream gets no tool of it: the profile, a rule that has ended, or no rule.
 * `grantedWithoutProfile`: the caller has a grant with no profile. `grantedBeforeExpiry`: the caller would have a grant
 * with no profile if no rule ended.
 */
export function upstreamDenial(upstream: string, qualified: string, profile: string | null, grantedWithoutProfile: boolean, grantedBeforeExpiry = false): Denial {
  if (profile !== null && grantedWithoutProfile) {
    return { reason: "profile_narrowed", message: `Denied: the profile ${profile} does not include the upstream ${upstream}, thus not ${qualified}.` };
  }
  if (grantedBeforeExpiry) {
    return { reason: "grant_expired", message: `Denied: your access to the upstream ${upstream} has ended, thus not ${qualified}.` };
  }
  return { reason: "no_rule", message: `Denied: no rule opens the upstream ${upstream} for you, thus not ${qualified}.` };
}

/**
 * The denial of a call that a rule allowed until it ended: the caller still has the upstream (another rule), but the
 * rule that allowed this tool, this tier or these arguments has ended.
 */
export function toolExpiredDenial(qualified: string): Denial {
  return { reason: "grant_expired", message: `Denied: your access to ${qualified} has ended.` };
}

/** Why the policy refuses this tool, or null when it allows it. */
export function toolDenial(upstream: UpstreamConfig, tool: string, qualified: string, tier: Tier, reason: GrantReason): Denial | null {
  if (upstream.tools && !upstream.tools.includes(tool)) {
    return { reason: "tool_not_listed", message: `Denied: the configuration of the upstream ${upstream.name} does not include ${qualified}.` };
  }
  const open = reason.parts.filter((part) => !matchesAny(part.denyTools, qualified));
  if (open.length === 0) {
    return { reason: "tool_denied", message: `Denied: ${qualified} is left out for you (denyTools).`, rules: denyingRules(reason, qualified) };
  }
  const best = open.reduce<Tier>((tierSoFar, part) => (tierRank(part.tier) > tierRank(tierSoFar) ? part.tier : tierSoFar), open[0]!.tier);
  if (tierRank(tier) > tierRank(best)) {
    return { reason: "tier_too_high", message: `Denied: ${qualified} is a ${tier} tool, and your rules allow at most ${best} tools on ${upstream.name}.` };
  }
  if (reason.cap && tierRank(tier) > tierRank(reason.cap)) {
    return { reason: "profile_narrowed", message: `Denied: ${qualified} is a ${tier} tool, and the profile allows at most ${reason.cap} tools.` };
  }
  return null;
}

const MAX_SHOWN = 100;

/** A value for a message: JSON, cut at 100 characters. */
function shown(value: string): string {
  const text = JSON.stringify(value);
  return text.length > MAX_SHOWN ? `${text.slice(0, MAX_SHOWN)}..."` : text;
}

/** The value at a path (`a.b`) of the arguments; undefined when a part of the path is not there. */
function valueAt(args: Record<string, unknown>, path: string): unknown {
  let value: unknown = args;
  for (const key of path.split(".")) {
    if (typeof value !== "object" || value === null || Array.isArray(value) || !Object.hasOwn(value, key)) return undefined;
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

/**
 * The values of an argument to check: a text, number or boolean is one value, a list gives each of its items.
 * `missing`: not there, null, or an empty list. `complex`: an object, or a list with an object or a list in it.
 */
export function argumentValues(args: Record<string, unknown>, path: string): string[] | "missing" | "complex" {
  const value = valueAt(args, path);
  const scalar = (item: unknown) => typeof item === "string" || typeof item === "number" || typeof item === "boolean";
  if (value === undefined || value === null) return "missing";
  if (scalar(value)) return [String(value)];
  if (Array.isArray(value)) {
    if (value.length === 0) return "missing";
    return value.every(scalar) ? value.map(String) : "complex";
  }
  return "complex";
}

function matchesValue(patterns: readonly string[], value: string, ignoreCase: boolean): boolean {
  return ignoreCase ? matchesAny(patterns.map((pattern) => pattern.toLowerCase()), value.toLowerCase()) : matchesAny(patterns, value);
}

/** Why one filter refuses the arguments of a call, or null when it allows them. */
export function filterDenial(filter: ArgumentFilterConfig, qualified: string, args: Record<string, unknown>): Denial | null {
  const values = argumentValues(args, filter.argument);
  const at = `the argument ${filter.argument} of ${qualified}`;
  if (values === "missing") {
    if (!filter.allow) return null;
    return {
      reason: "argument_missing",
      argument: filter.argument,
      message: `Denied: ${qualified} needs the argument ${filter.argument} for you, with one of these values: ${filter.allow.join(", ")}.`,
    };
  }
  if (values === "complex") {
    return {
      reason: "argument_not_allowed",
      argument: filter.argument,
      message: `Denied: ${at} is not a plain value (a text, a number, or a list of them), thus your rules cannot check it.`,
    };
  }
  for (const value of values) {
    if (matchesValue(filter.deny, value, filter.ignoreCase)) {
      return { reason: "argument_denied", argument: filter.argument, message: `Denied: the value ${shown(value)} of ${at} is blocked for you.` };
    }
    if (filter.allow && !matchesValue(filter.allow, value, filter.ignoreCase)) {
      return {
        reason: "argument_not_allowed",
        argument: filter.argument,
        message: `Denied: ${at} is ${shown(value)}, and your rules allow only: ${filter.allow.join(", ")}.`,
      };
    }
  }
  return null;
}

/**
 * Why the argument filters refuse a call that the tiers allow, or null. The rules that open the tool at its tier each
 * check their own filters; one rule whose filters all pass allows the call (the union of the rules).
 */
export function argumentDenial(reason: GrantReason, qualified: string, tier: Tier, args: Record<string, unknown>): Denial | null {
  const parts = reason.parts.filter((part) => !matchesAny(part.denyTools, qualified) && tierRank(tier) <= tierRank(part.tier));
  let first: Denial | null = null;
  const rules: number[] = [];
  for (const part of parts) {
    const failure = (part.arguments ?? [])
      .filter((filter) => matchesAny(filter.tools, qualified))
      .map((filter) => filterDenial(filter, qualified, args))
      .find((denial) => denial !== null);
    if (!failure) return null;
    first ??= failure;
    rules.push(part.rule);
  }
  return first ? { ...first, rules } : null;
}

/** The argument filters of one rule for one tool. */
export interface ToolLimit {
  rule: number;
  filters: ArgumentFilterConfig[];
}

/**
 * The argument filters that limit a tool for this caller: one entry for each rule that opens the tool at its tier,
 * when each of those rules has filters for it. Empty: a rule opens it with no filter, thus there is no limit.
 */
export function toolLimits(reason: GrantReason, qualified: string, tier: Tier): ToolLimit[] {
  const limits: ToolLimit[] = [];
  for (const part of reason.parts) {
    if (matchesAny(part.denyTools, qualified) || tierRank(tier) > tierRank(part.tier)) continue;
    const filters = (part.arguments ?? []).filter((filter) => matchesAny(filter.tools, qualified));
    if (filters.length === 0) return [];
    limits.push({ rule: part.rule, filters });
  }
  return limits;
}

/**
 * The limits for the agent, in the description of the tool: the allowed values only (a deny list is not shown).
 * Null: no limit to show.
 */
export function limitsText(limits: ToolLimit[]): string | null {
  const sets = limits
    .map((limit) =>
      limit.filters
        .map((filter) => (filter.allow ? `${filter.argument} is one of ${filter.allow.join(", ")}` : `some values of ${filter.argument} are blocked`))
        .join("; "),
    )
    .filter(Boolean);
  if (sets.length === 0) return null;
  return `Limits for you: ${[...new Set(sets)].join(". Or: ")}.`;
}

export function toolTier(upstream: UpstreamConfig, tool: string, annotations: ToolAnnotations | undefined): Tier {
  const configured = upstream.tiers[tool];
  if (configured) return configured;
  if (annotations?.readOnlyHint === true) return "read";
  if (annotations?.destructiveHint === false) return "write";
  return "destructive";
}

/** True when the configuration lists the tool (or lists no tools) and the grant covers its tier. */
export function toolAllowed(upstream: UpstreamConfig, tool: string, tier: Tier, grant: Tier | undefined): boolean {
  if (grant === undefined) return false;
  if (upstream.tools && !upstream.tools.includes(tool)) return false;
  return tierRank(tier) <= tierRank(grant);
}
