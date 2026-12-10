/**
 * platform-status: a product's side of the platform dashboard (platform ADR 0009). One file, no dependencies.
 * Copy it into the product (for example `src/vendor/platform-status.ts`) and keep the header version.
 *
 *   platform-status 1 · protocol platform/status/1 · source nquandt/platform dashboard/status/platform-status.ts
 *
 * Two parts:
 *
 * 1. `startStatusResponder()`: an iroh endpoint that answers the dashboard with the product's status. It is
 *    optional in every way. It is off when PLATFORM_STATUS_KEY or PLATFORM_DASHBOARD_IDS is not set, when the
 *    package `@number0/iroh` is not installed or cannot load, and when the endpoint cannot bind. It never throws,
 *    never rejects, and the product does not wait for it. The dashboard does not have to exist.
 *    Nothing here calls the dashboard: it dials the product, and only while both are awake. So the responder
 *    does not keep a scaled-to-zero product awake, and does not wake the dashboard.
 *
 * 2. `bun platform-status.ts register ...`: the step of a release workflow that tells the dashboard about a deploy.
 *    It exits 0 when the dashboard cannot be reached (unless --strict), so a deploy never fails because of it.
 *
 * Environment of the responder:
 * - PLATFORM_STATUS_KEY: the secret key of the product's status endpoint, 64 hexadecimal characters. Keep it in
 *   the product's Key Vault, so that the endpoint ID does not change.
 * - PLATFORM_DASHBOARD_IDS: the endpoint IDs (hex) that may ask for the status, separated by commas: the
 *   dashboard's `GET /v1/version` gives its `endpointId`. Other callers are refused.
 */

// ---------------------------------------------------------------------------------------------- the protocol

export const STATUS_ALPN = "platform/status/1";
/** The largest request or reply, in bytes. */
export const MAX_MESSAGE = 64 * 1024;

export type CheckState = "ok" | "warn" | "fail";

/**
 * One health or dependency check. A check reports what the product already knows (its last call to the other
 * product, the state of its store). It must not call another product to answer: that call would wake it.
 */
export interface Check {
  /** For example "store" or "dependency:switchboard". */
  name: string;
  state: CheckState;
  detail?: string;
  /** When the product last saw this state (ISO 8601). */
  at?: string;
}

/** The request: the dashboard writes it and finishes its side of the stream. */
export interface StatusRequest {
  protocol: 1;
}

/** The reply: the product writes it and finishes its side of the stream. */
export interface StatusReply {
  protocol: 1;
  product: string;
  version: string;
  /** The API version, as in `GET /v1/version`. */
  api?: number;
  /** As in `GET /v1/version`: `{ sand: { version: ">=0.19.1", api: 1 } }`. */
  requires?: Record<string, { version: string; api?: number }>;
  /** When this process started (ISO 8601). */
  startedAt: string;
  checks: Check[];
}

// ------------------------------------------------------------------------------------------------ the keys

const PKCS8_ED25519 = "302e020100300506032b657004220420";

/** The endpoint ID (hex) of an iroh secret key (hex): its ed25519 public key. Needs no iroh. */
export async function endpointIdFromKey(secretHex: string): Promise<string> {
  const key = parseHexKey(secretHex);
  if (!key) throw new Error("the key is not 64 hexadecimal characters");
  const { createPrivateKey, createPublicKey } = await import("node:crypto");
  const privateKey = createPrivateKey({ key: Buffer.from(PKCS8_ED25519 + key, "hex"), format: "der", type: "pkcs8" });
  const spki = createPublicKey(privateKey).export({ format: "der", type: "spki" });
  return Buffer.from(spki.subarray(spki.length - 32)).toString("hex");
}

function parseHexKey(value: string | undefined): string | null {
  const key = (value ?? "").trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(key) ? key : null;
}

// ------------------------------------------------------------------------------------------- the responder

export interface ResponderOptions {
  product: string;
  version: string;
  api?: number;
  requires?: StatusReply["requires"];
  /** The checks. Keep it fast: the dashboard waits a few seconds at most. Errors become a failed check. */
  checks?: () => Check[] | Promise<Check[]>;
  /** Default: process.env. */
  env?: Record<string, string | undefined>;
  /** Default: console.log. One line for each state change, never a stack. */
  log?: (line: string) => void;
  /** Default: `import("@number0/iroh")`. Tests give their own. */
  loadIroh?: () => Promise<unknown>;
}

export type ResponderState = "off" | "starting" | "on" | "failed" | "closed";

export interface StatusResponder {
  /** Why the responder is in its state, for logs and tests. */
  readonly reason: string;
  readonly state: ResponderState;
  /** The endpoint ID (hex) when the state is "on". */
  readonly endpointId: string | null;
  /** Resolves when the responder is on, failed or off. Never rejects. */
  readonly ready: Promise<void>;
  /** Stops the endpoint. Never rejects. */
  close(): Promise<void>;
}

/** Starts the responder in the background. Returns at once; never throws. */
export function startStatusResponder(options: ResponderOptions): StatusResponder {
  const log = options.log ?? ((line: string) => console.log(line));
  const env = options.env ?? process.env;
  const startedAt = new Date().toISOString();
  let state: ResponderState = "starting";
  let reason = "starting";
  let endpointId: string | null = null;
  let endpoint: { close(): Promise<void> } | null = null;

  let markReady: () => void = () => {};
  const ready = new Promise<void>((resolve) => (markReady = resolve));
  const set = (next: ResponderState, why: string) => {
    state = next;
    reason = why;
    markReady();
    try {
      log(`platform-status: ${next}: ${why}`);
    } catch {
      // A broken logger does not stop the responder.
    }
  };

  const run = async () => {
    const key = parseHexKey(env.PLATFORM_STATUS_KEY);
    const allowed = (env.PLATFORM_DASHBOARD_IDS ?? "")
      .split(",")
      .map((id) => id.trim().toLowerCase())
      .filter(Boolean);
    if (!env.PLATFORM_STATUS_KEY && !allowed.length) return set("off", "PLATFORM_STATUS_KEY is not set");
    if (!key) return set("off", "PLATFORM_STATUS_KEY is not 64 hexadecimal characters");
    if (!allowed.length) return set("off", "PLATFORM_DASHBOARD_IDS is not set");

    let iroh: IrohModule;
    try {
      iroh = (await (options.loadIroh ?? loadIroh)()) as IrohModule;
      if (typeof iroh?.Endpoint?.bind !== "function") throw new Error("the module has no Endpoint.bind");
    } catch (error) {
      return set("off", `@number0/iroh cannot load (${message(error)})`);
    }

    const alpn = bytes(STATUS_ALPN);
    const ep = await iroh.Endpoint.bind({ secretKey: [...Buffer.from(key, "hex")], alpns: [alpn] });
    endpoint = ep;
    if (state === "closed") return void (await ep.close().catch(() => {}));
    endpointId = ep.id().toString();
    set("on", `endpoint ${endpointId}, answers ${allowed.length} dashboard ID(s)`);

    const reply = async (): Promise<StatusReply> => {
      let checks: Check[];
      try {
        checks = (await withTimeout(Promise.resolve(options.checks?.() ?? []), 3000, "the checks took more than 3 s")).map(cleanCheck);
      } catch (error) {
        checks = [{ name: "checks", state: "fail", detail: message(error) }];
      }
      return {
        protocol: 1,
        product: options.product,
        version: options.version,
        ...(options.api === undefined ? {} : { api: options.api }),
        ...(options.requires ? { requires: options.requires } : {}),
        startedAt,
        checks,
      };
    };

    // The accept loop. Each connection is handled on its own; an error in one does not stop the loop.
    while (state === "on") {
      const incoming = await ep.acceptNext();
      if (!incoming) break; // the endpoint closed
      void serve(incoming, allowed, reply).catch(() => {});
    }
  };

  run().then(
    () => {
      if (state === "starting" || state === "on") set("closed", "the endpoint closed");
    },
    (error) => {
      if (state !== "closed") set("failed", message(error));
    },
  );

  return {
    get reason() {
      return reason;
    },
    get state() {
      return state;
    },
    get endpointId() {
      return endpointId;
    },
    ready,
    async close() {
      if (state === "off" || state === "closed") return;
      set("closed", "closed by the product");
      await endpoint?.close().catch(() => {});
    },
  };
}

async function serve(
  incoming: IrohIncoming,
  allowed: string[],
  reply: () => Promise<StatusReply>,
): Promise<void> {
  const connection = await (await incoming.accept()).connect();
  const caller = connection.remoteId().toString().toLowerCase();
  if (!allowed.includes(caller)) {
    connection.close(1n, bytes("not allowed"));
    return;
  }
  try {
    const stream = await withTimeout(connection.acceptBi(), 5000, "no stream");
    const request = JSON.parse(Buffer.from(await stream.recv.readToEnd(MAX_MESSAGE)).toString("utf8")) as StatusRequest;
    if (request?.protocol !== 1) throw new Error("unknown protocol");
    await stream.send.writeAll(bytes(JSON.stringify(await reply())));
    await stream.send.finish();
    await withTimeout(connection.closed(), 5000, "").catch(() => {});
  } finally {
    connection.close(0n, []);
  }
}

function cleanCheck(check: Check): Check {
  const state: CheckState = check?.state === "ok" || check?.state === "warn" ? check.state : "fail";
  return {
    name: String(check?.name ?? "check").slice(0, 100),
    state,
    ...(check?.detail ? { detail: String(check.detail).slice(0, 500) } : {}),
    ...(check?.at ? { at: String(check.at).slice(0, 40) } : {}),
  };
}

// ---------------------------------------------------------------------------------- the iroh shape we use

/** The part of `@number0/iroh` (1.x) that this file uses. Typed here, so the product needs no iroh types. */
export interface IrohModule {
  Endpoint: {
    bind(options?: { secretKey?: number[]; alpns?: number[][]; bindAddr?: string }, relayMode?: unknown): Promise<IrohEndpoint>;
  };
  EndpointAddr: new (id: unknown, relayUrl?: string | null, addresses?: string[] | null) => unknown;
  EndpointId: { fromString(value: string): unknown };
}
export interface IrohEndpoint {
  id(): { toString(): string };
  boundSockets(): string[];
  online(): Promise<void>;
  acceptNext(): Promise<IrohIncoming | null>;
  connect(address: unknown, alpn: number[]): Promise<IrohConnection>;
  close(): Promise<void>;
}
interface IrohIncoming {
  accept(): Promise<{ connect(): Promise<IrohConnection> }>;
}
export interface IrohConnection {
  remoteId(): { toString(): string };
  openBi(): Promise<IrohStream>;
  acceptBi(): Promise<IrohStream>;
  closed(): Promise<string>;
  close(code: bigint, reason: number[]): void;
}
interface IrohStream {
  send: { writeAll(data: number[]): Promise<void>; finish(): Promise<void> };
  recv: { readToEnd(limit: number): Promise<number[]> };
}

async function loadIroh(): Promise<unknown> {
  // A variable, so that a product without the package still type-checks and bundles.
  const name = "@number0/iroh";
  return import(name);
}

function bytes(text: string): number[] {
  return [...Buffer.from(text, "utf8")];
}

function message(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.split("\n")[0]!.slice(0, 300);
}

function withTimeout<T>(promise: Promise<T>, ms: number, why: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(why || `timeout after ${ms} ms`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

// ------------------------------------------------------------------------------------- register (the CLI)

export interface Registration {
  product: string;
  version: string;
  /** The product's public URL. */
  url?: string;
  commit?: string;
  /** The workflow run that deployed. */
  runUrl?: string;
  /** The status endpoint ID (hex). */
  endpointId?: string;
  api?: number;
  requires?: StatusReply["requires"];
  /** Links for the dashboard: name → URL. */
  links?: Record<string, string>;
}

const USAGE = `usage: bun platform-status.ts register --dashboard <url> --product <name> [options]
  --dashboard <url>        the dashboard (default $PLATFORM_DASHBOARD_URL)
  --audience <uri>         the dashboard's Entra app ID URI, for the token (default $PLATFORM_DASHBOARD_AUDIENCE)
  --token <jwt>            a token instead of "az account get-access-token" (default $PLATFORM_TOKEN)
  --product <name>         for example "agentplane"
  --version <v>            default: the version in package.json
  --url <url>              the product's URL; its GET /v1/version gives api and requires
  --commit <sha>           default $GITHUB_SHA
  --run-url <url>          default: the GitHub Actions run of $GITHUB_*
  --link <name>=<url>      a link on the dashboard; repeat it
  --status-key-hex <hex>   gives the endpoint ID (default $PLATFORM_STATUS_KEY)
  --endpoint-id <hex>      the endpoint ID itself
  --strict                 exit 1 when the dashboard cannot be reached (default: warn and exit 0)`;

export async function registerMain(argv: string[], env: Record<string, string | undefined> = process.env): Promise<number> {
  const args = parseArgs(argv);
  const strict = args.flags.has("strict");
  const warn = (text: string) => {
    console.log(`::warning title=platform-status::${text}`);
    return strict ? 1 : 0;
  };
  const dashboard = (args.one("dashboard") ?? env.PLATFORM_DASHBOARD_URL ?? "").replace(/\/+$/, "");
  const product = args.one("product");
  if (!product) {
    console.error(USAGE);
    return 2;
  }
  if (!dashboard) return warn("no dashboard URL: nothing registered");

  try {
    const version = args.one("version") ?? (await packageVersion());
    const url = args.one("url");
    const live = url ? await fetchJson(`${url.replace(/\/+$/, "")}/v1/version`, 30_000).catch(() => null) : null;
    const keyHex = args.one("status-key-hex") ?? env.PLATFORM_STATUS_KEY;
    const endpointId = args.one("endpoint-id") ?? (keyHex ? await endpointIdFromKey(keyHex) : undefined);
    const links = Object.fromEntries(
      args.many("link").map((pair) => {
        const at = pair.indexOf("=");
        if (at < 1) throw new Error(`--link ${pair}: use <name>=<url>`);
        return [pair.slice(0, at), pair.slice(at + 1)];
      }),
    );
    const runUrl =
      args.one("run-url") ??
      (env.GITHUB_SERVER_URL && env.GITHUB_REPOSITORY && env.GITHUB_RUN_ID
        ? `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`
        : undefined);
    const body: Registration = {
      product,
      version,
      ...(url ? { url } : {}),
      ...((args.one("commit") ?? env.GITHUB_SHA) ? { commit: args.one("commit") ?? env.GITHUB_SHA } : {}),
      ...(runUrl ? { runUrl } : {}),
      ...(endpointId ? { endpointId } : {}),
      ...(typeof live?.api === "number" ? { api: live.api } : {}),
      ...(live?.requires && typeof live.requires === "object" ? { requires: live.requires } : {}),
      ...(Object.keys(links).length ? { links } : {}),
    };
    const token = args.one("token") ?? env.PLATFORM_TOKEN ?? (await azToken(args.one("audience") ?? env.PLATFORM_DASHBOARD_AUDIENCE));
    // The dashboard scales to zero: the first request can wait for it to start.
    const response = await fetch(`${dashboard}/v1/deployments`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(90_000),
    });
    if (!response.ok) return warn(`the dashboard answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
    console.log(`platform-status: registered ${product} ${version} with ${dashboard}`);
    return 0;
  } catch (error) {
    return warn(`not registered: ${message(error)}`);
  }
}

async function azToken(audience: string | undefined): Promise<string> {
  if (!audience) throw new Error("no token: give --token, or --audience for az");
  const proc = Bun.spawn(["az", "account", "get-access-token", "--resource", audience, "--query", "accessToken", "-o", "tsv"], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  if (code !== 0) throw new Error(`az account get-access-token: ${err.trim().split("\n")[0]}`);
  return out.trim();
}

async function packageVersion(): Promise<string> {
  const pkg = (await Bun.file("package.json").json()) as { version?: string };
  if (!pkg.version) throw new Error("package.json has no version: give --version");
  return pkg.version;
}

async function fetchJson(url: string, ms: number): Promise<Record<string, any>> {
  const response = await fetch(url, { signal: AbortSignal.timeout(ms) });
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return (await response.json()) as Record<string, any>;
}

function parseArgs(argv: string[]) {
  const values = new Map<string, string[]>();
  const flags = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) continue;
    const name = arg.slice(2);
    if (name === "strict") {
      flags.add(name);
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined) throw new Error(`${arg} needs a value`);
    values.set(name, [...(values.get(name) ?? []), value]);
    i++;
  }
  return { flags, one: (name: string) => values.get(name)?.at(-1), many: (name: string) => values.get(name) ?? [] };
}

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "register") process.exit(await registerMain(rest));
  if (command === "endpoint-id") {
    console.log(await endpointIdFromKey(rest[0] ?? process.env.PLATFORM_STATUS_KEY ?? ""));
    process.exit(0);
  }
  console.error(`${USAGE}\n       bun platform-status.ts endpoint-id [<secret key hex>]`);
  process.exit(2);
}
