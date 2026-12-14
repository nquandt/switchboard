// The tools page: each upstream the policy opens for the person, why, and its tools; try a tool.
import { useEffect, useState } from "react";
import type { Api, JsonSchema, Rule, Tool, ToolResult, UpstreamView } from "./api.ts";
import { Badge, Button, Card, Empty, ErrorNote, TierBadge, cx, inputClass } from "./ui.tsx";

function ruleText(rule: Rule): string {
  const match = Object.entries(rule.match);
  const who = match.length === 0 ? "everyone" : match.map(([key, value]) => `${key} = ${value}`).join(", ");
  return `rule ${rule.index + 1}: ${who}, up to ${rule.maxTier}`;
}

export function ToolsPage({ api, profiles, onConnect }: { api: Api; profiles: string[]; onConnect: (upstream: string) => void }) {
  const [profile, setProfile] = useState<string | null>(null);
  const [views, setViews] = useState<UpstreamView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => {
    setViews(null);
    setError(null);
    api.tools(profile).then(setViews, (e: Error) => setError(e.message));
  }, [api, profile]);

  const needle = filter.trim().toLowerCase();
  const matches = (tool: Tool) => !needle || tool.name.toLowerCase().includes(needle) || (tool.description ?? "").toLowerCase().includes(needle);

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-3">
        <input className={cx(inputClass, "max-w-xs")} placeholder="Filter tools" value={filter} onChange={(e) => setFilter(e.target.value)} />
        <label className="flex items-center gap-2 text-sm">
          Profile
          <select className={cx(inputClass, "w-auto")} value={profile ?? ""} onChange={(e) => setProfile(e.target.value || null)}>
            <option value="">none (/mcp)</option>
            {profiles.map((name) => (
              <option key={name} value={name}>
                {name} (/mcp/{name})
              </option>
            ))}
          </select>
        </label>
      </div>
      {error && <ErrorNote>{error}</ErrorNote>}
      {views === null && !error && <Empty>Loading the tools…</Empty>}
      {views?.length === 0 && <Empty>No rule opens an upstream for you{profile ? ` with the profile ${profile}` : ""}. Ask an admin.</Empty>}
      {views?.map((view) => (
        <Card key={view.upstream}>
          <header className="flex flex-wrap items-center gap-2">
            <h2 className="text-base font-semibold">{view.upstream}</h2>
            <TierBadge tier={view.grant.tier} prefix="up to" />
            {view.status === "ok" && <Badge tone="emerald">{view.tools.length} {view.tools.length === 1 ? "tool" : "tools"}</Badge>}
            {view.status === "credential_missing" && <Badge tone="amber">not connected</Badge>}
            {view.status === "upstream_error" && <Badge tone="rose">unavailable</Badge>}
            <span className="ml-auto" />
            {view.status === "credential_missing" && (view.credential === "oauth" || view.credential === "per-user" || view.credential === "entra") && (
              <Button kind="primary" onClick={() => onConnect(view.upstream)}>
                Connect
              </Button>
            )}
          </header>
          <p className="mt-1 text-xs text-slate-500" title="Why you can see this upstream">
            Why: {view.grant.rules.map(ruleText).join("; ")}
            {view.grant.cappedBy && `; the profile ${view.grant.cappedBy} lowers it to ${view.grant.tier}`}
          </p>
          {view.status === "upstream_error" && <p className="mt-2 text-sm text-rose-700 dark:text-rose-300">{view.error}</p>}
          {view.status === "ok" && view.tools.length === 0 && view.denied.length === 0 && (
            <p className="mt-2 text-sm text-slate-500">
              No tool of this upstream is in the tiers that your rules allow (up to {view.grant.tier}). A tool with no annotations counts as destructive; an admin can give
              it a tier (tiers of the upstream).
            </p>
          )}
          {view.status === "credential_missing" &&
            (view.credential === "oauth" || view.credential === "per-user" || view.credential === "entra") &&
            view.error &&
            view.error !== `no credential for ${view.upstream}; connect it in switchboard first` && <p className="mt-2 text-sm text-slate-500">{view.error}</p>}
          {view.status === "credential_missing" && (view.credential === "static" || view.credential === "github-app" || view.credential === "managed-identity" || view.credential === null) && (
            <p className="mt-2 text-sm text-slate-500">
              {view.credential === null ? "This upstream has no credential for you. Ask an admin." : view.error ?? "The shared credential of this upstream is not set. Ask an admin."}
            </p>
          )}
          <ul className="mt-3 divide-y divide-slate-100 dark:divide-slate-800">
            {view.tools.filter(matches).map((tool) => (
              <li key={tool.name} className="py-2">
                <button type="button" className="flex w-full items-start gap-2 text-left" onClick={() => setOpen(open === tool.name ? null : tool.name)}>
                  <span className="mono text-sm font-medium">{tool.name}</span>
                  <TierBadge tier={tool.tier} />
                  <span className="line-clamp-1 flex-1 text-sm text-slate-500">{tool.description}</span>
                  <span className="text-xs text-slate-400">{open === tool.name ? "close" : "try"}</span>
                </button>
                {open === tool.name && <TryTool api={api} tool={tool} profile={profile} />}
              </li>
            ))}
          </ul>
          {view.denied.length > 0 && (
            <p className="mt-2 text-xs text-slate-500" title="denyTools of these rules">
              Not open to you: {view.denied.map((tool) => `${tool.name} (rule ${tool.rules.map((index) => index + 1).join(", ")})`).join(", ")}
            </p>
          )}
        </Card>
      ))}
    </div>
  );
}

type FieldKind = "string" | "number" | "integer" | "boolean" | "enum" | "json";

function kindOf(schema: JsonSchema): FieldKind {
  if (schema.enum) return "enum";
  const type = Array.isArray(schema.type) ? schema.type.find((t) => t !== "null") : schema.type;
  if (type === "string" || type === "number" || type === "integer" || type === "boolean") return type;
  return "json";
}

/** The form values as text, then the arguments for the call. */
function toArguments(schema: JsonSchema, values: Record<string, string>): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const [name, field] of Object.entries(schema.properties ?? {})) {
    const raw = values[name] ?? "";
    if (raw === "") continue;
    switch (kindOf(field)) {
      case "number":
      case "integer": {
        const value = Number(raw);
        if (!Number.isFinite(value)) throw new Error(`${name} must be a number`);
        args[name] = value;
        break;
      }
      case "boolean":
        args[name] = raw === "true";
        break;
      case "enum":
        args[name] = field.enum?.find((option) => String(option) === raw) ?? raw;
        break;
      case "json":
        try {
          args[name] = JSON.parse(raw);
        } catch {
          throw new Error(`${name} must be JSON`);
        }
        break;
      default:
        args[name] = raw;
    }
  }
  for (const name of schema.required ?? []) if (!(name in args)) throw new Error(`${name} is required`);
  return args;
}

function TryTool({ api, tool, profile }: { api: Api; tool: Tool; profile: string | null }) {
  const properties = Object.entries(tool.inputSchema.properties ?? {});
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(properties.map(([name, field]) => [name, field.default === undefined ? "" : typeof field.default === "string" ? field.default : JSON.stringify(field.default)])),
  );
  const [raw, setRaw] = useState(false);
  const [rawText, setRawText] = useState("{}");
  const [result, setResult] = useState<ToolResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const run = async () => {
    setError(null);
    setResult(null);
    let args: Record<string, unknown>;
    try {
      args = raw ? (JSON.parse(rawText) as Record<string, unknown>) : toArguments(tool.inputSchema, values);
    } catch (e) {
      setError((e as Error).message);
      return;
    }
    if (tool.tier !== "read" && !confirm(`${tool.name} is a ${tool.tier} tool: it can change things in ${tool.name.split("__")[0]}. Call it?`)) return;
    setBusy(true);
    try {
      setResult(await api.call(tool.name, args, profile));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-3 space-y-3 rounded-md bg-slate-50 p-3 dark:bg-slate-950">
      {tool.description && <p className="text-sm whitespace-pre-wrap text-slate-600 dark:text-slate-400">{tool.description}</p>}
      <form
        className="space-y-2"
        onSubmit={(e) => {
          e.preventDefault();
          void run();
        }}
      >
        {raw ? (
          <textarea className={cx(inputClass, "mono h-32")} value={rawText} onChange={(e) => setRawText(e.target.value)} aria-label="Arguments as JSON" />
        ) : properties.length === 0 ? (
          <p className="text-sm text-slate-500">This tool takes no arguments.</p>
        ) : (
          properties.map(([name, field]) => {
            const kind = kindOf(field);
            const required = tool.inputSchema.required?.includes(name);
            const set = (value: string) => setValues({ ...values, [name]: value });
            return (
              <label key={name} className="block text-sm">
                <span className="mono font-medium">{name}</span>
                {required && <span className="text-rose-600"> *</span>}
                <span className="ml-2 text-xs text-slate-500">{kind === "json" ? "JSON" : kind}</span>
                {field.description && <span className="block text-xs text-slate-500">{field.description}</span>}
                {kind === "boolean" ? (
                  <select className={inputClass} value={values[name] ?? ""} onChange={(e) => set(e.target.value)}>
                    <option value="">(not set)</option>
                    <option value="true">true</option>
                    <option value="false">false</option>
                  </select>
                ) : kind === "enum" ? (
                  <select className={inputClass} value={values[name] ?? ""} onChange={(e) => set(e.target.value)}>
                    <option value="">(not set)</option>
                    {field.enum?.map((option) => (
                      <option key={String(option)} value={String(option)}>
                        {String(option)}
                      </option>
                    ))}
                  </select>
                ) : kind === "json" ? (
                  <textarea className={cx(inputClass, "mono h-20")} value={values[name] ?? ""} onChange={(e) => set(e.target.value)} />
                ) : (
                  <input className={inputClass} inputMode={kind === "string" ? "text" : "decimal"} value={values[name] ?? ""} onChange={(e) => set(e.target.value)} />
                )}
              </label>
            );
          })
        )}
        <div className="flex items-center gap-2">
          <Button type="submit" kind={tool.tier === "read" ? "primary" : "danger"} disabled={busy}>
            {busy ? "Calling…" : "Call"}
          </Button>
          <button
            type="button"
            className="text-xs text-slate-500 underline"
            onClick={() => {
              if (!raw) {
                try {
                  setRawText(JSON.stringify(toArguments({ ...tool.inputSchema, required: [] }, values), null, 2));
                } catch {
                  /* keep the text */
                }
              }
              setRaw(!raw);
            }}
          >
            {raw ? "Use the form" : "Edit as JSON"}
          </button>
        </div>
      </form>
      {error && <ErrorNote>{error}</ErrorNote>}
      {result && <ResultView result={result} />}
    </div>
  );
}

function ResultView({ result }: { result: ToolResult }) {
  const code = result.isError && typeof result.structuredContent?.code === "string" ? result.structuredContent.code : null;
  return (
    <div className={cx("space-y-2 rounded-md border p-3", result.isError ? "border-rose-300 dark:border-rose-800" : "border-emerald-300 dark:border-emerald-800")}>
      <p className="text-xs font-medium">{result.isError ? `Error${code ? ` (${code})` : ""}` : "Result"}</p>
      {result.content?.map((item, index) =>
        item.type === "text" ? (
          <pre key={index} className="max-h-96 overflow-auto text-xs whitespace-pre-wrap">
            {(item as { text: string }).text}
          </pre>
        ) : (
          <pre key={index} className="max-h-48 overflow-auto text-xs text-slate-500">
            {item.type}: {JSON.stringify(item).slice(0, 500)}
          </pre>
        ),
      )}
      {result.structuredContent && !code && (
        <details>
          <summary className="cursor-pointer text-xs text-slate-500">Structured content</summary>
          <pre className="max-h-96 overflow-auto text-xs">{JSON.stringify(result.structuredContent, null, 2)}</pre>
        </details>
      )}
    </div>
  );
}
