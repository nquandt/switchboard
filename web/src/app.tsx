// The explorer: sign in, then the tools, the connections, the history and the setup of a harness.
import { useEffect, useMemo, useState } from "react";
import { Api, loadConfig, type AppConfig, type Me } from "./api.ts";
import { AdminPage, adminRoute } from "./admin.tsx";
import { ConnectionsPage, HistoryPage, SetupPage } from "./pages.tsx";
import { ToolsPage } from "./tools.tsx";
import { Button, ErrorNote, cx } from "./ui.tsx";

const PAGES = [
  { id: "tools", label: "Tools" },
  { id: "connections", label: "Connections" },
  { id: "history", label: "History" },
  { id: "setup", label: "Setup" },
  { id: "admin", label: "Admin" },
] as const;
type Page = (typeof PAGES)[number]["id"];

function pageOf(hash: string): Page {
  const id = hash.replace(/^#\/?/, "").split("/")[0];
  return PAGES.find((page) => page.id === id)?.id ?? "tools";
}

export function App() {
  const [config, setConfig] = useState<AppConfig | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    loadConfig().then(setConfig, (e: Error) => setError(e.message));
  }, []);
  const api = useMemo(() => (config ? new Api(config) : null), [config]);

  // The answer of an Entra sign-in comes back in the query.
  useEffect(() => {
    if (!api) return;
    if (!api.signIn) {
      setReady(true);
      return;
    }
    api.signIn
      .complete(location.search)
      .then((hash) => {
        if (hash !== null) history.replaceState(null, "", `/app/${hash}`);
        if (!api.signIn!.signedIn) void api.signIn!.start();
        else setReady(true);
      })
      .catch((e: Error) => setError(`The sign-in failed: ${e.message}`));
  }, [api]);

  if (error)
    return (
      <main className="mx-auto max-w-xl p-6">
        <ErrorNote>{error}</ErrorNote>
        {api?.signIn && (
          <div className="mt-3">
            <Button onClick={() => void api.signIn!.start()}>Sign in again</Button>
          </div>
        )}
      </main>
    );
  if (!api || !ready || !config) return <p className="p-6 text-sm text-slate-500">Loading…</p>;
  return <Explorer api={api} config={config} />;
}

function Explorer({ api, config }: { api: Api; config: AppConfig }) {
  const [page, setPage] = useState<Page>(() => pageOf(location.hash));
  const [hash, setHash] = useState(location.hash);
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [connected] = useState(() => new URLSearchParams(location.search).get("connected"));
  const [devUser, setDevUser] = useState(api.devUser);

  useEffect(() => {
    const onHash = () => {
      setPage(pageOf(location.hash));
      setHash(location.hash);
    };
    addEventListener("hashchange", onHash);
    // The OAuth connect returns with ?connected=<upstream>: show it once, then clean the address.
    if (connected) history.replaceState(null, "", `/app/${location.hash}`);
    return () => removeEventListener("hashchange", onHash);
  }, [connected]);

  useEffect(() => {
    setMe(null);
    api.me().then(setMe, (e: Error) => setError(e.message));
  }, [api, devUser]);

  const connect = (upstream: string) => {
    api.connections().then((rows) => {
      const row = rows.find((item) => item.upstream === upstream);
      if (row?.connect === "sign-in") return api.connect(upstream);
      location.hash = "#/connections";
    }, (e: Error) => setError(e.message));
  };

  return (
    <div className="min-h-screen">
      <header className="border-b border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3">
          <a href="#/tools" className="flex items-center gap-2 font-semibold">
            <img src="icon.svg" alt="" className="h-6 w-6" />
            Switchboard
          </a>
          <nav className="flex gap-1">
            {PAGES.filter((item) => item.id !== "admin" || me?.admin).map((item) => (
              <a
                key={item.id}
                href={`#/${item.id}`}
                className={cx(
                  "rounded-md px-2.5 py-1 text-sm",
                  page === item.id ? "bg-slate-100 font-medium dark:bg-slate-800" : "text-slate-600 hover:bg-slate-50 dark:text-slate-400 dark:hover:bg-slate-800",
                )}
              >
                {item.label}
              </a>
            ))}
          </nav>
          <div className="ml-auto flex items-center gap-2 text-xs text-slate-500">
            {config.mode === "dev" ? (
              <label className="flex items-center gap-1 whitespace-nowrap">
                dev user
                <input
                  className="w-32 rounded border border-slate-300 bg-white px-2 py-0.5 text-xs dark:border-slate-700 dark:bg-slate-950"
                  defaultValue={devUser}
                  onBlur={(e) => {
                    api.devUser = e.target.value || "dev-user";
                    setDevUser(api.devUser);
                  }}
                />
              </label>
            ) : (
              <>
                <span className="mono" title="Your owner in switchboard">
                  {me?.owner}
                </span>
                <Button onClick={() => api.signIn?.signOut()}>Sign out</Button>
              </>
            )}
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-5xl px-4 py-6">
        {error && <ErrorNote>{error}</ErrorNote>}
        {me && (
          <div key={devUser}>
            {page === "tools" && <ToolsPage api={api} profiles={me.profiles} onConnect={connect} />}
            {page === "connections" && <ConnectionsPage api={api} connected={connected} />}
            {page === "history" && <HistoryPage api={api} />}
            {page === "setup" && <SetupPage mcpUrl={config.mcpUrl} profiles={me.profiles} />}
            {page === "admin" && (me.admin ? <AdminPage api={api} route={adminRoute(hash)} connected={connected} /> : <ErrorNote>The admin area needs the app role Switchboard.Admin.</ErrorNote>)}
          </div>
        )}
      </main>
      <footer className="mx-auto max-w-5xl px-4 pb-6 text-xs text-slate-400">
        switchboard {config.version} · web {__APP_VERSION__}
      </footer>
    </div>
  );
}
