/**
 * The spec of a stdio MCP server behind the adapter (docs/adapter.md): how to start one child process, and the values
 * that go into its arguments and environment. The adapter has no dependencies, so it runs with Node's type stripping
 * in any catalog image: this file checks the spec by hand.
 *
 * Templates in `args` and `env`:
 * - `{{token}}`: the bearer token of the request (the credential that switchboard sends for the caller). Only in `env`.
 * - `{{param.<name>}}`: a path parameter, `/mcp/<first>/<second>` in the order of `params`.
 */

export interface ParamSpec {
  name: string;
  /** A regular expression that the whole value must match. */
  pattern: string;
}

export interface AdapterSpec {
  command: string;
  args: string[];
  env: Record<string, string>;
  params: ParamSpec[];
  /** `required`: each request must have a bearer token (a child holds one credential). `none`: no token. */
  token: "required" | "none";
  /** A child with no request for this time stops. */
  idleSeconds: number;
  /** The most children at one time. */
  maxChildren: number;
  /** The time for a child to answer `initialize`. */
  startTimeoutSeconds: number;
  /** The time for a child to answer one request. */
  requestTimeoutSeconds: number;
}

const TEMPLATE = /\{\{([\w.]+)\}\}/g;
const NAME = /^[a-z][a-zA-Z0-9]{0,31}$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

export class SpecError extends Error {}

function integer(value: unknown, name: string, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw new SpecError(`${name}: an integer from ${min} to ${max}`);
  return value;
}

function strings(value: unknown, name: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) throw new SpecError(`${name}: a list of strings`);
  return value as string[];
}

/** Check a spec (parsed JSON) and fill in the defaults. */
export function parseSpec(input: unknown): AdapterSpec {
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new SpecError("the spec must be an object");
  const raw = input as Record<string, unknown>;
  const known = ["command", "args", "env", "params", "token", "idleSeconds", "maxChildren", "startTimeoutSeconds", "requestTimeoutSeconds"];
  const unknown = Object.keys(raw).filter((key) => !known.includes(key));
  if (unknown.length > 0) throw new SpecError(`unknown ${unknown.join(", ")}`);
  if (typeof raw.command !== "string" || !raw.command) throw new SpecError("command: a program");
  const args = strings(raw.args, "args");
  const env: Record<string, string> = {};
  if (raw.env !== undefined) {
    if (typeof raw.env !== "object" || raw.env === null || Array.isArray(raw.env)) throw new SpecError("env: an object of strings");
    for (const [key, value] of Object.entries(raw.env)) {
      if (!ENV_NAME.test(key)) throw new SpecError(`env: ${key} is not a variable name`);
      if (typeof value !== "string") throw new SpecError(`env ${key}: a string`);
      env[key] = value;
    }
  }
  const params: ParamSpec[] = [];
  if (raw.params !== undefined) {
    if (!Array.isArray(raw.params)) throw new SpecError("params: a list");
    for (const [index, param] of raw.params.entries()) {
      const entry = param as Record<string, unknown> | null;
      if (typeof entry?.name !== "string" || !NAME.test(entry.name)) throw new SpecError(`params ${index}: a name of letters and digits`);
      if (typeof entry.pattern !== "string") throw new SpecError(`params ${entry.name}: a pattern`);
      try {
        new RegExp(entry.pattern);
      } catch {
        throw new SpecError(`params ${entry.name}: the pattern is not valid`);
      }
      if (params.some((other) => other.name === entry.name)) throw new SpecError(`params ${entry.name}: two times`);
      params.push({ name: entry.name, pattern: entry.pattern });
    }
  }
  const token = raw.token ?? "required";
  if (token !== "required" && token !== "none") throw new SpecError("token: required or none");
  for (const [index, text] of [...args, ...Object.values(env)].entries()) {
    for (const match of text.matchAll(TEMPLATE)) {
      const key = match[1]!;
      if (key === "token") {
        if (token === "none") throw new SpecError("{{token}} with token none");
        // Other users of the host can read the arguments of a process (ps): a token goes only in env.
        if (index < args.length) throw new SpecError("{{token}} in args: put the token in env");
      } else if (!key.startsWith("param.") || !params.some((param) => `param.${param.name}` === key)) throw new SpecError(`unknown template {{${key}}}`);
    }
  }
  return {
    command: raw.command,
    args,
    env,
    params,
    token,
    idleSeconds: integer(raw.idleSeconds, "idleSeconds", 600, 10, 86_400),
    maxChildren: integer(raw.maxChildren, "maxChildren", 32, 1, 1000),
    startTimeoutSeconds: integer(raw.startTimeoutSeconds, "startTimeoutSeconds", 60, 1, 600),
    requestTimeoutSeconds: integer(raw.requestTimeoutSeconds, "requestTimeoutSeconds", 120, 1, 600),
  };
}

/** The values of the path `/mcp/<a>/<b>`, or an error. Each value must match the pattern of its parameter. */
export function pathParams(spec: AdapterSpec, path: string): { values: Record<string, string> } | { status: number; error: string } {
  const parts = path.split("/").filter((part) => part !== "");
  if (parts[0] !== "mcp") return { status: 404, error: "not found" };
  const rest = parts.slice(1);
  if (rest.length !== spec.params.length) {
    const shape = ["/mcp", ...spec.params.map((param) => `<${param.name}>`)].join("/");
    return { status: 404, error: `use the path ${shape}` };
  }
  const values: Record<string, string> = {};
  for (const [index, param] of spec.params.entries()) {
    let value: string;
    try {
      value = decodeURIComponent(rest[index]!);
    } catch {
      return { status: 400, error: `${param.name} is not valid` };
    }
    if (!new RegExp(`^(?:${param.pattern})$`).test(value)) return { status: 400, error: `${param.name} is not valid` };
    values[param.name] = value;
  }
  return { values };
}

/** Fill in the templates of one string. */
export function fill(text: string, token: string | null, values: Record<string, string>): string {
  return text.replace(TEMPLATE, (_all, key: string) => (key === "token" ? (token ?? "") : (values[key.slice("param.".length)] ?? "")));
}
