// The admin area (app role Switchboard.Admin): upstreams and presets, rules and profiles, the credentials of agent
// identities, the simulator, the audit, and the change log of the configuration.
import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { AdminApi, type AdminInfo, type Api, type AuditFilter, type CallDecision, type Config, type HistoryItem, type Json, type KeyCatalog, type OwnerConnections, type PresetField, type PresetInfo, type SecretCatalog, type TestResult, type Tier, type UpstreamView, type Version } from "./api.ts";
import { Markdown, fillSetup } from "./markdown.tsx";
import { RulesEditor } from "./rules.tsx";
import { Badge, Button, Card, Empty, ErrorNote, TierBadge, cx, inputClass } from "./ui.tsx";

const SECTIONS = [
  { id: "upstreams", label: "Upstreams" },
  { id: "rules", label: "Rules" },
  { id: "agents", label: "Agent identities" },
  { id: "simulate", label: "Simulator" },
  { id: "audit", label: "Audit" },
  { id: "secrets", label: "Secrets and keys" },
  { id: "changes", label: "Changes" },
] as const;
type Section = (typeof SECTIONS)[number]["id"];

/** `#/admin/<section>/<rest>`. */
export function adminRoute(hash: string): { section: Section; rest: string } {
  const parts = hash.replace(/^#\/?/, "").split("/");
  const section = SECTIONS.find((item) => item.id === parts[1])?.id ?? "upstreams";
  return { section, rest: decodeURIComponent(parts.slice(2).join("/")) };
}

const errorOf = (e: unknown) => (e instanceof Error ? e.message : String(e));
const pretty = (value: unknown) => JSON.stringify(value, null, 2);

/** The admin state that every section shares: the configuration and its version. */
function useAdmin(api: Api) {
  const admin = useMemo(() => new AdminApi(api), [api]);
  const [info, setInfo] = useState<AdminInfo | null>(null);
  const [config, setConfig] = useState<Config | null>(null);
  const [version, setVersion] = useState<Version | null>(null);
  const [secretCatalog, setSecretCatalog] = useState<SecretCatalog | null>(null);
  const [keyCatalog, setKeyCatalog] = useState<KeyCatalog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      const [about, current, secrets, keys] = await Promise.all([admin.info(), admin.config(), admin.secrets(), admin.keys()]);
      setSecretCatalog(secrets);
      setKeyCatalog(keys);
      setInfo(about);
      setConfig(current.config);
      setVersion(current.version);
    } catch (e) {
      setError(errorOf(e));
    }
  }, [admin]);
  /** Reloads the managed secrets and keys (their usedBy follows the configuration). */
  const reloadSecrets = useCallback(async () => {
    try {
      const [secrets, keys] = await Promise.all([admin.secrets(), admin.keys()]);
      setSecretCatalog(secrets);
      setKeyCatalog(keys);
    } catch (e) {
      setError(errorOf(e));
    }
  }, [admin]);
  useEffect(() => void reload(), [reload]);
  const saved = (next: { config: Config; version: Version }) => {
    setConfig(next.config);
    setVersion(next.version);
  };
  return { admin, info, config, version, secretCatalog, keyCatalog, error, reload, reloadSecrets, saved };
}

type Admin = ReturnType<typeof useAdmin>;

export function AdminPage({ api, route, connected }: { api: Api; route: { section: Section; rest: string }; connected: string | null }) {
  const state = useAdmin(api);
  return (
    <div className="space-y-4">
      <nav className="flex flex-wrap gap-1 border-b border-slate-200 pb-2 dark:border-slate-800">
        {SECTIONS.map((item) => (
          <a
            key={item.id}
            href={`#/admin/${item.id}`}
            className={cx(
              "rounded-md px-2.5 py-1 text-sm",
              route.section === item.id ? "bg-slate-100 font-medium dark:bg-slate-800" : "text-slate-600 hover:bg-slate-50 dark:text-slate-400 dark:hover:bg-slate-800",
            )}
          >
            {item.label}
          </a>
        ))}
        <span className="ml-auto self-center text-xs text-slate-500">
          {state.version && `version ${state.version.id}, ${state.version.actor}, ${new Date(state.version.createdAt).toLocaleString()}`}
        </span>
      </nav>
      {state.error && <ErrorNote>{state.error}</ErrorNote>}
      {!state.config || !state.info ? (
        !state.error && <Empty>Loading…</Empty>
      ) : (
        <>
          {route.section === "upstreams" && <UpstreamsSection state={state} />}
          {route.section === "rules" && <RulesSection state={state} />}
          {route.section === "agents" && <AgentsSection state={state} owner={route.rest} connected={connected} />}
          {route.section === "simulate" && <SimulateSection state={state} />}
          {route.section === "audit" && <AuditSection state={state} />}
          {route.section === "secrets" && <SecretsSection state={state} />}
          {route.section === "changes" && <ChangesSection state={state} />}
        </>
      )}
    </div>
  );
}

function Field({ label, help, children }: { label: string; help?: string; children: ReactNode }) {
  return (
    <label className="block space-y-1 text-sm">
      <span className="font-medium">{label}</span>
      {children}
      {help && <span className="block text-xs text-slate-500">{help}</span>}
    </label>
  );
}

/** A JSON editor: a text area, parsed on save. */
function JsonEditor({ value, onSave, onCancel, saveLabel = "Save" }: { value: unknown; onSave: (value: Json) => Promise<void>; onCancel?: () => void; saveLabel?: string }) {
  const [text, setText] = useState(() => pretty(value));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    setError(null);
    let parsed: Json;
    try {
      parsed = JSON.parse(text) as Json;
    } catch {
      setError("This is not JSON.");
      return;
    }
    setBusy(true);
    try {
      await onSave(parsed);
    } catch (e) {
      setError(errorOf(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="space-y-2">
      <textarea className={cx(inputClass, "mono h-80 text-xs")} spellCheck={false} value={text} onChange={(e) => setText(e.target.value)} />
      {error && <ErrorNote>{error}</ErrorNote>}
      <div className="flex gap-2">
        <Button kind="primary" disabled={busy} onClick={() => void save()}>
          {saveLabel}
        </Button>
        {onCancel && <Button onClick={onCancel}>Cancel</Button>}
      </div>
    </div>
  );
}

const CUSTOM = {
  name: "my-server",
  url: "https://mcp.example.com/mcp",
  credentials: [
    { owners: ["user:*"], kind: "per-user" },
    { owners: ["agent:*"], kind: "per-user" },
  ],
  tiers: {},
};

/** The managed secret or key name of a field: `<upstream>-<field key in kebab case>` (as src/presets.ts). */
function managedName(upstream: string, field: string): string {
  return `${upstream}-${field.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`)}`.toLowerCase();
}

/** What an admin typed in a `secret` or `key` field. Empty: keep what is there. */
interface StoredInput {
  /** A secret value, or the PEM of a key. */
  value?: string;
  /** A key field only: the URL of a key already in the vault. */
  url?: string;
}

const isStoredField = (field: PresetField) => field.type === "secret" || field.type === "key";

/** The value a `secret` or `key` field gives the preset: the managed name, or the key URL. Null: no input. */
function storedValue(field: PresetField, input: StoredInput | undefined, upstream: string, keys: KeyCatalog | null): string | null {
  if (field.type === "key" && input?.url?.trim()) return input.url.trim();
  if (!input?.value?.trim()) return null;
  if (field.type === "secret") return managedName(upstream, field.key);
  if (!keys?.keyUrlPrefix) throw new Error("keys need switchboard's Key Vault; give the URL of an existing key instead");
  return `${keys.keyUrlPrefix}${managedName(upstream, field.key)}`;
}

/**
 * Stores what was typed in the `secret` and `key` fields (PUT /api/admin/secrets or /api/admin/keys, named
 * `<upstream>-<field key in kebab case>`) and puts the names and key URLs in the upstream. Empty fields are left as
 * they are. The values never go into the configuration.
 */
async function storeFields(upstream: Json, fields: PresetField[], inputs: Record<string, StoredInput>, admin: AdminApi): Promise<Json> {
  const updated = structuredClone(upstream);
  const name = String(updated.name);
  const entries = Array.isArray(updated.credentials) ? updated.credentials.filter((entry): entry is Json => typeof entry === "object" && entry !== null && !Array.isArray(entry)) : [];
  for (const field of fields.filter(isStoredField)) {
    const input = inputs[field.key];
    let value: string | null = null;
    if (field.type === "key" && input?.url?.trim()) value = input.url.trim();
    else if (input?.value?.trim() && field.type === "secret") {
      value = managedName(name, field.key);
      await admin.setManagedSecret(value, input.value);
    } else if (input?.value?.trim() && field.type === "key") {
      value = (await admin.importKey(managedName(name, field.key), input.value)).keyUrl;
    }
    if (value === null) continue;
    for (const bind of field.binds ?? []) {
      for (const entry of entries.filter((item) => item.kind === bind.kind)) {
        entry[bind.property] = value;
        if (bind.property === "clientSecretName") delete entry.clientSecretEnv;
        if (bind.property === "secretName") delete entry.env;
      }
    }
  }
  return updated;
}

/** The input of a `secret` field (a password) or a `key` field (a .pem file, pasted PEM, or an existing key URL). */
function StoredField({ field, input, onChange, state, current, allowUrl = true }: { field: PresetField; input: StoredInput; onChange: (input: StoredInput) => void; state: Admin; current?: string | null; allowUrl?: boolean }) {
  if (field.type === "secret") {
    const configured = state.secretCatalog?.configured;
    return (
      <>
        <input
          className={inputClass}
          type="password"
          autoComplete="new-password"
          disabled={!configured}
          value={input.value ?? ""}
          placeholder={current ? "Leave empty to keep the current secret" : ""}
          onChange={(e) => onChange({ value: e.target.value })}
        />
        {!configured && <span className="block text-xs text-slate-500">Secrets are not configured.</span>}
      </>
    );
  }
  const vault = state.keyCatalog?.configured;
  return (
    <span className="block space-y-1">
      <input
        type="file"
        accept=".pem"
        disabled={!vault}
        className="block w-full text-xs"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (file) void file.text().then((text) => onChange({ value: text }));
        }}
      />
      <textarea
        className={cx(inputClass, "mono h-16 text-xs")}
        spellCheck={false}
        autoComplete="off"
        disabled={!vault}
        placeholder={vault ? "or paste the PEM (-----BEGIN RSA PRIVATE KEY----- ...)" : "Keys need switchboard's Key Vault."}
        value={input.value ?? ""}
        onChange={(e) => onChange({ value: e.target.value })}
      />
      {allowUrl && (
        <input
          className={cx(inputClass, "text-xs")}
          placeholder="or the URL of a key in switchboard's vault: https://<vault>.vault.azure.net/keys/<name>"
          value={input.url ?? ""}
          onChange={(e) => onChange({ url: e.target.value })}
        />
      )}
      {current && <span className="block text-xs text-slate-500">Now: <span className="mono">{current}</span>. Leave empty to keep it.</span>}
    </span>
  );
}

/** The setup steps of a preset, with the address of this switchboard. */
function SetupSteps({ preset }: { preset: PresetInfo }) {
  const base = location.origin;
  return (
    <ol className="space-y-3">
      {preset.setup.map((step, index) => (
        <li key={index} className="space-y-1">
          <h3 className="text-sm font-semibold">
            {index + 1}. {fillSetup(step.title, base)}
          </h3>
          <Markdown text={fillSetup(step.body, base)} className="text-slate-700 dark:text-slate-300" />
        </li>
      ))}
    </ol>
  );
}

function UpstreamsSection({ state }: { state: Admin }) {
  const { admin, config, version, info } = state;
  const [editing, setEditing] = useState<string | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  const [tests, setTests] = useState<Record<string, TestResult | string>>({});
  const [testOwner, setTestOwner] = useState("");
  const [storedInputs, setStoredInputs] = useState<Record<string, StoredInput>>({});
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);

  const test = async (name: string) => {
    setTests({ ...tests, [name]: "Testing…" });
    try {
      const result = await admin.test(name, testOwner || null);
      setTests((all) => ({ ...all, [name]: result }));
    } catch (e) {
      setTests((all) => ({ ...all, [name]: errorOf(e) }));
    }
  };
  const disconnectAll = async (name: string) => {
    if (
      !confirm(
        `Delete the stored connection of every owner (people, agent identities, services) for ${name}? Each owner must connect again. ` +
          "Switchboard does not revoke the tokens at the upstream: revoke them there too.",
      )
    )
      return;
    setError(null);
    setDone(null);
    try {
      const { deleted } = await admin.disconnectAll(name);
      setDone(`${name}: deleted ${deleted} connection${deleted === 1 ? "" : "s"}.`);
    } catch (e) {
      setError(errorOf(e));
    }
  };
  const remove = async (name: string) => {
    if (!confirm(`Remove ${name}, and the rules and profile entries that name it?`)) return;
    setError(null);
    try {
      state.saved(await admin.removeUpstream(name, version?.id));
    } catch (e) {
      setError(errorOf(e));
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">Add</span>
        {info!.presets.map((preset) => (
          <Button key={preset.name} onClick={() => setAdding(preset.name)}>
            {preset.title}
            {preset.preview && <span className="ml-1.5 text-xs font-normal text-amber-700 dark:text-amber-400">preview</span>}
          </Button>
        ))}
        <Button onClick={() => setAdding("custom")}>Custom server</Button>
        <label className="ml-auto flex items-center gap-2 text-xs text-slate-500">
          Test as
          <input className={cx(inputClass, "w-48 text-xs")} placeholder="yourself, or agent:<name>" value={testOwner} onChange={(e) => setTestOwner(e.target.value.trim())} />
        </label>
      </div>
      {error && <ErrorNote>{error}</ErrorNote>}
      {done && <p className="text-sm text-emerald-700 dark:text-emerald-300">{done}</p>}
      {adding && <AddUpstream state={state} preset={adding} onDone={() => setAdding(null)} />}
      {config!.upstreams.length === 0 && <Empty>No upstreams yet.</Empty>}
      {config!.upstreams.map((upstream) => {
        const result = tests[upstream.name];
        const preset = info!.presets.find((item) => item.name === upstream.preset);
        const storedFields = preset?.fields.filter(isStoredField) ?? [];
        return (
          <Card key={upstream.name}>
            <header className="flex flex-wrap items-center gap-2">
              <h2 className="font-semibold">{upstream.name}</h2>
              {upstream.preset && <Badge tone="sky">{upstream.preset}</Badge>}
              <span className="mono truncate text-xs text-slate-500">{upstream.url}</span>
              <span className="ml-auto" />
              <Button onClick={() => void test(upstream.name)}>Test</Button>
              <Button onClick={() => { setEditing(editing === upstream.name ? null : upstream.name); setStoredInputs({}); }}>Edit</Button>
              <Button kind="danger" onClick={() => void disconnectAll(upstream.name)}>
                Delete all connections
              </Button>
              <Button kind="danger" onClick={() => void remove(upstream.name)}>
                Remove
              </Button>
            </header>
            <ul className="mt-2 space-y-0.5 text-xs text-slate-600 dark:text-slate-400">
              {upstream.credentials.map((entry, index) => (
                <li key={index}>
                  <span className="mono">{entry.owners.join(", ")}</span>: {entry.kind}
                </li>
              ))}
              {upstream.callerHeaders && (
                <li title="The upstream gets these caller facts as x-switchboard-* headers. It must trust them only from switchboard.">
                  caller headers: {upstream.callerHeaders === true ? "owner, user, interface, profile" : upstream.callerHeaders.join(", ")}
                </li>
              )}
            </ul>
            {editing === upstream.name && (
              <div className="mt-3 space-y-3">
                {preset && (
                  <details className="rounded-md border border-slate-200 p-3 dark:border-slate-800">
                    <summary className="cursor-pointer text-sm font-medium">Setup steps</summary>
                    <div className="mt-2">
                      <SetupSteps preset={preset} />
                    </div>
                  </details>
                )}
                {storedFields.length > 0 && (
                  <div className="grid gap-3 sm:grid-cols-2">
                    {storedFields.map((field) => {
                      const bind = field.binds?.[0];
                      const credential = bind ? upstream.credentials.find((entry) => entry.kind === bind.kind) : undefined;
                      const current = bind && typeof credential?.[bind.property] === "string" ? (credential[bind.property] as string) : null;
                      const secret = field.type === "secret" && current ? state.secretCatalog?.secrets.find((item) => item.name === current) : null;
                      const help = field.type === "secret"
                        ? secret
                          ? `Set, updated ${secret.updatedAt ? new Date(secret.updatedAt).toLocaleString() : "at an unknown time"}. Leave empty to keep it.`
                          : typeof credential?.clientSecretEnv === "string"
                            ? "From an environment variable now. Leave empty to keep it."
                            : "No secret is set."
                        : field.help;
                      return (
                        <Field key={field.key} label={field.label} help={help}>
                          <StoredField
                            field={field}
                            state={state}
                            current={current}
                            input={storedInputs[field.key] ?? {}}
                            onChange={(input) => setStoredInputs({ ...storedInputs, [field.key]: input })}
                          />
                        </Field>
                      );
                    })}
                  </div>
                )}
                <JsonEditor
                  value={upstream}
                  onCancel={() => { setEditing(null); setStoredInputs({}); }}
                  onSave={async (value) => {
                    const updated = await storeFields(value, storedFields, storedInputs, admin);
                    state.saved(await admin.saveUpstream(updated, [], version?.id));
                    setEditing(null);
                    setStoredInputs({});
                    await state.reloadSecrets();
                  }}
                />
              </div>
            )}
            {typeof result === "string" && <p className="mt-2 text-sm text-slate-500">{result}</p>}
            {result && typeof result === "object" && <TestView result={result} />}
          </Card>
        );
      })}
    </div>
  );
}

function TestView({ result }: { result: TestResult }) {
  return (
    <div className="mt-3 space-y-2 border-t border-slate-100 pt-3 dark:border-slate-800">
      <p className="text-sm">
        As <span className="mono">{result.owner}</span> ({result.credential ?? "no credential"}):{" "}
        {result.status === "ok" ? <Badge tone="emerald">{result.tools.length} tools</Badge> : <Badge tone="rose">{result.status}</Badge>}
      </p>
      {result.error && <p className="text-sm text-rose-700 dark:text-rose-300">{result.error}</p>}
      <ul className="divide-y divide-slate-100 text-sm dark:divide-slate-800">
        {result.tools.map((tool) => (
          <li key={tool.name} className="flex items-center gap-2 py-1">
            <span className="mono">{tool.name}</span>
            <TierBadge tier={tool.tier} />
            <span className="text-xs text-slate-500">{tool.tierSource === "config" ? "set in the configuration" : "from the tool's annotations"}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

function AddUpstream({ state, preset, onDone }: { state: Admin; preset: string; onDone: () => void }) {
  const { admin, info, version } = state;
  const found = info!.presets.find((item) => item.name === preset);
  const [values, setValues] = useState<Record<string, string>>({});
  const [stored, setStored] = useState<Record<string, StoredInput>>({});
  const [draft, setDraft] = useState<{ upstream: Json; rules: Json[] } | null>(preset === "custom" ? { upstream: CUSTOM, rules: [] } : null);
  const [withRules, setWithRules] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const required = (field: PresetField) => {
    if (field.required) return true;
    if (!field.requiredWhen) return false;
    const other = found?.fields.find((item) => item.key === field.requiredWhen);
    return Boolean(values[field.requiredWhen]?.trim() || other?.default);
  };

  const preview = async () => {
    setError(null);
    try {
      const previewValues = { ...values };
      const upstreamName = values.name?.trim() || found?.fields.find((field) => field.key === "name")?.default || preset;
      for (const field of found?.fields.filter(isStoredField) ?? []) {
        const value = storedValue(field, stored[field.key], upstreamName, state.keyCatalog);
        if (value) previewValues[field.key] = value;
        else delete previewValues[field.key];
      }
      const rendered = await admin.preset(preset, previewValues);
      setDraft({ upstream: rendered.upstream as unknown as Json, rules: rendered.rules as unknown as Json[] });
    } catch (e) {
      setError(errorOf(e));
    }
  };

  return (
    <Card className="space-y-3 border-sky-300 dark:border-sky-800">
      <header className="flex items-center gap-2">
        <h2 className="font-semibold">{found ? `Add ${found.title}` : "Add a custom server"}</h2>
        {found?.preview && <Badge tone="amber">preview</Badge>}
        {found?.docs && (
          <a className="text-xs text-sky-700 underline dark:text-sky-400" href={found.docs} target="_blank" rel="noreferrer">
            docs
          </a>
        )}
        <span className="ml-auto" />
        <Button onClick={onDone}>Close</Button>
      </header>
      {found && <p className="text-sm text-slate-600 dark:text-slate-400">{found.description}</p>}
      {found && !draft && (
        <div className="grid gap-4 lg:grid-cols-2">
          <div className="space-y-3">
            {found.fields.map((field) => (
              <Field key={field.key} label={`${field.label}${required(field) ? " *" : ""}`} help={field.help}>
                {isStoredField(field) ? (
                  <StoredField field={field} state={state} input={stored[field.key] ?? {}} onChange={(input) => setStored({ ...stored, [field.key]: input })} />
                ) : (
                  <input
                    className={inputClass}
                    inputMode={field.type === "number" ? "numeric" : "text"}
                    placeholder={field.default ?? ""}
                    value={values[field.key] ?? ""}
                    onChange={(e) => setValues({ ...values, [field.key]: e.target.value })}
                  />
                )}
              </Field>
            ))}
            <Button kind="primary" onClick={() => void preview()}>
              Preview
            </Button>
          </div>
          <div className="rounded-md bg-slate-50 p-3 dark:bg-slate-950">
            <h3 className="mb-2 text-sm font-semibold">Setup</h3>
            <SetupSteps preset={found} />
          </div>
        </div>
      )}
      {error && <ErrorNote>{error}</ErrorNote>}
      {draft && (
        <>
          {draft.rules.length > 0 && (
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" checked={withRules} onChange={(e) => setWithRules(e.target.checked)} />
              Also add the {draft.rules.length} suggested rules (people up to write; agent identities read-mostly)
            </label>
          )}
          <p className="text-xs text-slate-500">
            The upstream as it will be saved. Edit anything; the gateway only sees this. Secrets and keys are stored when you save, never in this JSON.
          </p>
          <JsonEditor
            value={draft.upstream}
            saveLabel="Save the upstream"
            onCancel={found ? () => setDraft(null) : onDone}
            onSave={async (upstream) => {
              const updated = await storeFields(upstream, found?.fields ?? [], stored, admin);
              state.saved(await admin.saveUpstream(updated, withRules ? draft.rules : [], version?.id));
              await state.reloadSecrets();
              onDone();
            }}
          />
          {withRules && draft.rules.length > 0 && <pre className="mono overflow-x-auto rounded-md bg-slate-100 p-3 text-xs dark:bg-slate-800">{pretty(draft.rules)}</pre>}
        </>
      )}
    </Card>
  );
}

function RulesSection({ state }: { state: Admin }) {
  return <RulesEditor admin={state.admin} config={state.config!} version={state.version} onSaved={state.saved} />;
}

function AgentsSection({ state, owner, connected }: { state: Admin; owner: string; connected: string | null }) {
  const { admin, info } = state;
  const [typed, setTyped] = useState("");
  const [rows, setRows] = useState<OwnerConnections | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [secret, setSecret] = useState("");
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!owner) return setRows(null);
    try {
      setRows(await admin.connections(owner));
    } catch (e) {
      setError(errorOf(e));
    }
  }, [admin, owner]);
  useEffect(() => void load(), [load]);
  const act = async (work: () => Promise<void>) => {
    setError(null);
    try {
      await work();
      await load();
    } catch (e) {
      setError(errorOf(e));
    }
  };
  const open = (next: string) => (location.hash = `#/admin/agents/${encodeURIComponent(next)}`);

  return (
    <div className="space-y-3">
      <p className="text-sm text-slate-600 dark:text-slate-400">
        The service tokens and connections of agent identities and service owners: for upstreams whose credential entry for that owner is a token
        (per-user) or an OAuth sign-in. An agent identity's Entra token never comes from here: its runtime sends it.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {info!.identities.map((identity) => (
          <Button key={identity.owner} kind={identity.owner === owner ? "primary" : "secondary"} onClick={() => open(identity.owner)}>
            {identity.name}
          </Button>
        ))}
        <form
          className="flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (typed) open(typed.toLowerCase());
          }}
        >
          <input className={cx(inputClass, "w-56")} placeholder="agent:<name>" value={typed} onChange={(e) => setTyped(e.target.value.trim())} />
          <Button type="submit">Open</Button>
        </form>
      </div>
      {connected && owner && <p className="rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200">{connected} is connected for {owner}.</p>}
      {error && <ErrorNote>{error}</ErrorNote>}
      {!owner && <Empty>Pick an agent identity.</Empty>}
      {rows && rows.connections.length === 0 && <Empty>No upstream keeps a credential for {rows.owner}.</Empty>}
      <div className="grid gap-3 sm:grid-cols-2">
        {rows?.connections.map((row) => (
          <Card key={row.upstream}>
            <div className="flex items-center gap-2">
              <h2 className="font-semibold">{row.upstream}</h2>
              <Badge>{row.connect === "secret" ? "token" : "sign-in"}</Badge>
              {row.connected ? <Badge tone="emerald">set</Badge> : <Badge tone="amber">not set</Badge>}
            </div>
            {row.updatedAt && <p className="mt-1 text-xs text-slate-500">Changed {new Date(row.updatedAt).toLocaleString()}</p>}
            {editing === row.upstream ? (
              <form
                className="mt-3 space-y-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void act(async () => {
                    await admin.setSecret(rows.owner, row.upstream, secret);
                    setEditing(null);
                    setSecret("");
                  });
                }}
              >
                <input className={inputClass} type="password" autoComplete="off" placeholder="The service account's token" value={secret} onChange={(e) => setSecret(e.target.value)} />
                <div className="flex gap-2">
                  <Button type="submit" kind="primary" disabled={!secret}>
                    Save
                  </Button>
                  <Button onClick={() => setEditing(null)}>Cancel</Button>
                </div>
              </form>
            ) : (
              <div className="mt-3 flex gap-2">
                {row.connect !== "none" && (
                  <Button
                    kind={row.connected ? "secondary" : "primary"}
                    onClick={() => (row.connect === "sign-in" ? void act(() => admin.connect(rows.owner, row.upstream)) : setEditing(row.upstream))}
                  >
                    {row.connect === "sign-in" ? (row.connected ? "Sign in again" : "Sign in as the service account") : row.connected ? "Replace" : "Set token"}
                  </Button>
                )}
                {row.connected && (
                  <Button kind="danger" onClick={() => void act(() => admin.disconnect(rows.owner, row.upstream))}>
                    Remove
                  </Button>
                )}
              </div>
            )}
          </Card>
        ))}
      </div>
    </div>
  );
}

function SimulateSection({ state }: { state: Admin }) {
  const { admin, info, config } = state;
  const [owner, setOwner] = useState(info!.identities[0]?.owner ?? "");
  const [iface, setIface] = useState("sand");
  const [attributes, setAttributes] = useState("");
  const [profile, setProfile] = useState("");
  const [views, setViews] = useState<UpstreamView[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const [tool, setTool] = useState("");
  const [args, setArgs] = useState("{}");
  const [tier, setTier] = useState("");
  const [decision, setDecision] = useState<CallDecision | null>(null);

  const parseAttributes = (): Record<string, string> | null => {
    const parsed: Record<string, string> = {};
    for (const line of attributes.split("\n").map((item) => item.trim()).filter(Boolean)) {
      const at = line.indexOf("=");
      if (at <= 0) {
        setError(`"${line}" is not key=value`);
        return null;
      }
      parsed[line.slice(0, at).trim()] = line.slice(at + 1).trim();
    }
    return parsed;
  };
  const run = async () => {
    setError(null);
    const parsed = parseAttributes();
    if (!parsed) return;
    try {
      setViews(await admin.simulate(owner, iface, parsed, profile || null));
    } catch (e) {
      setError(errorOf(e));
    }
  };
  const testCall = async () => {
    setError(null);
    setDecision(null);
    const parsed = parseAttributes();
    if (!parsed) return;
    let value: Json;
    try {
      value = JSON.parse(args || "{}") as Json;
      if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error();
    } catch {
      return setError("The arguments are not a JSON object.");
    }
    try {
      setDecision(await admin.simulateCall({ owner, iface, attributes: parsed, profile: profile || null }, tool.trim(), value, (tier || null) as Tier | null));
    } catch (e) {
      setError(errorOf(e));
    }
  };
  const knownTools = views?.flatMap((view) => view.tools.map((item) => item.name)) ?? [];

  return (
    <div className="space-y-3">
      <Card className="grid gap-3 sm:grid-cols-2">
        <Field label="Owner" help="user:<object ID> or agent:<name>. Another person's tools are not listed (only the grants).">
          <input className={inputClass} value={owner} onChange={(e) => setOwner(e.target.value.trim())} list="sim-owners" />
          <datalist id="sim-owners">
            {info!.identities.map((identity) => (
              <option key={identity.owner} value={identity.owner} />
            ))}
          </datalist>
        </Field>
        <Field label="Interface">
          <select className={inputClass} value={iface} onChange={(e) => setIface(e.target.value)}>
            <option value="sand">sand</option>
            <option value="direct">direct</option>
          </select>
        </Field>
        <Field label="More attributes" help="One key=value per line, such as label.team=platform or sand.sandbox=sbx-1.">
          <textarea className={cx(inputClass, "mono h-20 text-xs")} value={attributes} onChange={(e) => setAttributes(e.target.value)} />
        </Field>
        <Field label="Profile">
          <select className={inputClass} value={profile} onChange={(e) => setProfile(e.target.value)}>
            <option value="">none</option>
            {Object.keys(config!.profiles).map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </Field>
        <div className="sm:col-span-2">
          <Button kind="primary" disabled={!owner} onClick={() => void run()}>
            Simulate
          </Button>
        </div>
      </Card>
      <Card className="space-y-3">
        <header>
          <h2 className="font-semibold">Test a call</h2>
          <p className="text-xs text-slate-500">What the policy decides for one call of this caller, with its arguments. Nothing is sent to the upstream.</p>
        </header>
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Tool" help="The full name, such as github__get_file_contents. Simulate first for suggestions.">
            <input className={cx(inputClass, "mono text-xs")} value={tool} list="sim-tools" onChange={(e) => setTool(e.target.value)} />
            <datalist id="sim-tools">
              {knownTools.map((name) => (
                <option key={name} value={name} />
              ))}
            </datalist>
          </Field>
          <Field label="Tier" help="Only when the tools of the owner are not listed (another person).">
            <select className={inputClass} value={tier} onChange={(e) => setTier(e.target.value)}>
              <option value="">from the tool list</option>
              <option value="read">read</option>
              <option value="write">write</option>
              <option value="destructive">destructive</option>
            </select>
          </Field>
          <Field label="Arguments (JSON)">
            <textarea className={cx(inputClass, "mono h-20 text-xs")} spellCheck={false} value={args} onChange={(e) => setArgs(e.target.value)} />
          </Field>
        </div>
        <Button kind="primary" disabled={!owner || !tool.trim()} onClick={() => void testCall()}>
          Test the call
        </Button>
        {decision && (
          <div className="space-y-1 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={decision.decision === "allowed" ? "emerald" : decision.decision === "denied" ? "rose" : "amber"}>{decision.decision.replace("_", " ")}</Badge>
              {decision.tier && <TierBadge tier={decision.tier} />}
              {decision.reason && <span className="mono text-xs text-slate-500">{decision.reason}</span>}
              {decision.argument && <span className="mono text-xs text-slate-500">argument {decision.argument}</span>}
            </div>
            <p>{decision.message}</p>
            {decision.rules.length > 0 && (
              <p className="text-xs text-slate-500">
                Rules: {decision.rules.map((rule) => `${rule.index + 1} (${Object.entries(rule.match).map(([k, v]) => `${k}=${v}`).join(", ") || "everyone"}, up to ${rule.maxTier}${rule.arguments?.length ? `, ${rule.arguments.length} filter(s)` : ""})`).join("; ")}
              </p>
            )}
          </div>
        )}
      </Card>
      {error && <ErrorNote>{error}</ErrorNote>}
      {views?.length === 0 && <Empty>No rule opens an upstream for this caller.</Empty>}
      {views?.map((view) => (
        <Card key={view.upstream}>
          <header className="flex flex-wrap items-center gap-2">
            <h2 className="font-semibold">{view.upstream}</h2>
            <TierBadge tier={view.grant.tier} prefix="up to" />
            <Badge tone={view.status === "ok" ? "emerald" : view.status === "not_checked" ? "slate" : "amber"}>{view.status.replace("_", " ")}</Badge>
          </header>
          <p className="mt-1 text-xs text-slate-500">
            Rules: {view.grant.rules.map((rule) => `${rule.index + 1} (${Object.entries(rule.match).map(([k, v]) => `${k}=${v}`).join(", ") || "everyone"}, up to ${rule.maxTier})`).join("; ")}
            {view.grant.cappedBy && `; the profile ${view.grant.cappedBy} caps it`}
          </p>
          {view.error && <p className="mt-1 text-sm text-amber-700 dark:text-amber-300">{view.error}</p>}
          <div className="mt-2 flex flex-wrap gap-1">
            {view.tools.map((tool) => (
              <span key={tool.name} className="mono flex items-center gap-1 rounded border border-slate-200 px-1.5 py-0.5 text-xs dark:border-slate-700">
                {tool.name} <TierBadge tier={tool.tier} />
                {tool.limits && (
                  <span title={tool.limits.map((limit) => `rule ${limit.rule + 1}: ${limit.filters.map((filter) => `${filter.argument}${filter.allow ? ` in ${filter.allow.join(", ")}` : ""}${filter.deny?.length ? ` not ${filter.deny.join(", ")}` : ""}`).join("; ")}`).join("\n")}>
                    <Badge tone="sky">limited</Badge>
                  </span>
                )}
              </span>
            ))}
          </div>
          {view.denied.length > 0 && (
            <p className="mt-2 text-xs text-slate-500">Left out by denyTools: {view.denied.map((tool) => `${tool.name} (rule ${tool.rules.map((index) => index + 1).join(", ")})`).join(", ")}</p>
          )}
        </Card>
      ))}
    </div>
  );
}

const FILTERS: { key: keyof AuditFilter; label: string; placeholder: string }[] = [
  { key: "owner", label: "Owner", placeholder: "agent:release-bot" },
  { key: "interface", label: "Interface", placeholder: "sand or direct" },
  { key: "upstream", label: "Upstream", placeholder: "github" },
  { key: "tool", label: "Tool", placeholder: "create_pull_request" },
  { key: "outcome", label: "Outcome", placeholder: "denied" },
  { key: "since", label: "Since", placeholder: "2026-12-01" },
];

function AuditSection({ state }: { state: Admin }) {
  const { admin } = state;
  const [filter, setFilter] = useState<AuditFilter>({});
  const [items, setItems] = useState<HistoryItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const search = async (before?: number) => {
    setError(null);
    try {
      const page = await admin.audit(filter, before);
      setItems(before ? [...(items ?? []), ...page] : page);
    } catch (e) {
      setError(errorOf(e));
    }
  };
  useEffect(() => void search(), []); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <div className="space-y-3">
      <form
        className="grid gap-2 sm:grid-cols-3 lg:grid-cols-6"
        onSubmit={(e) => {
          e.preventDefault();
          void search();
        }}
      >
        {FILTERS.map((item) => (
          <Field key={item.key} label={item.label}>
            <input className={inputClass} placeholder={item.placeholder} value={filter[item.key] ?? ""} onChange={(e) => setFilter({ ...filter, [item.key]: e.target.value.trim() })} />
          </Field>
        ))}
        <div>
          <Button type="submit" kind="primary">
            Search
          </Button>
        </div>
      </form>
      {error && <ErrorNote>{error}</ErrorNote>}
      {items?.length === 0 && <Empty>No calls match.</Empty>}
      {items && items.length > 0 && (
        <div className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-100 text-xs text-slate-600 dark:bg-slate-900 dark:text-slate-400">
              <tr>
                <th className="px-3 py-2">When</th>
                <th className="px-3 py-2">Owner</th>
                <th className="px-3 py-2">Interface</th>
                <th className="px-3 py-2">Tool</th>
                <th className="px-3 py-2">Tier</th>
                <th className="px-3 py-2">Outcome</th>
                <th className="px-3 py-2 text-right">ms</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white dark:divide-slate-800 dark:bg-slate-950">
              {items.map((item) => (
                <tr key={item.id} title={pretty(item.attributes)}>
                  <td className="px-3 py-1.5 whitespace-nowrap text-slate-500">{new Date(item.at).toLocaleString()}</td>
                  <td className="mono px-3 py-1.5 text-xs">{item.owner}</td>
                  <td className="px-3 py-1.5">{item.attributes.via === "web" ? "explorer" : item.interface}</td>
                  <td className="mono px-3 py-1.5">
                    {item.upstream}__{item.tool}
                  </td>
                  <td className="px-3 py-1.5">{item.tier && <TierBadge tier={item.tier} />}</td>
                  <td className="px-3 py-1.5">
                    <Badge tone={item.outcome === "ok" ? "emerald" : item.outcome === "denied" ? "rose" : "amber"}>{item.outcome}</Badge>
                    {item.detail?.reason && (
                      <span className="mono ml-1.5 text-xs text-slate-500">
                        {item.detail.reason}
                        {item.detail.rules && item.detail.rules.length > 0 && ` (rule ${item.detail.rules.map((rule) => rule + 1).join(", ")})`}
                      </span>
                    )}
                  </td>
                  <td className="px-3 py-1.5 text-right text-slate-500">{item.ms}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {items && items.length > 0 && items.length % 50 === 0 && <Button onClick={() => void search(items.at(-1)!.id)}>Older</Button>}
    </div>
  );
}

function SecretsSection({ state }: { state: Admin }) {
  return (
    <div className="space-y-6">
      <ManagedSecrets state={state} />
      <ManagedKeys state={state} />
    </div>
  );
}

/** The managed secrets: names and dates only. A value is never shown. */
function ManagedSecrets({ state }: { state: Admin }) {
  const { admin, secretCatalog } = state;
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [rotations, setRotations] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const save = async (secretName: string, secretValue: string) => {
    setError(null);
    setBusy(true);
    try {
      await admin.setManagedSecret(secretName, secretValue);
      setValue("");
      setRotations({ ...rotations, [secretName]: "" });
      await state.reloadSecrets();
    } catch (e) {
      setError(errorOf(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (secretName: string) => {
    if (!confirm(`Delete the managed secret ${secretName}?`)) return;
    setError(null);
    try {
      await admin.deleteManagedSecret(secretName);
      await state.reloadSecrets();
    } catch (e) {
      setError(errorOf(e));
    }
  };

  if (!secretCatalog?.configured) {
    return <Card><p className="text-sm">Secrets are not configured.</p></Card>;
  }

  return (
    <div className="space-y-3">
      <h2 className="text-lg font-semibold">Secrets</h2>
      <Card className="space-y-3">
        <h3 className="font-semibold">Set a secret</h3>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name" help="Lower-case letters, digits and hyphens; 1 to 63 characters.">
            <input className={inputClass} value={name} onChange={(e) => setName(e.target.value.trim())} />
          </Field>
          <Field label="Value">
            <input className={inputClass} type="password" autoComplete="new-password" value={value} onChange={(e) => setValue(e.target.value)} />
          </Field>
        </div>
        <Button kind="primary" disabled={busy || !name || !value} onClick={() => void save(name, value)}>Set secret</Button>
      </Card>
      {error && <ErrorNote>{error}</ErrorNote>}
      {secretCatalog.secrets.length === 0 && <Empty>No managed secrets.</Empty>}
      {secretCatalog.secrets.map((secret) => (
        <Card key={secret.name} className="space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="mono font-semibold">{secret.name}</h3>
            <span className="text-xs text-slate-500">Updated {secret.updatedAt ? new Date(secret.updatedAt).toLocaleString() : "unknown"}</span>
            <span className="ml-auto" />
            <Button kind="danger" disabled={secret.usedBy.length > 0} onClick={() => void remove(secret.name)}>Delete</Button>
          </div>
          <p className="text-xs text-slate-500">Used by: {secret.usedBy.length ? secret.usedBy.join(", ") : "no upstreams"}</p>
          <div className="flex flex-wrap items-end gap-2">
            <Field label="Replace value">
              <input className={cx(inputClass, "sm:w-80")} type="password" autoComplete="new-password" value={rotations[secret.name] ?? ""} onChange={(e) => setRotations({ ...rotations, [secret.name]: e.target.value })} />
            </Field>
            <Button kind="primary" disabled={busy || !rotations[secret.name]} onClick={() => void save(secret.name, rotations[secret.name]!)}>Set</Button>
          </div>
        </Card>
      ))}
    </div>
  );
}

/** The managed signing keys (GitHub App keys) in switchboard's Key Vault. The private key is never shown. */
function ManagedKeys({ state }: { state: Admin }) {
  const { admin, keyCatalog } = state;
  const [name, setName] = useState("");
  const [pem, setPem] = useState<StoredInput>({});
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const upload = async () => {
    setError(null);
    setDone(null);
    setBusy(true);
    try {
      const imported = await admin.importKey(name, pem.value ?? "");
      setPem({});
      setDone(`Imported ${imported.name}: ${imported.keyUrl} (thumbprint ${imported.thumbprint}). Delete the .pem file now.`);
      await state.reloadSecrets();
    } catch (e) {
      setError(errorOf(e));
    } finally {
      setBusy(false);
    }
  };

  const remove = async (keyName: string) => {
    if (!confirm(`Delete the key ${keyName}? Key Vault keeps it as deleted until its retention ends.`)) return;
    setError(null);
    try {
      await admin.deleteKey(keyName);
      await state.reloadSecrets();
    } catch (e) {
      setError(errorOf(e));
    }
  };

  if (!keyCatalog?.configured) {
    return <Card><p className="text-sm">Keys need switchboard's Key Vault (<span className="mono">SWITCHBOARD_SECRETS_VAULT</span>).</p></Card>;
  }

  return (
    <div className="space-y-3">
      <h2 className="text-lg font-semibold">Keys</h2>
      <Card className="space-y-3">
        <h3 className="font-semibold">Import a private key</h3>
        <p className="text-xs text-slate-500">An RSA private key in PEM, such as a GitHub App key. It is imported into Key Vault as a key that can only sign.</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name" help="Lower-case letters, digits and hyphens; 1 to 63 characters.">
            <input className={inputClass} value={name} onChange={(e) => setName(e.target.value.trim())} />
          </Field>
          <Field label="Private key">
            <StoredField field={{ key: "pem", label: "Private key", type: "key" }} state={state} input={pem} allowUrl={false} onChange={setPem} />
          </Field>
        </div>
        <Button kind="primary" disabled={busy || !name || !pem.value} onClick={() => void upload()}>Import key</Button>
        {done && <p className="text-sm text-emerald-700 dark:text-emerald-300">{done}</p>}
      </Card>
      {error && <ErrorNote>{error}</ErrorNote>}
      {keyCatalog.keys.length === 0 && <Empty>No managed keys.</Empty>}
      {keyCatalog.keys.map((key) => (
        <Card key={key.name} className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="mono font-semibold">{key.name}</h3>
            <span className="text-xs text-slate-500">Updated {key.updatedAt ? new Date(key.updatedAt).toLocaleString() : "unknown"}</span>
            <span className="ml-auto" />
            <Button kind="danger" disabled={key.usedBy.length > 0} onClick={() => void remove(key.name)}>Delete</Button>
          </div>
          <p className="mono break-all text-xs">{key.kid}</p>
          <p className="text-xs text-slate-500">Used by: {key.usedBy.length ? key.usedBy.join(", ") : "no upstreams"}</p>
        </Card>
      ))}
    </div>
  );
}

function ChangesSection({ state }: { state: Admin }) {
  const { admin } = state;
  const [versions, setVersions] = useState<Version[] | null>(null);
  const [open, setOpen] = useState<(Version & { config: Config }) | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    admin.versions().then(setVersions, (e: unknown) => setError(errorOf(e)));
  }, [admin, state.version?.id]);
  return (
    <div className="space-y-3">
      {error && <ErrorNote>{error}</ErrorNote>}
      <ul className="divide-y divide-slate-100 rounded-lg border border-slate-200 bg-white text-sm dark:divide-slate-800 dark:border-slate-800 dark:bg-slate-950">
        {versions?.map((version) => (
          <li key={version.id} className="flex items-center gap-3 px-3 py-2">
            <span className="font-medium">#{version.id}</span>
            <span className="mono text-xs">{version.actor}</span>
            <span className="text-slate-500">{new Date(version.createdAt).toLocaleString()}</span>
            <span className="ml-auto" />
            <Button onClick={() => void admin.version(version.id).then(setOpen, (e: unknown) => setError(errorOf(e)))}>View</Button>
          </li>
        ))}
      </ul>
      {open && (
        <Card>
          <header className="mb-2 flex items-center gap-2">
            <h2 className="font-semibold">Version {open.id}</h2>
            <span className="ml-auto" />
            <Button onClick={() => setOpen(null)}>Close</Button>
          </header>
          <pre className="mono max-h-96 overflow-auto rounded-md bg-slate-100 p-3 text-xs dark:bg-slate-800">{pretty(open.config)}</pre>
        </Card>
      )}
    </div>
  );
}
