/**
 * The toolbox of an MCP request (as Azure AI Foundry's toolbox with tool search): the harness gets only the tools it
 * asked for, plus two meta-tools that reach every other tool the rules allow. The context of the model stays small for
 * any number of upstreams.
 *
 * - `?load=<pattern>,<pattern>` on the MCP address names the tools that `tools/list` returns directly. A pattern is a
 *   tool name (`github__get_me`) or a name with `*` (`github__get_*`). Sand writes it from the `tools` of an MCP entry.
 * - `tool_search(query, limit)` finds tools by name and description, with their input schemas.
 * - `call_tool(name, arguments)` calls a tool that `tool_search` found.
 * - A `tools/call` of an allowed tool that is not in the list also works (a harness that knows the name).
 *
 * The rules decide first: a pattern never gives a tool that the rules refuse. The meta-tools have no `<server>__`
 * prefix, so they cannot have the name of an upstream tool.
 */
import type { Tool } from "@modelcontextprotocol/sdk/types.js";

export const SEARCH_TOOL = "tool_search";
export const CALL_TOOL = "call_tool";
export const DEFAULT_SEARCH_LIMIT = 10;
export const MAX_SEARCH_LIMIT = 50;
const MAX_PATTERNS = 100;
const PATTERN = /^[A-Za-z0-9_.*-]{1,128}$/;

/** The `load` patterns of an MCP address (comma separated, also repeated); invalid or extra patterns are left out. */
export function loadPatterns(url: URL): string[] {
  const patterns = url.searchParams
    .getAll("load")
    .flatMap((value) => value.split(","))
    .map((value) => value.trim())
    .filter((value) => PATTERN.test(value));
  return [...new Set(patterns)].slice(0, MAX_PATTERNS);
}

function patternRegExp(pattern: string): RegExp {
  const escaped = pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\-]/g, "\\$&"));
  return new RegExp(`^${escaped.join(".*")}$`);
}

/** The tools whose names match one of the patterns, in their order. */
export function loadedTools<T extends { name: string }>(tools: T[], patterns: string[]): T[] {
  if (patterns.length === 0) return [];
  const expressions = patterns.map(patternRegExp);
  return tools.filter((tool) => expressions.some((expression) => expression.test(tool.name)));
}

function words(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

/**
 * The tools that best match a query: each word of the query found in the name counts 3, in the description 1. With
 * no word, the first tools in their order. Tools with no match are left out.
 */
export function searchTools<T extends { name: string; description?: string }>(tools: T[], query: string, limit: number): T[] {
  const terms = words(query);
  if (terms.length === 0) return tools.slice(0, limit);
  const scored = tools.map((tool, index) => {
    const name = words(tool.name);
    const description = words(tool.description ?? "");
    let score = 0;
    for (const term of terms) {
      if (name.some((word) => word.startsWith(term))) score += 3;
      if (description.some((word) => word.startsWith(term))) score += 1;
    }
    return { tool, index, score };
  });
  return scored
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .slice(0, limit)
    .map((entry) => entry.tool);
}

/** The search limit of a `tool_search` call: a whole number from 1 to MAX_SEARCH_LIMIT. */
export function searchLimit(value: unknown): number {
  const number = typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : DEFAULT_SEARCH_LIMIT;
  return Math.min(Math.max(number, 1), MAX_SEARCH_LIMIT);
}

export const META_TOOLS: Tool[] = [
  {
    name: SEARCH_TOOL,
    description:
      "Find tools of the gateway that are not in your tool list. Give words for the task (such as \"pull request comment\"). " +
      `The result has each tool's name, description and input schema. Then call one with ${CALL_TOOL}.`,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words for what the tool must do, or a part of its name." },
        limit: { type: "number", description: `The most tools to return, 1 to ${MAX_SEARCH_LIMIT} (default ${DEFAULT_SEARCH_LIMIT}).` },
      },
      required: ["query"],
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: CALL_TOOL,
    description: `Call a tool that ${SEARCH_TOOL} found, by its full name, with arguments that match its input schema.`,
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "The full name of the tool, such as github__list_pull_requests." },
        arguments: { type: "object", description: "The arguments of the tool.", additionalProperties: true },
      },
      required: ["name"],
    },
  },
];
