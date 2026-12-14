/**
 * Checks of meaning for the rules and profiles: a configuration can be valid JSON for the schema and still not do what
 * the admin wants. Each check gives a warning, never an error: the admin can still save. With the tool lists of the
 * upstreams (`tools`), the checks also look at tool names and the input schemas of the tools.
 *
 * And the change preview: for each known caller, the upstreams and tools whose grant a new configuration changes.
 */
import { tierRank, type ArgumentFilterConfig, type Config, type RuleConfig, type Tier } from "./config.ts";
import { matches, matchesAny } from "./pattern.ts";
import { explainGrants, ruleExpired, toolGrant, toolLimits } from "./policy.ts";

/** A tool of an upstream as the checks need it: the qualified name, the tier and the input schema. */
export interface KnownTool {
  name: string;
  tier: Tier;
  inputSchema?: { properties?: Record<string, unknown>; required?: string[] } & Record<string, unknown>;
}

export interface Warning {
  /** The rule (0-based) or profile it is about, or null for the whole configuration. */
  rule: number | null;
  profile?: string;
  /** A short code, for tests and for the editor: where to show it. */
  code:
    | "pattern_matches_nothing"
    | "pattern_outside_rule"
    | "unknown_argument"
    | "optional_argument_allow"
    | "rule_covered"
    | "rule_adds_nothing"
    | "rule_expired"
    | "deny_tools_all"
    | "profile_empty"
    | "azure_devops_twice";
  message: string;
}

/** True when the two patterns can match one value. */
export function patternsOverlap(a: string, b: string): boolean {
  const prefixA = a.endsWith("*") ? a.slice(0, -1) : null;
  const prefixB = b.endsWith("*") ? b.slice(0, -1) : null;
  if (prefixA === null && prefixB === null) return a === b;
  if (prefixA !== null && prefixB !== null) return prefixA.startsWith(prefixB) || prefixB.startsWith(prefixA);
  return prefixA !== null ? b.startsWith(prefixA) : a.startsWith(prefixB!);
}

/** True when each value that `inner` matches, `outer` also matches. */
export function patternCovers(outer: string, inner: string): boolean {
  if (outer === inner) return true;
  if (!outer.endsWith("*")) return false;
  const prefix = outer.slice(0, -1);
  return inner.endsWith("*") ? inner.slice(0, -1).startsWith(prefix) : inner.startsWith(prefix);
}

/** True when every caller of `inner` is also a caller of `outer`. */
function callersCovered(outer: RuleConfig, inner: RuleConfig): boolean {
  return Object.entries(outer.match).every(([key, pattern]) => inner.match[key] !== undefined && patternCovers(pattern, inner.match[key]));
}

const ruleName = (index: number) => `rule ${index + 1}`;

/** The top-level argument name of a path (`repository.owner` -> `repository`). */
const topArgument = (path: string) => path.split(".")[0]!;

function filterTools(filter: ArgumentFilterConfig, tools: KnownTool[]): KnownTool[] {
  return tools.filter((tool) => matchesAny(filter.tools, tool.name));
}

/**
 * The warnings for a configuration. `tools`: the known tools of each upstream, by upstream name; an upstream that is
 * not there is not checked for tool names.
 */
export function configWarnings(config: Config, tools: Map<string, KnownTool[]> = new Map(), now: number = Date.now()): Warning[] {
  const warnings: Warning[] = [];
  const toolsOf = (rule: RuleConfig) => rule.upstreams.flatMap((name) => tools.get(name) ?? []);
  const known = (rule: RuleConfig) => rule.upstreams.every((name) => tools.has(name));

  config.rules.forEach((rule, index) => {
    if (ruleExpired(rule, now)) {
      warnings.push({ rule: index, code: "rule_expired", message: `${ruleName(index)} ended at ${rule.expires}: it grants nothing. Remove it or change expires.` });
    }
    const at = ruleName(index);
    const ruleTools = toolsOf(rule);
    const inRule = (pattern: string) => rule.upstreams.some((name) => patternsOverlap(pattern, `${name}__*`));

    for (const pattern of rule.denyTools) {
      if (!inRule(pattern)) {
        warnings.push({ rule: index, code: "pattern_outside_rule", message: `${at}: denyTools ${pattern} names no upstream of the rule (${rule.upstreams.join(", ")}); a tool is <upstream>__<tool>.` });
      } else if (known(rule) && !ruleTools.some((tool) => matches(pattern, tool.name))) {
        warnings.push({ rule: index, code: "pattern_matches_nothing", message: `${at}: denyTools ${pattern} matches no tool of ${rule.upstreams.join(", ")}.` });
      }
    }
    const opened = ruleTools.filter((tool) => tierRank(tool.tier) <= tierRank(rule.maxTier));
    if (known(rule) && opened.length > 0 && opened.every((tool) => matchesAny(rule.denyTools, tool.name))) {
      warnings.push({ rule: index, code: "deny_tools_all", message: `${at}: denyTools leaves out every tool that the rule opens; the rule gives nothing.` });
    }

    rule.arguments.forEach((filter, filterIndex) => {
      const where = `${at}, argument filter ${filterIndex + 1} (${filter.argument})`;
      for (const pattern of filter.tools) {
        if (!inRule(pattern)) {
          warnings.push({ rule: index, code: "pattern_outside_rule", message: `${where}: the tools pattern ${pattern} names no upstream of the rule; the filter never applies to it.` });
        }
      }
      if (!known(rule)) return;
      const matched = filterTools(filter, ruleTools);
      if (matched.length === 0) {
        warnings.push({ rule: index, code: "pattern_matches_nothing", message: `${where}: the tools patterns match no tool of ${rule.upstreams.join(", ")}; the filter does nothing.` });
        return;
      }
      const argument = topArgument(filter.argument);
      const withSchema = matched.filter((tool) => tool.inputSchema?.properties);
      const without = withSchema.filter((tool) => !Object.hasOwn(tool.inputSchema!.properties!, argument)).map((tool) => tool.name);
      if (without.length > 0) {
        const text = without.length > 5 ? `${without.slice(0, 5).join(", ")} and ${without.length - 5} more` : without.join(", ");
        warnings.push({
          rule: index,
          code: "unknown_argument",
          message: filter.allow
            ? `${where}: ${text} ${without.length === 1 ? "has" : "have"} no argument ${argument}. With allow, a call of ${without.length === 1 ? "it" : "them"} is refused (the argument is missing). Narrow tools to the tools that have it.`
            : `${where}: ${text} ${without.length === 1 ? "has" : "have"} no argument ${argument}; the filter does not limit ${without.length === 1 ? "it" : "them"}.`,
        });
      }
      if (filter.allow) {
        const optional = withSchema
          .filter((tool) => Object.hasOwn(tool.inputSchema!.properties!, argument) && !(tool.inputSchema!.required ?? []).includes(argument))
          .map((tool) => tool.name);
        if (optional.length > 0) {
          const text = optional.length > 5 ? `${optional.slice(0, 5).join(", ")} and ${optional.length - 5} more` : optional.join(", ");
          warnings.push({
            rule: index,
            code: "optional_argument_allow",
            message: `${where}: ${argument} is optional in ${text}. With allow, a call without it is refused, also when the tool would use a default.`,
          });
        }
      }
    });

    // A rule that another rule covers fully adds nothing.
    config.rules.forEach((other, otherIndex) => {
      if (otherIndex === index) return;
      if (other.denyTools.length > 0 || other.arguments.length > 0) return;
      // A rule that ends, or ends before this one, does not cover it.
      if (other.expires !== undefined && (rule.expires === undefined || Date.parse(other.expires) < Date.parse(rule.expires))) return;
      if (!callersCovered(other, rule)) return;
      if (!rule.upstreams.every((name) => other.upstreams.includes(name))) return;
      if (tierRank(other.maxTier) < tierRank(rule.maxTier)) return;
      // Two equal rules: warn only for the second one.
      const equal = JSON.stringify(other.match) === JSON.stringify(rule.match) && other.maxTier === rule.maxTier && other.upstreams.length === rule.upstreams.length;
      if (equal && otherIndex > index) return;
      warnings.push({
        rule: index,
        code: rule.denyTools.length > 0 || rule.arguments.length > 0 ? "rule_covered" : "rule_adds_nothing",
        message:
          rule.denyTools.length > 0 || rule.arguments.length > 0
            ? `${ruleName(index)}: ${ruleName(otherIndex)} opens the same upstreams, at the same tier or higher, to all its callers with no denyTools and no filters. Thus the denyTools and argument filters of ${ruleName(index)} have no effect.`
            : `${ruleName(index)} adds nothing: ${ruleName(otherIndex)} opens the same upstreams, at the same tier or higher, to all its callers.`,
      });
    });
  });

  // Azure DevOps: the remote server (preset azure-devops) or the sidecar (azure-devops-local), never both. Both expose
  // the same tools; with two upstreams, a caller gets two sets, and the rules must limit both.
  const azureDevOps = config.upstreams.filter((upstream) => isAzureDevOps(upstream)).map((upstream) => upstream.name);
  if (azureDevOps.length > 1) {
    warnings.push({
      rule: null,
      code: "azure_devops_twice",
      message: `${azureDevOps.length} upstreams are Azure DevOps MCP servers (${azureDevOps.join(", ")}). Keep one: the remote server or the sidecar. Name it ado.`,
    });
  }

  for (const [name, profile] of Object.entries(config.profiles)) {
    if (profile.upstreams && profile.upstreams.length === 0) {
      warnings.push({ rule: null, profile: name, code: "profile_empty", message: `profile ${name}: upstreams is empty, thus the profile gives no tool.` });
    }
  }
  return warnings;
}

/** True for an upstream of the Azure DevOps MCP server: made from one of its presets, or the remote server's URL. */
function isAzureDevOps(upstream: Config["upstreams"][number]): boolean {
  if (upstream.preset === "azure-devops" || upstream.preset === "azure-devops-local") return true;
  try {
    return new URL(upstream.url).hostname === "mcp.dev.azure.com";
  } catch {
    return false;
  }
}

/** A caller for the change preview. */
export interface PreviewCaller {
  owner: string;
  interface: string;
  attributes: Record<string, string>;
  profile: string | null;
}

export interface PreviewChange {
  upstream: string;
  /** Null: the whole upstream. */
  tool: string | null;
  before: Tier | null;
  after: Tier | null;
  /** The argument filters of the tool changed (the tier may be the same). */
  filters?: { before: string[]; after: string[] };
}

/** The highest tier the grants allow for the tool, or null. */
function tierFor(config: Config, caller: PreviewCaller, upstream: string, tool: KnownTool): { tier: Tier | null; filters: string[] } {
  const grant = explainGrants(config, caller.attributes, caller.profile).get(upstream);
  if (!grant) return { tier: null, filters: [] };
  const best = toolGrant(grant, tool.name);
  const listed = config.upstreams.find((item) => item.name === upstream)?.tools;
  const plain = tool.name.slice(upstream.length + 2);
  if (best === undefined || tierRank(tool.tier) > tierRank(best) || (listed && !listed.includes(plain))) return { tier: null, filters: [] };
  const filters = toolLimits(grant, tool.name, tool.tier).flatMap((limit) =>
    limit.filters.map((filter) => `rule ${limit.rule + 1}: ${filter.argument}${filter.allow ? ` allow ${filter.allow.join(",")}` : ""}${filter.deny.length ? ` deny ${filter.deny.join(",")}` : ""}`),
  );
  return { tier: tool.tier, filters };
}

/**
 * What changes for each caller from `before` to `after`: upstreams that it gains or loses or whose tier changes, and
 * (with the known tools) each tool it gains or loses or whose argument filters change. Callers with no change are left out.
 */
export function previewChanges(
  before: Config,
  after: Config,
  callers: PreviewCaller[],
  tools: Map<string, KnownTool[]> = new Map(),
): { caller: PreviewCaller; changes: PreviewChange[] }[] {
  const result: { caller: PreviewCaller; changes: PreviewChange[] }[] = [];
  for (const caller of callers) {
    const attributes = { ...caller.attributes, interface: caller.interface, owner: caller.owner };
    const subject = { ...caller, attributes };
    const old = explainGrants(before, attributes, caller.profile);
    const next = explainGrants(after, attributes, caller.profile);
    const changes: PreviewChange[] = [];
    for (const upstream of new Set([...old.keys(), ...next.keys()])) {
      const known = tools.get(upstream);
      if (!known) {
        const a = old.get(upstream)?.tier ?? null;
        const b = next.get(upstream)?.tier ?? null;
        const changedRules = JSON.stringify(old.get(upstream)?.parts ?? null) !== JSON.stringify(next.get(upstream)?.parts ?? null);
        if (a !== b || changedRules) changes.push({ upstream, tool: null, before: a, after: b });
        continue;
      }
      for (const tool of known) {
        const a = tierFor(before, subject, upstream, tool);
        const b = tierFor(after, subject, upstream, tool);
        const filtersChanged = JSON.stringify(a.filters) !== JSON.stringify(b.filters);
        if (a.tier !== b.tier || filtersChanged) {
          changes.push({ upstream, tool: tool.name, before: a.tier, after: b.tier, ...(filtersChanged ? { filters: { before: a.filters, after: b.filters } } : {}) });
        }
      }
    }
    if (changes.length > 0) result.push({ caller, changes });
  }
  return result;
}
