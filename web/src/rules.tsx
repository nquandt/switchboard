// The rule editor of the admin area: a form for the rules and profiles (JSON is the second way), with templates,
// the help of each field from the schema, the checks of meaning (warnings), and a preview of the change before a save.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { AdminApi, ArgumentFilter, CheckResult, Config, Json, Rule, Tier, ToolInfo, Version } from "./api.ts";
import { Badge, Button, Card, ErrorNote, TierBadge, cx, inputClass } from "./ui.tsx";

type RuleDraft = Omit<Rule, "index">;
type ProfileDraft = { upstreams?: string[]; maxTier?: Tier };
interface Draft {
  rules: RuleDraft[];
  profiles: Record<string, ProfileDraft>;
}

const TIERS: Tier[] = ["read", "write", "destructive"];
/** The attributes a rule can match (src/auth.ts); `label.<key>` comes from Sand labels. */
const MATCH_KEYS = ["owner", "interface", "sand.sandbox", "sand.session", "label."];
const errorOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

// ---- The schema: the help of each field -------------------------------------------------------------------------

type SchemaNode = { description?: string; examples?: unknown[]; type?: unknown; properties?: Record<string, SchemaNode>; items?: SchemaNode; additionalProperties?: SchemaNode | boolean; enum?: unknown[]; default?: unknown };

/** The node of a field: a path such as ["rules", "arguments", "allow"] (lists and maps are passed through). */
function schemaNode(root: SchemaNode | null, path: string[]): SchemaNode | null {
  let node: SchemaNode | null = root;
  for (const key of path) {
    while (node && !node.properties && (node.items || typeof node.additionalProperties === "object")) {
      node = node.items ?? (node.additionalProperties as SchemaNode);
    }
    node = node?.properties?.[key] ?? null;
  }
  return node;
}

function help(schema: SchemaNode | null, path: string[]): string | undefined {
  return schemaNode(schema, path)?.description;
}

/** The reference of all fields, made from the schema. */
function Reference({ schema }: { schema: SchemaNode }) {
  const rows: { path: string; node: SchemaNode }[] = [];
  const walk = (node: SchemaNode, path: string) => {
    let inner = node;
    let suffix = "";
    while (!inner.properties && (inner.items || typeof inner.additionalProperties === "object")) {
      suffix += inner.items ? "[]" : ".<name>";
      inner = inner.items ?? (inner.additionalProperties as SchemaNode);
    }
    if (!inner.properties) return;
    for (const [key, child] of Object.entries(inner.properties)) {
      const at = `${path}${suffix}${path || suffix ? "." : ""}${key}`;
      rows.push({ path: at, node: child });
      walk(child, at);
    }
  };
  walk(schema, "");
  const typeOf = (node: SchemaNode): string =>
    node.enum ? node.enum.map(String).join(" | ") : node.items ? `${typeOf(node.items)}[]` : Array.isArray(node.type) ? node.type.join(" | ") : String(node.type ?? "object");
  return (
    <table className="w-full text-left text-xs">
      <thead className="text-slate-500">
        <tr>
          <th className="py-1 pr-3 font-medium">Field</th>
          <th className="py-1 pr-3 font-medium">Type</th>
          <th className="py-1 font-medium">Meaning</th>
        </tr>
      </thead>
      <tbody>
        {rows.map(({ path, node }) => (
          <tr key={path} className="border-t border-slate-100 align-top dark:border-slate-800">
            <td className="mono py-1 pr-3">{path}</td>
            <td className="mono py-1 pr-3 text-slate-500">
              {typeOf(node)}
              {node.default !== undefined && <span className="block">default {JSON.stringify(node.default)}</span>}
            </td>
            <td className="py-1">
              {node.description}
              {node.examples && <span className="mono block text-slate-500">e.g. {node.examples.map((example) => JSON.stringify(example)).join(", ")}</span>}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

// ---- Small inputs ------------------------------------------------------------------------------------------------

function Labeled({ label, hint, children, className }: { label: string; hint?: string; children: ReactNode; className?: string }) {
  return (
    <div className={cx("space-y-1 text-sm", className)}>
      <span className="font-medium">{label}</span>
      {children}
      {hint && <span className="block text-xs text-slate-500">{hint}</span>}
    </div>
  );
}

let listIds = 0;
/** A list of values as chips, with an input that adds a value on Enter or a comma (suggestions from `options`). */
function TagInput({ values, onChange, options = [], placeholder }: { values: string[]; onChange: (values: string[]) => void; options?: string[]; placeholder?: string }) {
  const [text, setText] = useState("");
  const id = useMemo(() => `tags-${++listIds}`, []);
  const add = (raw: string) => {
    const items = raw.split(",").map((item) => item.trim()).filter(Boolean);
    if (items.length) onChange([...new Set([...values, ...items])]);
    setText("");
  };
  return (
    <div className={cx(inputClass, "flex flex-wrap items-center gap-1")}>
      {values.map((value) => (
        <span key={value} className="mono flex items-center gap-1 rounded bg-slate-100 px-1.5 py-0.5 text-xs dark:bg-slate-800">
          {value}
          <button type="button" className="text-slate-500 hover:text-rose-600" aria-label={`Remove ${value}`} onClick={() => onChange(values.filter((item) => item !== value))}>
            ×
          </button>
        </span>
      ))}
      <input
        className="mono min-w-32 flex-1 bg-transparent text-xs outline-none"
        value={text}
        list={id}
        placeholder={values.length ? "" : placeholder}
        onChange={(e) => (e.target.value.endsWith(",") ? add(e.target.value) : setText(e.target.value))}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            add(text);
          } else if (e.key === "Backspace" && !text && values.length) onChange(values.slice(0, -1));
        }}
        onBlur={() => text && add(text)}
      />
      <datalist id={id}>
        {options.filter((option) => !values.includes(option)).map((option) => (
          <option key={option} value={option} />
        ))}
      </datalist>
    </div>
  );
}

function TierSelect({ value, onChange, empty }: { value: Tier | undefined; onChange: (tier: Tier | undefined) => void; empty?: string }) {
  return (
    <select className={inputClass} value={value ?? ""} onChange={(e) => onChange((e.target.value || undefined) as Tier | undefined)}>
      {empty && <option value="">{empty}</option>}
      {TIERS.map((tier) => (
        <option key={tier} value={tier}>
          {tier}
        </option>
      ))}
    </select>
  );
}

// ---- Tools: suggestions ------------------------------------------------------------------------------------------

const patternRegExp = (pattern: string) => new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\-]/g, "\\$&")).join(".*")}$`);

/** The tools of the upstreams (the names of the check are qualified: `<upstream>__<tool>`). */
function qualifiedTools(tools: Record<string, ToolInfo[]>, upstreams: string[]): (ToolInfo & { qualified: string })[] {
  return upstreams.flatMap((upstream) => (tools[upstream] ?? []).map((tool) => ({ ...tool, qualified: tool.name })));
}

/** Suggestions for tool patterns: each tool, and `<upstream>__*`. */
function toolOptions(tools: Record<string, ToolInfo[]>, upstreams: string[]): string[] {
  return [...upstreams.map((upstream) => `${upstream}__*`), ...qualifiedTools(tools, upstreams).map((tool) => tool.qualified)];
}

// ---- Templates ---------------------------------------------------------------------------------------------------

interface Template {
  label: string;
  hint: string;
  make: (upstreams: string[]) => RuleDraft;
}

const TEMPLATES: Template[] = [
  {
    label: "Everyone reads an upstream",
    hint: "All callers get the read tools of one upstream.",
    make: (upstreams) => ({ match: {}, upstreams: upstreams.slice(0, 1), maxTier: "read", denyTools: [] }),
  },
  {
    label: "An agent up to write",
    hint: "One agent identity gets read and write tools, never destructive ones. Change agent:my-agent.",
    make: (upstreams) => ({ match: { owner: "agent:my-agent" }, upstreams: upstreams.slice(0, 1), maxTier: "write", denyTools: [] }),
  },
  {
    label: "Limit GitHub to an owner",
    hint: "The agent can use GitHub only for one owner (organization or user). A tool with no owner argument is refused: narrow the tools if it must work.",
    make: (upstreams) => ({
      match: { owner: "agent:my-agent" },
      upstreams: [upstreams.find((name) => name.includes("github")) ?? upstreams[0] ?? "github"],
      maxTier: "write",
      denyTools: [],
      arguments: [{ tools: [`${upstreams.find((name) => name.includes("github")) ?? "github"}__*`], argument: "owner", allow: ["my-org"], deny: [], ignoreCase: true }],
    }),
  },
  {
    label: "Sand sandboxes only",
    hint: "The rule applies only to calls from Sand sandboxes (interface sand), not to direct connections.",
    make: (upstreams) => ({ match: { interface: "sand" }, upstreams: upstreams.slice(0, 1), maxTier: "read", denyTools: [] }),
  },
];

// ---- The rule form -----------------------------------------------------------------------------------------------

function Warnings({ items }: { items: { code: string; message: string }[] }) {
  if (!items.length) return null;
  return (
    <ul className="space-y-1">
      {items.map((item, index) => (
        <li key={index} className="rounded-md bg-amber-50 px-2 py-1 text-xs text-amber-900 dark:bg-amber-950 dark:text-amber-200">
          <span className="mono mr-1 text-amber-700 dark:text-amber-400">{item.code}</span>
          {item.message}
        </li>
      ))}
    </ul>
  );
}

function MatchEditor({ match, onChange, schema }: { match: Record<string, string>; onChange: (match: Record<string, string>) => void; schema: SchemaNode | null }) {
  const entries = Object.entries(match);
  const set = (rows: [string, string][]) => onChange(Object.fromEntries(rows));
  return (
    <Labeled label="Callers (match)" hint={help(schema, ["rules", "match"]) ?? "No row: everyone."}>
      <div className="space-y-1">
        {entries.map(([key, value], index) => (
          <div key={index} className="flex gap-1">
            <input
              className={cx(inputClass, "mono w-40 text-xs")}
              list="match-keys"
              value={key}
              placeholder="owner"
              onChange={(e) => set(entries.map((row, at) => (at === index ? [e.target.value, row[1]] : row)))}
            />
            <input
              className={cx(inputClass, "mono flex-1 text-xs")}
              value={value}
              placeholder={key === "owner" ? "agent:* or user:<object ID>" : key === "interface" ? "sand or direct" : "a value, or a prefix with *"}
              onChange={(e) => set(entries.map((row, at) => (at === index ? [row[0], e.target.value] : row)))}
            />
            <Button onClick={() => set(entries.filter((_, at) => at !== index))}>×</Button>
          </div>
        ))}
        <Button onClick={() => set([...entries, ["", ""]])}>Add a condition</Button>
        {entries.length === 0 && <span className="ml-2 text-xs text-slate-500">Everyone.</span>}
      </div>
    </Labeled>
  );
}

function FilterEditor({
  filter,
  onChange,
  onRemove,
  tools,
  upstreams,
  schema,
}: {
  filter: ArgumentFilter;
  onChange: (filter: ArgumentFilter) => void;
  onRemove: () => void;
  tools: Record<string, ToolInfo[]>;
  upstreams: string[];
  schema: SchemaNode | null;
}) {
  const path = (key: string) => help(schema, ["rules", "arguments", key]);
  const matched = useMemo(() => {
    const expressions = filter.tools.map(patternRegExp);
    return qualifiedTools(tools, upstreams).filter((tool) => expressions.some((expression) => expression.test(tool.qualified)));
  }, [filter.tools, tools, upstreams]);
  const argumentNames = useMemo(() => [...new Set(matched.flatMap((tool) => tool.arguments))].sort(), [matched]);
  const without = matched.filter((tool) => filter.argument && !tool.arguments.includes(filter.argument.split(".")[0]!));
  const id = useMemo(() => `args-${++listIds}`, []);
  return (
    <div className="space-y-2 rounded-md border border-slate-200 p-3 dark:border-slate-700">
      <div className="grid gap-2 sm:grid-cols-2">
        <Labeled label="Tools" hint={path("tools")}>
          <TagInput values={filter.tools} onChange={(next) => onChange({ ...filter, tools: next })} options={toolOptions(tools, upstreams)} placeholder="github__*" />
        </Labeled>
        <Labeled label="Argument" hint={path("argument")}>
          <input className={cx(inputClass, "mono text-xs")} list={id} value={filter.argument} placeholder="owner" onChange={(e) => onChange({ ...filter, argument: e.target.value.trim() })} />
          <datalist id={id}>
            {argumentNames.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
        </Labeled>
        <Labeled label="Allow only" hint={path("allow")}>
          <TagInput
            values={filter.allow ?? []}
            onChange={(next) => {
              const { allow: _, ...rest } = filter;
              onChange(next.length ? { ...rest, allow: next } : rest);
            }}
            placeholder="my-org, my-org-*"
          />
        </Labeled>
        <Labeled label="Block" hint={path("deny")}>
          <TagInput values={filter.deny ?? []} onChange={(next) => onChange({ ...filter, deny: next })} placeholder="secret-repo" />
        </Labeled>
      </div>
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <label className="flex items-center gap-1">
          <input type="checkbox" checked={filter.ignoreCase ?? false} onChange={(e) => onChange({ ...filter, ignoreCase: e.target.checked })} />
          Ignore case
        </label>
        <span className="text-xs text-slate-500">
          {matched.length ? `${matched.length} known tool${matched.length === 1 ? "" : "s"} match` : "No known tool matches (or the tools are not listed)."}
          {without.length > 0 && filter.allow && ` ${without.length} of them have no argument ${filter.argument}: calls of them are refused.`}
          {without.length > 0 && !filter.allow && ` ${without.length} of them have no argument ${filter.argument}: the block has no effect on them.`}
        </span>
        <span className="ml-auto">
          <Button kind="danger" onClick={onRemove}>
            Remove the filter
          </Button>
        </span>
      </div>
    </div>
  );
}

function RuleEditor({
  rule,
  index,
  count,
  onChange,
  onMove,
  onRemove,
  onCopy,
  upstreamNames,
  tools,
  schema,
  warnings,
}: {
  rule: RuleDraft;
  index: number;
  count: number;
  onChange: (rule: RuleDraft) => void;
  onMove: (by: number) => void;
  onRemove: () => void;
  onCopy: () => void;
  upstreamNames: string[];
  tools: Record<string, ToolInfo[]>;
  schema: SchemaNode | null;
  warnings: { code: string; message: string }[];
}) {
  const filters = rule.arguments ?? [];
  const setFilters = (next: ArgumentFilter[]) => {
    const { arguments: _, ...rest } = rule;
    onChange(next.length ? { ...rest, arguments: next } : rest);
  };
  return (
    <Card className="space-y-3">
      <header className="flex flex-wrap items-center gap-2">
        <h3 className="font-semibold">Rule {index + 1}</h3>
        <TierBadge tier={rule.maxTier} prefix="up to" />
        {filters.length > 0 && <Badge tone="sky">{filters.length} argument filter{filters.length === 1 ? "" : "s"}</Badge>}
        <span className="ml-auto flex gap-1">
          <Button disabled={index === 0} onClick={() => onMove(-1)}>
            ↑
          </Button>
          <Button disabled={index === count - 1} onClick={() => onMove(1)}>
            ↓
          </Button>
          <Button onClick={onCopy}>Copy</Button>
          <Button kind="danger" onClick={onRemove}>
            Remove
          </Button>
        </span>
      </header>
      <Warnings items={warnings} />
      <MatchEditor match={rule.match} onChange={(match) => onChange({ ...rule, match })} schema={schema} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Labeled label="Upstreams" hint={help(schema, ["rules", "upstreams"])}>
          <div className="flex flex-wrap gap-3">
            {upstreamNames.map((name) => (
              <label key={name} className="flex items-center gap-1 text-sm">
                <input
                  type="checkbox"
                  checked={rule.upstreams.includes(name)}
                  onChange={(e) => onChange({ ...rule, upstreams: e.target.checked ? [...rule.upstreams, name] : rule.upstreams.filter((item) => item !== name) })}
                />
                <span className="mono">{name}</span>
              </label>
            ))}
            {rule.upstreams
              .filter((name) => !upstreamNames.includes(name))
              .map((name) => (
                <Badge key={name} tone="rose">
                  {name} (unknown)
                </Badge>
              ))}
          </div>
        </Labeled>
        <Labeled label="Highest tier" hint={help(schema, ["rules", "maxTier"])}>
          <TierSelect value={rule.maxTier} onChange={(tier) => onChange({ ...rule, maxTier: tier ?? "read" })} />
        </Labeled>
      </div>
      <Labeled label="Tools left out (denyTools)" hint={help(schema, ["rules", "denyTools"])}>
        <TagInput values={rule.denyTools} onChange={(denyTools) => onChange({ ...rule, denyTools })} options={toolOptions(tools, rule.upstreams)} placeholder="github__delete_*" />
      </Labeled>
      <Labeled label="Argument filters" hint={help(schema, ["rules", "arguments"])}>
        <div className="space-y-2">
          {filters.map((filter, at) => (
            <FilterEditor
              key={at}
              filter={filter}
              tools={tools}
              upstreams={rule.upstreams}
              schema={schema}
              onChange={(next) => setFilters(filters.map((item, i) => (i === at ? next : item)))}
              onRemove={() => setFilters(filters.filter((_, i) => i !== at))}
            />
          ))}
          <Button onClick={() => setFilters([...filters, { tools: rule.upstreams.slice(0, 1).map((name) => `${name}__*`), argument: "", allow: [], deny: [], ignoreCase: false }])}>
            Add an argument filter
          </Button>
        </div>
      </Labeled>
    </Card>
  );
}

function ProfilesEditor({
  profiles,
  onChange,
  upstreamNames,
  schema,
  warnings,
}: {
  profiles: Record<string, ProfileDraft>;
  onChange: (profiles: Record<string, ProfileDraft>) => void;
  upstreamNames: string[];
  schema: SchemaNode | null;
  warnings: { profile?: string; code: string; message: string }[];
}) {
  const entries = Object.entries(profiles);
  const set = (rows: [string, ProfileDraft][]) => onChange(Object.fromEntries(rows));
  return (
    <Card className="space-y-3">
      <header>
        <h3 className="font-semibold">Profiles</h3>
        <p className="text-xs text-slate-500">{help(schema, ["profiles"]) ?? "A profile narrows what the rules grant."} The address is /mcp/&lt;name&gt;.</p>
      </header>
      {entries.map(([name, profile], index) => (
        <div key={index} className="space-y-2 rounded-md border border-slate-200 p-3 dark:border-slate-700">
          <Warnings items={warnings.filter((warning) => warning.profile === name)} />
          <div className="grid gap-2 sm:grid-cols-3">
            <Labeled label="Name" hint="Lower case letters, digits and -.">
              <input className={cx(inputClass, "mono text-xs")} value={name} onChange={(e) => set(entries.map((row, at) => (at === index ? [e.target.value.trim(), row[1]] : row)))} />
            </Labeled>
            <Labeled label="Upstreams" hint={help(schema, ["profiles", "upstreams"])} className="sm:col-span-2">
              <div className="flex flex-wrap gap-3">
                <label className="flex items-center gap-1 text-sm">
                  <input
                    type="checkbox"
                    checked={profile.upstreams === undefined}
                    onChange={(e) => {
                      const { upstreams: _, ...rest } = profile;
                      set(entries.map((row, at) => (at === index ? [row[0], e.target.checked ? rest : { ...rest, upstreams: [] }] : row)));
                    }}
                  />
                  all
                </label>
                {profile.upstreams !== undefined &&
                  upstreamNames.map((upstream) => (
                    <label key={upstream} className="flex items-center gap-1 text-sm">
                      <input
                        type="checkbox"
                        checked={profile.upstreams!.includes(upstream)}
                        onChange={(e) => {
                          const upstreams = e.target.checked ? [...profile.upstreams!, upstream] : profile.upstreams!.filter((item) => item !== upstream);
                          set(entries.map((row, at) => (at === index ? [row[0], { ...profile, upstreams }] : row)));
                        }}
                      />
                      <span className="mono">{upstream}</span>
                    </label>
                  ))}
              </div>
            </Labeled>
            <Labeled label="Highest tier" hint={help(schema, ["profiles", "maxTier"])}>
              <TierSelect
                value={profile.maxTier}
                empty="the tier of the rules"
                onChange={(tier) => {
                  const { maxTier: _, ...rest } = profile;
                  set(entries.map((row, at) => (at === index ? [row[0], tier ? { ...rest, maxTier: tier } : rest] : row)));
                }}
              />
            </Labeled>
          </div>
          <Button kind="danger" onClick={() => set(entries.filter((_, at) => at !== index))}>
            Remove the profile
          </Button>
        </div>
      ))}
      <Button onClick={() => set([...entries, [`profile-${entries.length + 1}`, { maxTier: "read" }]])}>Add a profile</Button>
    </Card>
  );
}

// ---- The preview of a change -------------------------------------------------------------------------------------

function Preview({ result }: { result: CheckResult }) {
  const callers = result.preview.filter((item) => item.changes.length > 0);
  if (!callers.length) return <p className="text-sm text-slate-500">No known caller gets a different access.</p>;
  const tierText = (tier: Tier | null) => tier ?? "none";
  return (
    <ul className="space-y-2">
      {callers.map(({ caller, changes }, index) => (
        <li key={index} className="text-sm">
          <span className="mono font-medium">{caller.owner}</span>
          <span className="text-slate-500">
            {" "}
            ({caller.interface}
            {caller.profile ? `, profile ${caller.profile}` : ""}
            {Object.entries(caller.attributes)
              .filter(([key]) => key !== "owner" && key !== "interface")
              .map(([key, value]) => `, ${key}=${value}`)
              .join("")}
            )
          </span>
          <ul className="mt-1 ml-4 list-disc space-y-0.5 text-xs">
            {changes.map((change, at) => (
              <li key={at}>
                <span className="mono">{change.tool ? `${change.upstream}__${change.tool}` : change.upstream}</span>:{" "}
                {change.before !== change.after && (
                  <span className={change.after === null || (change.before && TIERS.indexOf(change.after) < TIERS.indexOf(change.before)) ? "text-rose-700 dark:text-rose-300" : "text-emerald-700 dark:text-emerald-300"}>
                    {tierText(change.before)} → {tierText(change.after)}
                  </span>
                )}
                {change.filters && (
                  <span className="text-sky-700 dark:text-sky-300">
                    {change.before !== change.after && "; "}limits {change.filters.before.join("; ") || "none"} → {change.filters.after.join("; ") || "none"}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </li>
      ))}
    </ul>
  );
}

// ---- The editor --------------------------------------------------------------------------------------------------

export function RulesEditor({
  admin,
  config,
  version,
  onSaved,
}: {
  admin: AdminApi;
  config: Config;
  version: Version | null;
  onSaved: (next: { config: Config; version: Version }) => void;
}) {
  const [draft, setDraft] = useState<Draft>(() => clone({ rules: config.rules, profiles: config.profiles }));
  const [mode, setMode] = useState<"form" | "json">("form");
  const [jsonText, setJsonText] = useState("");
  const [jsonError, setJsonError] = useState<string | null>(null);
  const [schema, setSchema] = useState<SchemaNode | null>(null);
  const [tools, setTools] = useState<Record<string, ToolInfo[]>>({});
  const [check, setCheck] = useState<{ key: string; result: CheckResult } | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [showReference, setShowReference] = useState(false);
  const upstreamNames = config.upstreams.map((upstream) => upstream.name);

  // A new saved version (also from another tab) starts the draft again.
  useEffect(() => {
    setDraft(clone({ rules: config.rules, profiles: config.profiles }));
    setCheck(null);
  }, [version?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    admin
      .schema()
      .then((value) => setSchema(value as SchemaNode))
      .catch(() => setSchema(null));
  }, [admin]);

  const full = (value: Draft): Config => ({ ...config, rules: value.rules, profiles: value.profiles });
  const key = JSON.stringify(draft);
  const dirty = key !== JSON.stringify({ rules: config.rules, profiles: config.profiles });

  // The check runs a short time after each change: the warnings and the preview follow the draft.
  const run = useRef(0);
  useEffect(() => {
    const number = ++run.current;
    setChecking(true);
    const timer = setTimeout(() => {
      admin
        .check(full(draft))
        .then((result) => {
          if (number !== run.current) return;
          setCheck({ key, result });
          if (result.tools) setTools((before) => ({ ...before, ...result.tools }));
        })
        .catch((e) => number === run.current && setError(errorOf(e)))
        .finally(() => number === run.current && setChecking(false));
    }, 600);
    return () => clearTimeout(timer);
  }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

  const result = check?.key === key ? check.result : null;
  const ruleWarnings = (index: number) => result?.warnings.filter((warning) => warning.rule === index) ?? [];
  const otherWarnings = result?.warnings.filter((warning) => warning.rule === null && !warning.profile) ?? [];

  const update = (next: Draft) => {
    setSaved(false);
    setError(null);
    setDraft(next);
  };
  const setRule = (index: number, rule: RuleDraft) => update({ ...draft, rules: draft.rules.map((item, at) => (at === index ? rule : item)) });

  const toJson = () => {
    setJsonText(JSON.stringify(draft, null, 2));
    setJsonError(null);
    setMode("json");
  };
  const fromJson = (): Draft | null => {
    try {
      const parsed = JSON.parse(jsonText) as Json;
      if (!Array.isArray(parsed.rules)) throw new Error("The JSON needs a list rules.");
      return { rules: parsed.rules as RuleDraft[], profiles: (parsed.profiles ?? {}) as Record<string, ProfileDraft> };
    } catch (e) {
      setJsonError(e instanceof SyntaxError ? "This is not JSON." : errorOf(e));
      return null;
    }
  };

  const save = async () => {
    let value = draft;
    if (mode === "json") {
      const parsed = fromJson();
      if (!parsed) return;
      value = parsed;
    }
    setError(null);
    try {
      onSaved(await admin.saveConfig(full(value), version?.id));
      setSaved(true);
    } catch (e) {
      setError(errorOf(e));
    }
  };

  const canSave = mode === "json" || (dirty && result?.valid === true);
  return (
    <div className="space-y-3">
      <p className="text-sm text-slate-600 dark:text-slate-400">
        A caller gets the union of the rules whose callers it matches. A rule opens upstreams up to a tier; <span className="mono">denyTools</span> and the argument filters limit that rule
        only. A profile narrows what the rules grant. The checks and the preview below follow each change; nothing is served before you save.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex rounded-md border border-slate-300 text-sm dark:border-slate-700">
          <button type="button" className={cx("px-3 py-1", mode === "form" && "bg-slate-100 font-medium dark:bg-slate-800")} onClick={() => {
            if (mode === "form") return;
            const parsed = fromJson();
            if (parsed) {
              update(parsed);
              setMode("form");
            }
          }}>
            Form
          </button>
          <button type="button" className={cx("px-3 py-1", mode === "json" && "bg-slate-100 font-medium dark:bg-slate-800")} onClick={() => mode === "form" && toJson()}>
            JSON
          </button>
        </div>
        <Button onClick={() => setShowReference(!showReference)}>{showReference ? "Hide" : "Show"} the field reference</Button>
        {mode === "form" && (
          <select
            className={cx(inputClass, "w-auto")}
            value=""
            onChange={(e) => {
              const template = TEMPLATES[Number(e.target.value)];
              if (template) update({ ...draft, rules: [...draft.rules, template.make(upstreamNames)] });
            }}
          >
            <option value="">Add a rule from a template…</option>
            {TEMPLATES.map((template, index) => (
              <option key={index} value={index} title={template.hint}>
                {template.label}
              </option>
            ))}
          </select>
        )}
      </div>
      {showReference && schema && (
        <Card>
          <Reference schema={schema} />
          <p className="mt-2 text-xs text-slate-500">
            Patterns (match, tools, allow, deny): an exact value, or a prefix followed by <span className="mono">*</span>. A value of an argument is a text or a number, or a list of
            them (each item is checked). A filter with allow refuses a call with no value. A value that is an object is always refused.
          </p>
        </Card>
      )}
      {mode === "form" && (
        <>
          <ul className="space-y-1 text-xs text-slate-500">
            {TEMPLATES.map((template) => (
              <li key={template.label}>
                <span className="font-medium">{template.label}:</span> {template.hint}
              </li>
            ))}
          </ul>
          <datalist id="match-keys">
            {MATCH_KEYS.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
          {draft.rules.map((rule, index) => (
            <RuleEditor
              key={index}
              rule={rule}
              index={index}
              count={draft.rules.length}
              upstreamNames={upstreamNames}
              tools={tools}
              schema={schema}
              warnings={ruleWarnings(index)}
              onChange={(next) => setRule(index, next)}
              onMove={(by) => {
                const rules = [...draft.rules];
                const [moved] = rules.splice(index, 1);
                rules.splice(index + by, 0, moved!);
                update({ ...draft, rules });
              }}
              onCopy={() => update({ ...draft, rules: [...draft.rules.slice(0, index + 1), clone(rule), ...draft.rules.slice(index + 1)] })}
              onRemove={() => update({ ...draft, rules: draft.rules.filter((_, at) => at !== index) })}
            />
          ))}
          <Button onClick={() => update({ ...draft, rules: [...draft.rules, { match: {}, upstreams: upstreamNames.slice(0, 1), maxTier: "read", denyTools: [] }] })}>Add an empty rule</Button>
          <ProfilesEditor
            profiles={draft.profiles}
            onChange={(profiles) => update({ ...draft, profiles })}
            upstreamNames={upstreamNames}
            schema={schema}
            warnings={result?.warnings.filter((warning) => warning.profile) ?? []}
          />
        </>
      )}
      {mode === "json" && (
        <div className="space-y-2">
          <textarea className={cx(inputClass, "mono h-96 text-xs")} spellCheck={false} value={jsonText} onChange={(e) => setJsonText(e.target.value)} />
          {jsonError && <ErrorNote>{jsonError}</ErrorNote>}
          <Button
            onClick={() => {
              const parsed = fromJson();
              if (parsed) {
                setJsonError(null);
                update(parsed);
              }
            }}
          >
            Check the JSON
          </Button>
        </div>
      )}
      <Card className="space-y-3">
        <header className="flex flex-wrap items-center gap-2">
          <h3 className="font-semibold">Check and save</h3>
          {checking && <Badge>checking…</Badge>}
          {result && !checking && (result.valid ? <Badge tone="emerald">valid</Badge> : <Badge tone="rose">not valid</Badge>)}
          {result && result.warnings.length > 0 && <Badge tone="amber">{result.warnings.length} warning{result.warnings.length === 1 ? "" : "s"}</Badge>}
          {!dirty && <span className="text-xs text-slate-500">No change.</span>}
        </header>
        {result?.error && <ErrorNote>{result.error}</ErrorNote>}
        {mode === "json" && result && result.warnings.length > 0 && <Warnings items={result.warnings} />}
        {mode === "form" && <Warnings items={otherWarnings} />}
        {result && result.toolErrors.length > 0 && (
          <p className="text-xs text-slate-500">
            Not checked against the tools of: {result.toolErrors.map((item) => `${item.upstream} (${item.error})`).join("; ")}.
          </p>
        )}
        {result?.valid && dirty && (
          <div>
            <h4 className="mb-1 text-sm font-medium">What changes for the known callers</h4>
            <Preview result={result} />
          </div>
        )}
        {error && <ErrorNote>{error}</ErrorNote>}
        {saved && <p className="rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200">Saved, and served now.</p>}
        <div className="flex gap-2">
          <Button kind="primary" disabled={!canSave || checking} onClick={() => void save()}>
            {result && result.warnings.length > 0 ? "Save with the warnings" : "Save"}
          </Button>
          <Button disabled={!dirty} onClick={() => update(clone({ rules: config.rules, profiles: config.profiles }))}>
            Undo all changes
          </Button>
        </div>
      </Card>
    </div>
  );
}
