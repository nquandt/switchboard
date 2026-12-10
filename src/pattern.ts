/**
 * Owner and tool patterns: `*` matches everything, `prefix*` matches every value that starts with the prefix, any other
 * pattern matches only itself. Used for the `owners` of a credential, the `match` of a rule and `denyTools`.
 */
export function matches(pattern: string, value: string): boolean {
  if (pattern === "*") return true;
  if (pattern.endsWith("*")) return value.startsWith(pattern.slice(0, -1));
  return pattern === value;
}

export function matchesAny(patterns: readonly string[], value: string): boolean {
  return patterns.some((pattern) => matches(pattern, value));
}

/** A pattern: no `*` except one at the end. */
export const PATTERN = /^[^*]*\*?$/;
