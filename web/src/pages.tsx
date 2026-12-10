// The connections, history and setup pages.
import { useCallback, useEffect, useState } from "react";
import type { Api, Connection, HistoryItem } from "./api.ts";
import { Badge, Button, Card, Copy, Empty, ErrorNote, TierBadge, cx, inputClass } from "./ui.tsx";

export function ConnectionsPage({ api, connected }: { api: Api; connected: string | null }) {
  const [rows, setRows] = useState<Connection[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [secret, setSecret] = useState("");

  const load = useCallback(() => api.connections().then(setRows, (e: Error) => setError(e.message)), [api]);
  useEffect(() => void load(), [load]);

  const act = async (work: () => Promise<void>) => {
    setError(null);
    try {
      await work();
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="space-y-4">
      <p className="text-sm text-slate-600 dark:text-slate-400">
        Your own accounts of the upstreams. Switchboard keeps them sealed and sends them only to their upstream: an agent never sees them.
      </p>
      {connected && <p className="rounded-md bg-emerald-50 px-3 py-2 text-sm text-emerald-800 dark:bg-emerald-950 dark:text-emerald-200">{connected} is connected.</p>}
      {error && <ErrorNote>{error}</ErrorNote>}
      {rows === null && !error && <Empty>Loading…</Empty>}
      {rows?.length === 0 && <Empty>No upstream needs an account of yours.</Empty>}
      <div className="grid gap-3 sm:grid-cols-2">
        {rows?.map((row) => (
          <Card key={row.upstream}>
            <div className="flex items-center gap-2">
              <h2 className="font-semibold">{row.upstream}</h2>
              <Badge>{row.connect === "secret" ? "token" : row.kind === "entra" ? "Microsoft sign-in" : "sign-in"}</Badge>
              {row.connected ? <Badge tone="emerald">connected</Badge> : row.connect !== "none" && <Badge tone="amber">not connected</Badge>}
            </div>
            {row.updatedAt && <p className="mt-1 text-xs text-slate-500">Changed {new Date(row.updatedAt).toLocaleString()}</p>}
            {editing === row.upstream ? (
              <form
                className="mt-3 space-y-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  void act(async () => {
                    await api.setSecret(row.upstream, secret);
                    setEditing(null);
                    setSecret("");
                  });
                }}
              >
                <input
                  className={inputClass}
                  type="password"
                  autoComplete="off"
                  placeholder="API key or personal access token"
                  value={secret}
                  onChange={(e) => setSecret(e.target.value)}
                />
                <div className="flex gap-2">
                  <Button type="submit" kind="primary" disabled={!secret}>
                    Save
                  </Button>
                  <Button onClick={() => setEditing(null)}>Cancel</Button>
                </div>
              </form>
            ) : row.connect === "none" ? (
              <p className="mt-3 text-sm text-slate-500">Switchboard uses your Microsoft sign-in for this upstream when you call it directly.</p>
            ) : (
              <div className="mt-3 flex gap-2">
                <Button
                  kind={row.connected ? "secondary" : "primary"}
                  onClick={() => (row.connect === "sign-in" ? void act(() => api.connect(row.upstream)) : setEditing(row.upstream))}
                >
                  {row.connected ? (row.connect === "sign-in" ? "Reconnect" : "Replace") : row.connect === "sign-in" ? "Connect" : "Set token"}
                </Button>
                {row.connected && (
                  <Button kind="danger" onClick={() => void act(() => api.disconnect(row.upstream))}>
                    Disconnect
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

const OUTCOME_TONE: Record<string, "emerald" | "amber" | "rose" | "slate"> = {
  ok: "emerald",
  tool_error: "amber",
  denied: "rose",
  credential_missing: "amber",
  upstream_error: "rose",
  unknown_tool: "slate",
};

function where(item: HistoryItem): string {
  if (item.attributes.via === "web") return "explorer";
  if (item.interface === "sand") return `sand ${item.attributes["sand.sandbox"] ?? ""}`.trim();
  return item.interface;
}

export function HistoryPage({ api }: { api: Api }) {
  const [items, setItems] = useState<HistoryItem[] | null>(null);
  const [more, setMore] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api.history().then(
      (first) => {
        setItems(first);
        setMore(first.length === 50);
      },
      (e: Error) => setError(e.message),
    );
  }, [api]);

  const next = async () => {
    const last = items?.at(-1);
    if (!last) return;
    try {
      const page = await api.history(last.id);
      setItems([...(items ?? []), ...page]);
      setMore(page.length === 50);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="space-y-3">
      <p className="text-sm text-slate-600 dark:text-slate-400">Your tool calls on every interface: your harnesses, your sand sessions and this explorer. Never the arguments or the results.</p>
      {error && <ErrorNote>{error}</ErrorNote>}
      {items === null && !error && <Empty>Loading…</Empty>}
      {items?.length === 0 && <Empty>No calls yet.</Empty>}
      {items && items.length > 0 && (
        <div className="overflow-x-auto rounded-lg border border-slate-200 dark:border-slate-800">
          <table className="w-full text-left text-sm">
            <thead className="bg-slate-100 text-xs text-slate-600 dark:bg-slate-900 dark:text-slate-400">
              <tr>
                <th className="px-3 py-2">When</th>
                <th className="px-3 py-2">Tool</th>
                <th className="px-3 py-2">Tier</th>
                <th className="px-3 py-2">Outcome</th>
                <th className="px-3 py-2">From</th>
                <th className="px-3 py-2 text-right">ms</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 bg-white dark:divide-slate-800 dark:bg-slate-950">
              {items.map((item) => (
                <tr key={item.id}>
                  <td className="px-3 py-1.5 whitespace-nowrap text-slate-500">{new Date(item.at).toLocaleString()}</td>
                  <td className="mono px-3 py-1.5">
                    {item.upstream}__{item.tool}
                  </td>
                  <td className="px-3 py-1.5">{item.tier && <TierBadge tier={item.tier} />}</td>
                  <td className="px-3 py-1.5">
                    <Badge tone={OUTCOME_TONE[item.outcome] ?? "slate"}>{item.outcome}</Badge>
                    {item.detail?.reason && <span className="mono ml-1.5 text-xs text-slate-500">{item.detail.reason}</span>}
                  </td>
                  <td className={cx("px-3 py-1.5 text-slate-500", item.owner.startsWith("user:") ? "" : "italic")} title={item.owner}>
                    {where(item)}
                  </td>
                  <td className="px-3 py-1.5 text-right text-slate-500">{item.ms}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {more && items && items.length > 0 && <Button onClick={() => void next()}>Older</Button>}
    </div>
  );
}

export function SetupPage({ mcpUrl, profiles }: { mcpUrl: string; profiles: string[] }) {
  const [profile, setProfile] = useState<string>("");
  const url = profile ? `${mcpUrl}/${profile}` : mcpUrl;
  const name = profile ? `switchboard-${profile}` : "switchboard";
  return (
    <div className="space-y-4">
      <p className="text-sm text-slate-600 dark:text-slate-400">
        Add switchboard to your own harness. It is one MCP server with the tools you see here; the harness signs you in with your organization account on the first call. In sand,
        switchboard is already in every sandbox.
      </p>
      {profiles.length > 0 && (
        <label className="flex items-center gap-2 text-sm">
          Profile
          <select className={cx(inputClass, "w-auto")} value={profile} onChange={(e) => setProfile(e.target.value)}>
            <option value="">none: every tool you can use</option>
            {profiles.map((p) => (
              <option key={p} value={p}>
                {p}
              </option>
            ))}
          </select>
        </label>
      )}
      <Card className="space-y-2">
        <h2 className="font-semibold">Address</h2>
        <Copy text={url} />
      </Card>
      <Card className="space-y-2">
        <h2 className="font-semibold">Claude Code</h2>
        <Copy text={`claude mcp add --transport http ${name} ${url}`} />
      </Card>
      <Card className="space-y-2">
        <h2 className="font-semibold">Cursor, and other harnesses with an mcpServers file</h2>
        <Copy text={JSON.stringify({ mcpServers: { [name]: { type: "http", url } } }, null, 2)} />
      </Card>
      <Card className="space-y-2">
        <h2 className="font-semibold">VS Code (.vscode/mcp.json)</h2>
        <Copy text={JSON.stringify({ servers: { [name]: { type: "http", url } } }, null, 2)} />
      </Card>
    </div>
  );
}
