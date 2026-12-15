/**
 * The entry point. Development: `SWITCHBOARD_DEV_AUTH=1 bun src/main.ts` (see README.md, "Configuration").
 */
import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import pkg from "../package.json" with { type: "json" };
import { LogAuditSink, TeeAuditSink } from "./audit.ts";
import { Authenticators, DevAuth, EntraAgentAuth, EntraUserAuth, parseIdentities, SandRelayAuth, USER_SCOPE, type Authenticator } from "./auth.ts";
import { loadConfig, parseConfig, type Config } from "./config.ts";
import { migrateDb, openSqliteFile, SqliteDb, type Db } from "./db.ts";
import { LibsqlDb } from "./db-libsql.ts";
import { Gateway } from "./gateway.ts";
import { AzureSandboxApi, controlHandler, HostStore, Hosts, managedIdentityCredential } from "./hosts.ts";
import { OAuthDiscovery } from "./discovery.ts";
import { OAuthFlows, oauthClients } from "./oauth.ts";
import { entraClientAuth, entraOAuthClients, keyVaultSigner, ManagedIdentity, TokenBroker, type EntraClientSettings } from "./tokens.ts";
import { BlobLock, Handoff, LitestreamReplica } from "./handoff/index.ts";
import { Sealer } from "./seal.ts";
import { publicUrlFrom, storeFrom, waitUntilReady, type StoreSettings } from "./startup.ts";
import { router, type ProtectedResource, type WebOptions } from "./server.ts";
import { KeyVaultKeyStore, type KeyStore } from "./keys.ts";
import { startPlatformStatus } from "./platform.ts";
import { KeyVaultSecretStore, SealedSecretStore, type SecretStore } from "./secrets.ts";
import { ConfigStore, SqliteAuditSink, SqliteCredentialStore } from "./store.ts";

const env = process.env;
const dev = env.SWITCHBOARD_DEV_AUTH === "1";
// The public address and the store: checked before anything else starts.
let publicUrl: string | null;
let store: StoreSettings;
try {
  publicUrl = publicUrlFrom(env, dev);
  store = storeFrom(env, dev);
} catch (error) {
  console.error(`switchboard does not start: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}

// The database. sqliteless (SWITCHBOARD_DB_URL): a Hrana client, and nothing of the file store: no file, no
// Litestream, no lease. Else the file; with a replica account (a deploy), Litestream in Blob Storage and the one-writer
// handoff.
let db: Db;
let handoff: Handoff<Database> | undefined;
if (store.kind === "sqliteless") {
  const remote = LibsqlDb.open(store);
  // The migrations run here, as for a plain file; the database service keeps the data.
  await migrateDb(remote);
  db = remote;
} else {
  if (store.path !== ":memory:") mkdirSync(dirname(store.path), { recursive: true });
  if (store.replica) {
    const replica = store.replica;
    const started = new Handoff<Database>({
      lock: new BlobLock(replica),
      replica: new LitestreamReplica(replica),
      path: store.path,
      // Only the writer runs this, so only one process makes or changes the tables.
      openWriter: openSqliteFile,
    });
    await started.start();
    // A new deploy has no copy yet: wait for the lease (the writer) before the configuration is read (startup.ts).
    await waitUntilReady(started);
    handoff = started;
    db = new SqliteDb(() => started.read(), () => started.write(), () => void started.close());
  } else {
    db = SqliteDb.open(store.path);
  }
}

// The configuration: the database, or on the first start the seed (SWITCHBOARD_CONFIG_JSON, else the file).
const configs = new ConfigStore(db);
const seed = (): Config => {
  if (env.SWITCHBOARD_CONFIG_JSON) return parseConfig(JSON.parse(env.SWITCHBOARD_CONFIG_JSON));
  throw new Error("the database has no configuration: set SWITCHBOARD_CONFIG_JSON or SWITCHBOARD_CONFIG (a file)");
};
let config: Config;
const stored = await configs.current();
if (stored) {
  config = stored;
} else if (!env.SWITCHBOARD_CONFIG_JSON) {
  const file = await loadConfig(env.SWITCHBOARD_CONFIG ?? "switchboard.json");
  config = await configs.currentOrSeed(() => file);
} else {
  config = await configs.currentOrSeed(seed);
}

let sealKey = env.SWITCHBOARD_SEAL_KEY;
if (!sealKey) {
  if (!dev) throw new Error("set SWITCHBOARD_SEAL_KEY (base64 of 32 bytes), or SWITCHBOARD_DEV_AUTH=1");
  sealKey = Sealer.newKey();
  console.error("SWITCHBOARD_SEAL_KEY is not set: a key for this run only. Stored credentials will not open after a restart.");
}
const sealer = await Sealer.fromBase64(sealKey);
const credentials = new SqliteCredentialStore(db, sealer);
const auditStore = new SqliteAuditSink(db);
const auditDays = Number(env.SWITCHBOARD_AUDIT_DAYS ?? 90);
const prune = () =>
  auditStore
    .prune(auditDays)
    .then((removed) => {
      if (removed > 0) console.error(`audit: removed ${removed} record(s) older than ${auditDays} days`);
    })
    .catch((error: unknown) => console.error(`audit: prune failed: ${error instanceof Error ? error.message : "unknown error"}`));
void prune();
setInterval(prune, 6 * 3_600_000).unref();

const adapters: Authenticator[] = [];
// The agent identities: the same JSON as Sand's SAND_IDENTITIES.
const identities = parseIdentities(env.SWITCHBOARD_IDENTITIES);
const managedIdentity = ManagedIdentity.fromEnv(env);
// Admin-managed secrets and keys: in switchboard's own Key Vault in Azure; with no vault (a local run) the secrets are
// sealed in SQLite, and there are no managed keys.
let secrets: SecretStore;
let keys: KeyStore | undefined;
if (env.SWITCHBOARD_SECRETS_VAULT) {
  if (!managedIdentity) throw new Error("SWITCHBOARD_SECRETS_VAULT needs a managed identity");
  secrets = new KeyVaultSecretStore(env.SWITCHBOARD_SECRETS_VAULT, managedIdentity);
  keys = new KeyVaultKeyStore(env.SWITCHBOARD_SECRETS_VAULT, managedIdentity);
} else {
  secrets = new SealedSecretStore(db, sealer);
}
let entraClient: EntraClientSettings | null = null;
let protectedResource: ProtectedResource | undefined;
let webSignIn: WebOptions["signIn"] = null;
if (dev) {
  console.error("SWITCHBOARD_DEV_AUTH=1: the caller headers are trusted with no token. Development only.");
  adapters.push(new DevAuth());
} else {
  const tenantId = env.SWITCHBOARD_TENANT_ID;
  const audience = env.SWITCHBOARD_AUDIENCE;
  if (!tenantId || !audience) throw new Error("set SWITCHBOARD_TENANT_ID and SWITCHBOARD_AUDIENCE, or SWITCHBOARD_DEV_AUTH=1");
  // The sand interface: on when Sand's managed identity is known.
  if (env.SWITCHBOARD_SAND_APP_ID) adapters.push(new SandRelayAuth({ tenantId, audience, callerAppId: env.SWITCHBOARD_SAND_APP_ID, identities }));
  // An agent identity's own app token (an agent runtime that is not sand).
  if (identities.length > 0) adapters.push(new EntraAgentAuth({ tenantId, audience, identities }));
  // Switchboard's API app as the client of on-behalf-of and of the Entra connect, when it has a client credential.
  const clientAuth = entraClientAuth(env, managedIdentity);
  if (clientAuth) entraClient = { tenantId, clientId: audience.replace(/^api:\/\//, ""), clientAuth };
  // The direct interface: on unless turned off.
  if (env.SWITCHBOARD_DIRECT !== "0") {
    adapters.push(new EntraUserAuth({ tenantId, audience }));
    const api = audience.startsWith("api://") ? audience : `api://${audience}`;
    // The web app signs in with SWITCHBOARD_WEB_CLIENT_ID, else with the API app itself (with a SPA redirect URI).
    webSignIn = { tenantId, clientId: env.SWITCHBOARD_WEB_CLIENT_ID ?? api.replace(/^api:\/\//, ""), scope: `${api}/${USER_SCOPE}` };
    protectedResource = { tenantId, scope: `${api}/${USER_SCOPE}` };
  }
  if (adapters.length === 0) throw new Error("no interface is on: set SWITCHBOARD_SAND_APP_ID or leave SWITCHBOARD_DIRECT on");
}

// The built web app: SWITCHBOARD_WEB_DIR, else web/dist when it is there.
const builtWeb = join(import.meta.dir, "..", "web", "dist");
const webDir = env.SWITCHBOARD_WEB_DIR ?? (existsSync(join(builtWeb, "index.html")) ? builtWeb : null);
const discovery = new OAuthDiscovery(credentials);
const oauth = new OAuthFlows({
  db,
  credentials,
  clients: oauthClients(env, entraClient ? entraOAuthClients(entraClient) : undefined, discovery.client, secrets),
  secrets,
});
const tokens = new TokenBroker({
  oauth,
  entra: entraClient,
  tenantId: env.SWITCHBOARD_TENANT_ID ?? null,
  signer: managedIdentity ? keyVaultSigner(managedIdentity) : null,
  managedIdentity: ManagedIdentity.byClientId(env),
});
// MCP hosts in sandboxes (docs/mcp-hosts.md): on when the tunnel gateway runs next to switchboard.
let hosts: Hosts | undefined;
if (env.SWITCHBOARD_MCP_GATEWAY) {
  const credential = managedIdentity
    ? managedIdentityCredential(managedIdentity)
    : new (await import("@azure/identity")).DefaultAzureCredential();
  hosts = new Hosts({ store: new HostStore(db), sandboxes: new AzureSandboxApi(credential), gatewayUrl: env.SWITCHBOARD_MCP_GATEWAY });
  const control = Bun.serve({
    hostname: "127.0.0.1",
    port: Number(env.SWITCHBOARD_CONTROL_PORT ?? 8093),
    fetch: controlHandler(hosts, env.SWITCHBOARD_CONTROL_TOKEN),
  });
  console.error(`MCP hosts: the gateway is ${env.SWITCHBOARD_MCP_GATEWAY}; the hello check is on 127.0.0.1:${control.port}`);
}
const gateway = new Gateway({ config, credentials, tokens, audit: new TeeAuditSink([auditStore, new LogAuditSink()]), secrets, ...(hosts ? { hosts } : {}) });
// A change from the admin API is served at once; this picks up a change that another revision made (during a deploy).
let loadedVersion = await configs.latestId();
setInterval(async () => {
  try {
    const id = await configs.latestId();
    if (id === loadedVersion) return;
    const latest = await configs.current();
    loadedVersion = id;
    if (latest) gateway.reload(latest);
  } catch (error) {
    console.error(`config: the reload failed: ${error instanceof Error ? error.message : "unknown error"}`);
  }
}, 15_000).unref();

const server = Bun.serve({
  port: Number(env.PORT ?? 8080),
  fetch: router({
    ...(publicUrl ? { publicUrl } : {}),
    auth: new Authenticators(adapters),
    gateway,
    config,
    credentials,
    audit: auditStore,
    oauth,
    configs,
    identities,
    ...(dev || webSignIn ? { web: { dir: webDir, signIn: webSignIn } } : {}),
    secrets,
    ...(keys ? { keys } : {}),
    version: pkg.version,
    image: env.SWITCHBOARD_IMAGE_TAG ?? null,
    ...(handoff ? { ready: () => ({ ready: handoff.ready, role: handoff.role, epoch: handoff.epoch }) } : {}),
    ...(protectedResource ? { protectedResource } : {}),
  }),
});
console.error(
  `switchboard ${pkg.version} on :${server.port}: ${config.upstreams.length} upstream(s), interfaces ${adapters.map((a) => a.name).join(", ")}, ` +
    `database ${store.kind === "sqliteless" ? "sqliteless (Hrana)" : handoff ? "sqlite with a copy in Blob Storage" : store.path}`,
);

// The platform dashboard's status endpoint (platform ADR 0009). Optional: off without PLATFORM_STATUS_KEY and
// PLATFORM_DASHBOARD_IDS; never throws; not awaited.
const platformStatus = startPlatformStatus({
  version: pkg.version,
  store: store.kind,
  upstreams: () => gateway.config.upstreams.length,
  ...(handoff ? { handoff: () => ({ ready: handoff.ready, role: handoff.role }) } : {}),
});

// A deploy stops the old revision: refuse new writes, sync, release the lease. Reads go on until the end.
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  await auditStore.flush().catch(() => {});
  await handoff?.release().catch(() => {});
  await platformStatus.close();
  server.stop();
  await db.close().catch(() => {});
  process.exit(0);
};
process.on("SIGTERM", () => void stop());
process.on("SIGINT", () => void stop());
