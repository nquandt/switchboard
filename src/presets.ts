/**
 * Presets (docs/mcp-credentials.md 4): templates of upstreams for well-known servers, as data in `presets/`. The
 * admin area asks for the fields, `renderPreset` fills them in and checks the result, and the admin saves an ordinary
 * upstream (and the suggested rules, if they want). The gateway never reads a preset.
 *
 * A template string `{{key}}` is replaced by the field's value; a string that is only `{{key}}` of a `number` field
 * becomes a number. A credential entry with `"when": "<key>"` is left out when that field is empty, and so is an
 * object property whose value is only `{{key}}` of an empty field.
 *
 * Field types:
 * - `string` (default) and `number`.
 * - `secret`: the admin area takes the value, stores it with `PUT /api/admin/secrets/<upstream>-<key in kebab case>`,
 *   and passes that name as the field's value (for `clientSecretName` or `secretName`). The value never reaches here.
 * - `key`: the PEM of a private key. The admin area imports it with `PUT /api/admin/keys/<upstream>-<key in kebab
 *   case>` and passes the key URL as the field's value (for a `github-app` `keyUrl`). An admin can also type the URL
 *   of a key already in the vault.
 *
 * `setup` holds the steps to prepare the other side (an app registration, a GitHub App), as short Markdown. The
 * placeholders `{{baseUrl}}` and `{{callbackUrl}}` (`{{baseUrl}}/connect/callback`) are filled in by the admin area
 * and by scripts/preset-docs.ts (docs/presets/<name>.md).
 */
import { parseConfig, type RuleConfig, type UpstreamConfig } from "./config.ts";
import atlassian from "../presets/atlassian.json";
import azureDevOps from "../presets/azure-devops.json";
import azureDevOpsLocal from "../presets/azure-devops-local.json";
import github from "../presets/github.json";

export const FIELD_TYPES = ["string", "number", "secret", "key"] as const;
export const SETUP_PLACEHOLDERS = ["baseUrl", "callbackUrl"] as const;

export interface PresetField {
  key: string;
  label: string;
  help?: string;
  default?: string;
  required?: boolean;
  /** Required when this other field has a value. */
  requiredWhen?: string;
  type?: (typeof FIELD_TYPES)[number];
}

export interface SetupStep {
  title: string;
  /** Short Markdown, with `{{baseUrl}}` and `{{callbackUrl}}`. */
  body: string;
}

export interface Preset {
  name: string;
  title: string;
  /** The tool names and tiers are not yet checked against the live server. */
  preview?: boolean;
  description: string;
  docs?: string;
  fields: PresetField[];
  setup: SetupStep[];
  upstream: Record<string, unknown>;
  rules: Record<string, unknown>[];
}

/** The problems of a preset's format (an empty list when it is fine). */
export function presetProblems(preset: Preset): string[] {
  const problems: string[] = [];
  const keys = new Set(preset.fields.map((field) => field.key));
  for (const field of preset.fields) {
    if (!/^\w+$/.test(field.key)) problems.push(`field ${field.key}: the key must be letters, digits or _`);
    if (field.type !== undefined && !FIELD_TYPES.includes(field.type)) problems.push(`field ${field.key}: unknown type ${field.type}`);
    if (field.requiredWhen !== undefined && !keys.has(field.requiredWhen)) problems.push(`field ${field.key}: requiredWhen names no field`);
  }
  if (!Array.isArray(preset.setup) || preset.setup.length === 0) problems.push("setup: at least one step");
  for (const [index, step] of (Array.isArray(preset.setup) ? preset.setup : []).entries()) {
    if (typeof step?.title !== "string" || !step.title.trim()) problems.push(`setup ${index}: a title`);
    if (typeof step?.body !== "string" || !step.body.trim()) problems.push(`setup ${index}: a body`);
    const extra = Object.keys(step ?? {}).filter((key) => key !== "title" && key !== "body");
    if (extra.length > 0) problems.push(`setup ${index}: unknown ${extra.join(", ")}`);
    for (const match of `${step?.title ?? ""} ${step?.body ?? ""}`.matchAll(/\{\{(\w+)\}\}/g)) {
      if (!(SETUP_PLACEHOLDERS as readonly string[]).includes(match[1]!)) problems.push(`setup ${index}: unknown placeholder {{${match[1]}}}`);
    }
  }
  return problems;
}

function checked(preset: Preset): Preset {
  const problems = presetProblems(preset);
  if (problems.length > 0) throw new Error(`preset ${preset.name}: ${problems.join("; ")}`);
  return preset;
}

export const PRESETS: readonly Preset[] = [github as Preset, azureDevOps as Preset, azureDevOpsLocal as Preset, atlassian as Preset].map(checked);

/** The setup steps with the placeholders filled in. */
export function setupSteps(preset: Preset, baseUrl: string): SetupStep[] {
  const base = baseUrl.replace(/\/+$/, "");
  const values: Record<string, string> = { baseUrl: base, callbackUrl: `${base}/connect/callback` };
  const fill = (text: string) => text.replace(/\{\{(\w+)\}\}/g, (all, key: string) => values[key] ?? all);
  return preset.setup.map((step) => ({ title: fill(step.title), body: fill(step.body) }));
}

/** Where a field's value goes: the credential kind and property whose template is exactly `{{key}}`. */
export function fieldBindings(preset: Preset): Record<string, { kind: string; property: string }[]> {
  const found: Record<string, { kind: string; property: string }[]> = {};
  const credentials = Array.isArray(preset.upstream.credentials) ? preset.upstream.credentials : [];
  for (const entry of credentials as Record<string, unknown>[]) {
    for (const [property, value] of Object.entries(entry)) {
      const whole = typeof value === "string" ? /^\{\{(\w+)\}\}$/.exec(value) : null;
      if (whole) (found[whole[1]!] ??= []).push({ kind: String(entry.kind), property });
    }
  }
  return found;
}

/** The managed secret or key name of a `secret` or `key` field: `<upstream>-<field key in kebab case>`. */
export function managedName(upstream: string, field: string): string {
  return `${upstream}-${field.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`.toLowerCase();
}

export class PresetError extends Error {}

function fill(value: unknown, values: Record<string, string>, fields: Map<string, PresetField>): unknown {
  if (typeof value === "string") {
    const whole = /^\{\{(\w+)\}\}$/.exec(value);
    if (whole && fields.get(whole[1]!)?.type === "number") {
      const number = Number(values[whole[1]!]);
      if (!Number.isInteger(number)) throw new PresetError(`${fields.get(whole[1]!)!.label} must be a whole number`);
      return number;
    }
    return value.replace(/\{\{(\w+)\}\}/g, (_, key: string) => values[key] ?? "");
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => {
      if (item && typeof item === "object" && "when" in item) {
        const { when, ...rest } = item as { when: string };
        return values[when] ? [fill(rest, values, fields)] : [];
      }
      return [fill(item, values, fields)];
    });
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
      if (typeof item === "string") {
        const whole = /^\{\{(\w+)\}\}$/.exec(item);
        if (whole && values[whole[1]!] === undefined) return [];
      }
      return [[fill(key, values, fields) as string, fill(item, values, fields)]];
    }));
  }
  return value;
}

/** The upstream and the suggested rules of a preset with these values, checked. */
export function renderPreset(name: string, input: Record<string, string>): { upstream: UpstreamConfig; rules: RuleConfig[] } {
  const preset = PRESETS.find((item) => item.name === name);
  if (!preset) throw new PresetError(`no preset ${name}`);
  const fields = new Map(preset.fields.map((field) => [field.key, field]));
  const values: Record<string, string> = {};
  for (const field of preset.fields) {
    const value = (input[field.key] ?? "").trim() || field.default || "";
    if (value) values[field.key] = value;
  }
  for (const field of preset.fields) {
    const needed = field.required || (field.requiredWhen !== undefined && values[field.requiredWhen] !== undefined);
    if (needed && values[field.key] === undefined) throw new PresetError(`${field.label} is required`);
  }
  const upstream = fill(preset.upstream, values, fields) as Record<string, unknown>;
  if (Array.isArray(upstream.credentials) && upstream.credentials.length === 0) throw new PresetError("fill in the fields of at least one credential");
  const rules = fill(preset.rules, values, fields);
  try {
    const config = parseConfig({ upstreams: [upstream], rules });
    return { upstream: config.upstreams[0]!, rules: config.rules };
  } catch (error) {
    const issue = (error as { issues?: { message: string; path: (string | number)[] }[] }).issues?.[0];
    throw new PresetError(issue ? `${issue.path.join(".") || "preset"}: ${issue.message}` : "the preset did not give a valid upstream");
  }
}
