/**
 * MCP hosts in sandboxes (docs/mcp-hosts.md). An upstream with `host` runs its server in an Azure Container Apps
 * sandbox for each owner. The sandbox runs `mcp-tunnel host`, which dials the tunnel gateway (`mcp-tunnel gateway`,
 * next to switchboard). Switchboard sends the calls to the gateway on localhost: `<gateway>/h/<host name>/<path>`.
 *
 * - The first call of an owner makes the sandbox, with a one-time join token in its environment.
 * - The gateway asks switchboard about each hello (`controlHandler`): a known host with the pinned endpoint ID, or
 *   the join token the first time (then the endpoint ID is pinned and the token is used up).
 * - When the host is not connected (a suspended sandbox), the gateway answers 503 `x-mcp-host: offline`: switchboard
 *   resumes the sandbox, waits until the host is connected, and sends the request again.
 * - A host that was made or resumed in the last 30 s and answers 502 "host stream failed" (its local server did not
 *   take the request yet) gets the request once more after a short delay. The host itself says hello only after its
 *   server answers; this is the second line of defence.
 * - The last tool list of each upstream with a host is kept in the database (`mcp_host_tools`), for the version of the
 *   upstream's configuration. The gateway answers tools/list from it at once, while the caller's host resumes in the
 *   background (gateway.ts). Every host of an upstream runs the same server with the same arguments (the image and
 *   the URL of the upstream), so the tools are the same for each owner; only the credential differs.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { SandboxHostConfig, UpstreamConfig } from "./config.ts";
import { Writer, type DbSource } from "./db.ts";
import type { ManagedIdentity } from "./tokens.ts";
import type { Fetch, UpstreamTool } from "./upstream.ts";

export interface HostRow {
  name: string;
  upstream: string;
  owner: string;
  sandboxId: string | null;
  joinTokenHash: string | null;
  endpointId: string | null;
}

interface Row {
  name: string;
  upstream: string;
  owner: string;
  sandbox_id: string | null;
  join_token_hash: string | null;
  endpoint_id: string | null;
}

const rowOf = (row: Row): HostRow => ({
  name: row.name,
  upstream: row.upstream,
  owner: row.owner,
  sandboxId: row.sandbox_id,
  joinTokenHash: row.join_token_hash,
  endpointId: row.endpoint_id,
});

export class HostStore {
  constructor(
    private readonly source: DbSource,
    private readonly writer = new Writer(source),
    private readonly now: () => Date = () => new Date(),
  ) {}

  get(name: string): HostRow | null {
    const row = this.source.read().query("SELECT * FROM mcp_hosts WHERE name = ?").get(name) as Row | null;
    return row ? rowOf(row) : null;
  }

  /** A new sandbox for this host: a new join token, no sandbox yet, no pinned endpoint. */
  async start(name: string, upstream: string, owner: string, joinTokenHash: string): Promise<void> {
    const at = this.now().toISOString();
    await this.writer.run((db) =>
      db
        .query(
          `INSERT INTO mcp_hosts (name, upstream, owner, sandbox_id, join_token_hash, endpoint_id, created_at, updated_at)
           VALUES (?, ?, ?, NULL, ?, NULL, ?, ?)
           ON CONFLICT (name) DO UPDATE SET sandbox_id = NULL, join_token_hash = excluded.join_token_hash,
             endpoint_id = NULL, updated_at = excluded.updated_at`,
        )
        .run(name, upstream, owner, joinTokenHash, at, at),
    );
  }

  async setSandbox(name: string, sandboxId: string): Promise<void> {
    await this.writer.run((db) =>
      db.query("UPDATE mcp_hosts SET sandbox_id = ?, updated_at = ? WHERE name = ?").run(sandboxId, this.now().toISOString(), name),
    );
  }

  /** The stored tool list of this upstream, when it was stored for this version of its configuration. */
  tools(upstream: string, version: string): UpstreamTool[] | null {
    const row = this.source.read().query("SELECT version, tools FROM mcp_host_tools WHERE upstream = ?").get(upstream) as
      | { version: string; tools: string }
      | null;
    if (!row || row.version !== version) return null;
    return JSON.parse(row.tools) as UpstreamTool[];
  }

  /** Store the tool list of this upstream (a host answered tools/list). No write when it did not change. */
  async setTools(upstream: string, version: string, tools: UpstreamTool[]): Promise<boolean> {
    const json = JSON.stringify(tools);
    const row = this.source.read().query("SELECT version, tools FROM mcp_host_tools WHERE upstream = ?").get(upstream) as
      | { version: string; tools: string }
      | null;
    if (row && row.version === version && row.tools === json) return false;
    const at = this.now().toISOString();
    await this.writer.run((db) =>
      db
        .query(
          `INSERT INTO mcp_host_tools (upstream, version, tools, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (upstream) DO UPDATE SET version = excluded.version, tools = excluded.tools, updated_at = excluded.updated_at`,
        )
        .run(upstream, version, json, at),
    );
    return true;
  }

  /** Pin the endpoint ID when none is pinned and the join token matches; the token is then used up. */
  async pin(name: string, joinTokenHash: string, endpointId: string): Promise<boolean> {
    return this.writer.run((db) => {
      const result = db
        .query(
          `UPDATE mcp_hosts SET endpoint_id = ?, join_token_hash = NULL, updated_at = ?
           WHERE name = ? AND endpoint_id IS NULL AND join_token_hash = ?`,
        )
        .run(endpointId, this.now().toISOString(), name, joinTokenHash);
      return result.changes === 1;
    });
  }
}

/** The sandbox operations switchboard needs. */
export interface SandboxApi {
  /** Make a sandbox; returns its ID. */
  create(host: SandboxHostConfig, labels: Record<string, string>, environment: Record<string, string>): Promise<string>;
  /** Start a suspended sandbox. `missing`: the sandbox is gone (deleted). */
  resume(host: SandboxHostConfig, id: string): Promise<"running" | "missing">;
}

/** The OAuth scope of the sandbox data plane. */
export const SANDBOX_SCOPE = "https://management.azuredevcompute.io/.default";

interface TokenCredential {
  getToken(scopes: string | string[]): Promise<{ token: string; expiresOnTimestamp: number } | null>;
}

/** A token credential of the SDK from switchboard's managed identity. */
export function managedIdentityCredential(identity: ManagedIdentity): TokenCredential {
  return {
    getToken: async (scopes) => {
      const scope = Array.isArray(scopes) ? scopes[0]! : scopes;
      const token = await identity.token(scope.replace(/\/\.default$/, ""));
      return { token, expiresOnTimestamp: Date.now() + 5 * 60_000 };
    },
  };
}

/** The sandbox data plane through `@azure/containerapps-sandbox`. */
export class AzureSandboxApi implements SandboxApi {
  private readonly clients = new Map<string, Promise<import("@azure/containerapps-sandbox").SandboxGroupClient>>();

  constructor(private readonly credential: TokenCredential) {}

  private client(host: SandboxHostConfig) {
    const key = [host.subscriptionId, host.resourceGroup, host.group, host.region].join("/");
    let client = this.clients.get(key);
    if (!client) {
      client = import("@azure/containerapps-sandbox").then(
        ({ SandboxGroupClient, endpointForRegion }) =>
          new SandboxGroupClient(this.credential, endpointForRegion(host.region), host.subscriptionId, host.resourceGroup, host.group),
      );
      this.clients.set(key, client);
    }
    return client;
  }

  async create(host: SandboxHostConfig, labels: Record<string, string>, environment: Record<string, string>): Promise<string> {
    const client = await this.client(host);
    const sandbox = await client.sandboxes.create({
      labels,
      environment,
      sourcesRef: { diskImage: { id: host.diskImage } },
      resources: { cpu: host.cpu, memory: host.memory },
      // iroh needs its own TLS to the relays: no inspection by the egress proxy.
      egressPolicy: { defaultAction: "Allow", trafficInspection: "None" },
      lifecycle: {
        autoSuspend: { enabled: true, interval: host.idleSeconds, mode: "Disk" },
        // The service requires the delay in seconds (2.0.0-beta.1 sends days and seconds as separate fields).
        autoDelete: { enabled: true, deleteIntervalSeconds: host.deleteAfterDays * 86_400, trigger: "AfterSuspend" },
      },
    });
    return sandbox.id;
  }

  async resume(host: SandboxHostConfig, id: string): Promise<"running" | "missing"> {
    const client = await this.client(host);
    let state: string | undefined;
    try {
      state = (await client.sandboxes.get(id)).state;
    } catch (error) {
      if ((error as { statusCode?: number }).statusCode === 404) return "missing";
      throw error;
    }
    if (state !== "Running" && state !== "Creating") await client.sandboxes.resume(id);
    return "running";
  }
}

export interface HostsOptions {
  store: HostStore;
  sandboxes: SandboxApi;
  /** The HTTP address of the tunnel gateway, for example `http://127.0.0.1:8092`. */
  gatewayUrl: string;
  fetch?: Fetch;
  log?: (line: string) => void;
  /** How long to wait for a host to connect after a resume, and after a new sandbox (ms). */
  resumeWaitMs?: number;
  createWaitMs?: number;
  pollMs?: number;
  /** After a make or a resume, how long a 502 "host stream failed" is retried (ms, default 30 s), and the delay. */
  freshMs?: number;
  retryDelayMs?: number;
  /** The clock (ms since the epoch) of the connect wait and of the fresh window; tests set it. Default: Date.now. */
  now?: () => number;
}

export interface Hello {
  name: string;
  endpointId: string;
  joinToken?: string | null;
}

const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

export class HostError extends Error {}

export class Hosts {
  private readonly fetchImpl: Fetch;
  private readonly log: (line: string) => void;
  private readonly pending = new Map<string, Promise<void>>();
  /** When each host connected after a make or a resume (ms since the epoch). */
  private readonly started = new Map<string, number>();
  private gatewayId: Promise<string> | null = null;
  private readonly now: () => number;

  constructor(private readonly options: HostsOptions) {
    this.now = options.now ?? Date.now;
    this.fetchImpl = options.fetch ?? ((input, init) => fetch(input, init));
    this.log = options.log ?? ((line) => console.error(line));
  }

  /** The name of the host of this upstream and owner (a sandbox for each). */
  static hostName(upstream: string, owner: string): string {
    return `h-${sha256(`${upstream}\n${owner}`).slice(0, 32)}`;
  }

  /** The version of an upstream's configuration for its stored tool list: any change of the upstream drops the list. */
  static toolsVersion(upstream: UpstreamConfig): string {
    return sha256(JSON.stringify(upstream)).slice(0, 32);
  }

  /** The last tool list a host of this upstream gave, for this configuration; null when there is none (or it fails). */
  storedTools(upstream: UpstreamConfig): UpstreamTool[] | null {
    try {
      return this.options.store.tools(upstream.name, Hosts.toolsVersion(upstream));
    } catch (error) {
      this.log(`hosts: the stored tools of ${upstream.name} could not be read: ${error instanceof Error ? error.message : "unknown error"}`);
      return null;
    }
  }

  /** Keep the tool list a host of this upstream gave (it survives a restart of switchboard). Never throws. */
  async storeTools(upstream: UpstreamConfig, tools: UpstreamTool[]): Promise<void> {
    try {
      if (await this.options.store.setTools(upstream.name, Hosts.toolsVersion(upstream), tools)) {
        this.log(`hosts: stored ${tools.length} tools of ${upstream.name}`);
      }
    } catch (error) {
      this.log(`hosts: the tools of ${upstream.name} could not be stored: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  }

  /** The address and the fetch of the upstream for this owner: through the gateway, with a resume when offline. */
  route(upstream: UpstreamConfig, owner: string): { url: URL; fetch: Fetch } {
    const name = Hosts.hostName(upstream.name, owner);
    const inner = new URL(upstream.url);
    const url = new URL(`${this.options.gatewayUrl.replace(/\/+$/, "")}/h/${name}${inner.pathname}${inner.search}`);
    const routed: Fetch = async (input, init) => {
      const first = await this.send(name, input, init);
      if (first.status !== 503 || first.headers.get("x-mcp-host") !== "offline") return first;
      await first.body?.cancel().catch(() => {});
      await this.ensure(upstream, owner);
      return this.send(name, input, init);
    };
    return { url, fetch: routed };
  }

  /** One call through the gateway; a 502 "host stream failed" of a host made or resumed just now is sent once more. */
  private async send(name: string, input: Parameters<Fetch>[0], init: Parameters<Fetch>[1]): Promise<Response> {
    const response = await this.fetchImpl(input, init);
    if (response.status !== 502) return response;
    const started = this.started.get(name);
    if (started === undefined) return response;
    if (this.now() - started > (this.options.freshMs ?? 30_000)) {
      this.started.delete(name);
      return response;
    }
    const error = await response
      .clone()
      .json()
      .then((body) => (body as { error?: unknown }).error)
      .catch(() => undefined);
    if (error !== "host stream failed") return response;
    await response.body?.cancel().catch(() => {});
    this.log(`hosts: ${name} failed a stream just after its start; one more try`);
    await Bun.sleep(this.options.retryDelayMs ?? 1_000);
    return this.fetchImpl(input, init);
  }

  /** Make the sandbox, or resume it, and wait until its host is connected. One at a time for each host. */
  ensure(upstream: UpstreamConfig, owner: string): Promise<void> {
    const name = Hosts.hostName(upstream.name, owner);
    let work = this.pending.get(name);
    if (!work) {
      work = this.ensureNow(upstream, owner, name).finally(() => this.pending.delete(name));
      this.pending.set(name, work);
    }
    return work;
  }

  private async ensureNow(upstream: UpstreamConfig, owner: string, name: string): Promise<void> {
    const host = upstream.host;
    if (!host) throw new HostError(`upstream ${upstream.name} has no host`);
    if (await this.connected(name)) return;
    const row = this.options.store.get(name);
    let made = false;
    if (row?.sandboxId && (await this.options.sandboxes.resume(host, row.sandboxId)) === "running") {
      this.log(`hosts: resumed ${name} (${upstream.name})`);
    } else {
      const token = randomBytes(24).toString("base64url");
      await this.options.store.start(name, upstream.name, owner, sha256(token));
      const id = await this.options.sandboxes.create(
        host,
        { "switchboard-host": name, "switchboard-upstream": upstream.name },
        { GATEWAY_ID: await this.endpointId(), HOST_NAME: name, JOIN_TOKEN: token },
      );
      await this.options.store.setSandbox(name, id);
      made = true;
      this.log(`hosts: made sandbox ${id} for ${name} (${upstream.name})`);
    }
    const wait = made ? (this.options.createWaitMs ?? 180_000) : (this.options.resumeWaitMs ?? 60_000);
    const until = this.now() + wait;
    while (this.now() < until) {
      if (await this.connected(name)) {
        this.started.set(name, this.now());
        return;
      }
      await Bun.sleep(this.options.pollMs ?? 500);
    }
    throw new HostError(`the MCP host of ${upstream.name} did not connect in ${Math.round(wait / 1000)} s`);
  }

  /** The hello check for the gateway: a known host, and the pinned endpoint ID or the one-time join token. */
  async hello(hello: Hello): Promise<boolean> {
    const row = this.options.store.get(hello.name);
    if (!row) return false;
    if (row.endpointId) return row.endpointId === hello.endpointId;
    if (!hello.joinToken || !row.joinTokenHash) return false;
    const given = Buffer.from(sha256(hello.joinToken));
    if (!timingSafeEqual(given, Buffer.from(row.joinTokenHash))) return false;
    const pinned = await this.options.store.pin(hello.name, row.joinTokenHash, hello.endpointId);
    if (pinned) this.log(`hosts: pinned ${hello.name} to ${hello.endpointId.slice(0, 12)}`);
    return pinned;
  }

  private async connected(name: string): Promise<boolean> {
    try {
      const response = await this.fetchImpl(`${this.options.gatewayUrl.replace(/\/+$/, "")}/hosts/${name}`, { signal: AbortSignal.timeout(5_000) });
      return response.ok && ((await response.json()) as { connected?: boolean }).connected === true;
    } catch {
      return false;
    }
  }

  /** The iroh endpoint ID of the gateway (the GATEWAY_ID of the hosts). */
  private endpointId(): Promise<string> {
    if (!this.gatewayId) {
      this.gatewayId = this.fetchImpl(`${this.options.gatewayUrl.replace(/\/+$/, "")}/info`, { signal: AbortSignal.timeout(5_000) })
        .then(async (response) => {
          if (!response.ok) throw new HostError(`the tunnel gateway answered ${response.status}`);
          const id = ((await response.json()) as { endpointId?: string }).endpointId;
          if (!id) throw new HostError("the tunnel gateway gave no endpoint ID");
          return id;
        })
        .catch((error: unknown) => {
          this.gatewayId = null;
          throw error instanceof HostError ? error : new HostError("the tunnel gateway does not answer");
        });
    }
    return this.gatewayId;
  }
}

/**
 * The control listener for the gateway (on 127.0.0.1 only): `POST /internal/hosts/hello` with
 * `{ name, endpointId, joinToken }`. 204: the host may connect. 403: it may not.
 */
export function controlHandler(hosts: Hosts, token?: string): (request: Request) => Promise<Response> {
  return async (request) => {
    const url = new URL(request.url);
    if (request.method !== "POST" || url.pathname !== "/internal/hosts/hello") return new Response("not found", { status: 404 });
    if (token) {
      const given = Buffer.from(request.headers.get("authorization") ?? "");
      const expected = Buffer.from(`Bearer ${token}`);
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) return new Response("no", { status: 401 });
    }
    let body: Hello;
    try {
      body = (await request.json()) as Hello;
    } catch {
      return new Response("bad request", { status: 400 });
    }
    if (typeof body?.name !== "string" || typeof body.endpointId !== "string") return new Response("bad request", { status: 400 });
    const ok = await hosts.hello(body);
    return new Response(null, { status: ok ? 204 : 403 });
  };
}
