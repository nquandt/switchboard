/**
 * The platform dashboard (platform ADR 0009): switchboard's status endpoint over iroh, ALPN `platform/status/1`.
 *
 * Optional: it is on only when PLATFORM_STATUS_KEY and PLATFORM_DASHBOARD_IDS are set and `@number0/iroh` loads.
 * Otherwise it logs one line and switchboard runs as before. It never throws, and the start does not wait for it.
 * It is a separate endpoint and key from the MCP host tunnel (`switchboard/mcp-host/1`).
 *
 * The checks report only what switchboard already knows: they call no upstream and no other product, so a look at
 * the dashboard wakes nothing.
 */
import type { Role } from "./handoff/handoff.ts";
import { API_VERSION, REQUIRES } from "./server.ts";
import { startStatusResponder, type Check, type ResponderOptions, type StatusResponder } from "./vendor/platform-status.ts";

export interface PlatformStatusOptions {
  version: string;
  /** The writer handoff (a deploy); absent: a local SQLite file. */
  handoff?: () => { ready: boolean; role: Role };
  /** The store kind (startup.ts `storeFrom`); default "file". */
  store?: "sqliteless" | "file";
  /** The number of upstreams in the configuration that is served. */
  upstreams: () => number;
  env?: ResponderOptions["env"];
  log?: ResponderOptions["log"];
  loadIroh?: ResponderOptions["loadIroh"];
}

export function statusChecks(options: Pick<PlatformStatusOptions, "handoff" | "store" | "upstreams">): Check[] {
  const checks: Check[] = [];
  const state = options.handoff?.();
  if (!state) checks.push({ name: "database", state: "ok", detail: options.store === "sqliteless" ? "sqliteless" : "local file" });
  else if (state.ready) checks.push({ name: "database", state: "ok", detail: state.role });
  else checks.push({ name: "database", state: state.role === "stopped" ? "fail" : "warn", detail: `not ready (${state.role})` });
  const upstreams = options.upstreams();
  checks.push({ name: "config", state: upstreams > 0 ? "ok" : "warn", detail: `${upstreams} upstream(s)` });
  return checks;
}

export function startPlatformStatus(options: PlatformStatusOptions): StatusResponder {
  return startStatusResponder({
    product: "switchboard",
    version: options.version,
    api: API_VERSION,
    requires: REQUIRES,
    checks: () => statusChecks(options),
    log: options.log ?? ((line) => console.error(line)),
    ...(options.env ? { env: options.env } : {}),
    ...(options.loadIroh ? { loadIroh: options.loadIroh } : {}),
  });
}
