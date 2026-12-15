#!/usr/bin/env bun
/**
 * Deploy switchboard to Azure Container Apps (docs/deploy.md).
 *
 *   bun scripts/deploy.ts --config /path/outside/repo/switchboard-poc.json
 *   bun scripts/deploy.ts --config <profile> --dry-run      # print the plan, call nothing
 *   bun scripts/deploy.ts --config <profile> --build local  # no CI: build missing images with the local docker buildx
 *
 * The profile style of sand and orchestra: defaults < profile < flags. A profile has identifiers and paths, never a
 * credential; an unknown field is refused. Keep it outside the repository.
 *
 * The lowest cost, as Orchestra's default deploy: a SQLite file on the container's own disk that Litestream keeps in
 * Blob Storage, and a service that sleeps when there are no requests (min replicas 0, max 1). During a deploy the old
 * and the new revision run together; a blob lease selects the one writer (src/handoff).
 *
 * Azure CLI steps and the Bicep module infra/switchboard.bicep, each safe to run again:
 * 1. Entra: the EXISTING switchboard API app registration (entraApiClientId). The script never makes a registration.
 *    It checks the identifier api://<client ID>, the delegated scope Switchboard.Use and the app role Switchboard.Relay.
 *    Then the images (step 5) are checked, before the first change in Azure.
 * 2. Base resources: the resource group, a Log Analytics workspace and a Container Apps environment.
 * 3. The module, first step: a user-assigned identity, a storage account (no shared keys, no
 *    public blobs) with the container "sqlite", switchboard's own Key Vault (Azure RBAC, soft delete, purge
 *    protection) and the roles of the identity on the store and on the vault. storageName and vaultName can name an
 *    EXISTING storage account and vault of the resource group (for example after an Azure resource move): the data
 *    stays. An existing vault is not written (createVault=false); the deploy checks its region and its settings.
 * 4. Secrets: the deployer gets "Key Vault Secrets Officer" on the vault. The seal key of stored credentials is
 *    generated into it once, through a temporary file, and never again. Each static upstream secret (staticSecrets)
 *    must already be in the vault as static-<env>; the operator sets it.
 * 5. The images must be in GitHub Container Registry (ghcr.io/nquandt/<image>): the deploy does not build them.
 *    GitHub Actions builds and pushes them (.github/workflows/release.yml, job "image", on a tag v<version>).
 *    With `--build local`, the script builds a missing image with the local `docker buildx` (linux/amd64) and pushes it
 *    after `docker login ghcr.io`: a computer or a new tenant with no CI. The tag is imageTag, else the short commit.
 * 6. The module, second step: the container app (the variables, the Key Vault references, the disk, the probes, the
 *    scale).
 * 7. A check of GET /healthz, and the commands for Sand (printed only).
 *
 * With azureDevOpsSidecar, the container app also runs the Azure DevOps MCP sidecar (the preset
 * azure-devops-local). Its image is azure-devops-mcp:<the same tag>: a release has it; else `--build local` builds it
 * from images/azure-devops-mcp/Dockerfile (the original @azure-devops/mcp behind the MCP adapter).
 *
 * With mcpHosts, the deploy also makes the MCP hosts part (docs/mcp-hosts.md): the module makes the sandbox group (no
 * managed identity), the role "Container Apps SandboxGroup Data Owner" of switchboard's identity on it, and the tunnel
 * gateway sidecar (image mcp-tunnel:<the same tag>; step 5 checks it as the others). Step 4 makes the gateway's
 * iroh key (mcp-tunnel-key) and the token of the hello check (mcp-control-token) once, as the seal key. After the
 * check, the deploy makes the disk image of the hosts when the group has none for this source (the name has a hash of
 * the files), with the `aca` program (about 8 minutes), and prints the `host` object for the upstream configuration.
 *
 * One resource group (platform ADR 0008, "each product deploys alone"): everything that switchboard runs on is in the
 * resource group of the profile: the environment, the identities (switchboard's own and those of managed-identity
 * credentials), the vault and the storage. The deploy refuses an upstream identity in another resource group. The
 * images are in GitHub Container Registry: public, so the app pulls them with no credential.
 *
 * The deployer can be a person (az login) or a service principal (azure/login in .github/workflows/release.yml).
 *
 * The store, optional: the profile field `store: { "url": "https://<host>/<db>/" }` runs switchboard on a sqliteless
 * database (Hrana, platform ADR 0017) instead of the SQLite file. The token of the database is never in the profile:
 * the deploy reads it from the environment variable SWITCHBOARD_DB_TOKEN (exit 2 when it is missing), writes it to
 * switchboard's vault as db-token through a temporary file, and the app reads it as a Key Vault secret. With it the app
 * gets SWITCHBOARD_DB_URL and SWITCHBOARD_DB_TOKEN and none of the file store: no SWITCHBOARD_DB, no replica or
 * Litestream variables, no disk. The module then makes no storage account and no role on one; an existing storage
 * account of the file store is not changed and not deleted (a rollback to the file store uses it again). A profile
 * without store deploys as before.
 *
 * Secrets: no secret is on a command line, in a variable of this script, in the output or in the profile.
 */
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { parseIdentities } from "../src/auth.ts";
import { parseConfig } from "../src/config.ts";

const OPTIONS = {
  config: { type: "string" },
  subscription: { type: "string" },
  "resource-group": { type: "string" },
  location: { type: "string", default: "eastus2" },
  prefix: { type: "string", default: "switchboard" },
  "app-name": { type: "string", default: "switchboard" },
  "entra-api-client-id": { type: "string" },
  "sand-app-id": { type: "string" },
  "web-client-id": { type: "string" },
  "public-url": { type: "string" },
  "seed-config": { type: "string" },
  "static-secrets": { type: "string" },
  identities: { type: "string" },
  "upstream-identities": { type: "string" },
  "vault-name": { type: "string" },
  "storage-name": { type: "string" },
  "azure-devops-sidecar": { type: "boolean" },
  "mcp-hosts": { type: "string" },
  "sync-interval": { type: "string", default: "1s" },
  "min-replicas": { type: "string", default: "0" },
  "audit-days": { type: "string", default: "90" },
  "image-tag": { type: "string" },
  build: { type: "string" },
  "dry-run": { type: "boolean", default: false },
} as const;

/** The profile fields and their flags. */
const FIELDS = {
  subscription: "subscription", resourceGroup: "resource-group", location: "location",
  prefix: "prefix", appName: "app-name", entraApiClientId: "entra-api-client-id", sandAppId: "sand-app-id", webClientId: "web-client-id", publicUrl: "public-url",
  seedConfig: "seed-config", staticSecrets: "static-secrets", identities: "identities", upstreamIdentities: "upstream-identities", vaultName: "vault-name", storageName: "storage-name", syncInterval: "sync-interval", minReplicas: "min-replicas",
  auditDays: "audit-days", imageTag: "image-tag", azureDevOpsSidecar: "azure-devops-sidecar",
  mcpHosts: "mcp-hosts",
} as const;

/** The images of this product: `<IMAGE_REGISTRY>/<repository>:<tag>` in GitHub Container Registry. */
export const IMAGE_REGISTRY = "ghcr.io/nquandt";

/** The name of an image of this product. The same as the image names in .github/workflows/release.yml. */
export const imageName = (repository: string, tag: string) => `${IMAGE_REGISTRY}/${repository}:${tag}`;

/** The Dockerfile of the Azure DevOps MCP sidecar image (build context: the repository root). */
export const ADO_MCP_DOCKERFILE = "images/azure-devops-mcp/Dockerfile";

/** The Dockerfile of the tunnel gateway image mcp-tunnel (build context: the repository root). */
export const MCP_TUNNEL_DOCKERFILE = "images/mcp-tunnel/Dockerfile";

/** The image folder of the MCP host disk (images/<this>/Dockerfile). */
export const MCP_HOST_IMAGE = "azure-devops-mcp-host";

/**
 * The files of the MCP host disk image: the build context that `aca sandboxgroup disk create --source` uploads. Keep
 * it the same as the list in scripts/sandbox-disk.sh (a test checks this).
 */
export const DISK_SOURCES = ["tunnel/Cargo.toml", "tunnel/Cargo.lock", "tunnel/src", "src/adapter", "images/azure-devops-mcp", `images/${MCP_HOST_IMAGE}`];

/** The Key Vault secrets of MCP hosts, each made once by the deploy and never again. */
export const MCP_SECRETS = { tunnelKey: "mcp-tunnel-key", controlToken: "mcp-control-token" } as const;

/** The built-in role that gives the data plane of a sandbox group (sandboxes, disk images). */
export const SANDBOX_DATA_OWNER = "Container Apps SandboxGroup Data Owner";

/** The API version of the sandbox data plane (the one of @azure/containerapps-sandbox). */
const SANDBOX_DATA_API = "2026-09-01-preview";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME = /^[a-z][a-z0-9-]{1,30}[a-z0-9]$/;
const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;
const KEY_VAULT_NAME = /^[a-z][a-z0-9-]{1,22}[a-z0-9]$/;
const STORAGE_NAME = /^[a-z0-9]{3,24}$/;

export interface Deployment {
  /**
   * The sqliteless database (SWITCHBOARD_DB_URL), from the profile field store.url. Absent: the file store (SQLite with
   * Litestream), as before; the field is then not in the object, so the deploy of such a profile does not change.
   */
  storeUrl?: string;
  /**
   * True when storeUrl came from SWITCHBOARD_STORE_URL (a secret of the release workflow), not from the profile: the
   * deploy then does not print the URL. Absent otherwise, so a profile without store deploys as before.
   */
  storeUrlFromEnv?: true;
  subscription: string;
  resourceGroup: string;
  location: string;
  prefix: string;
  appName: string;
  entraApiClientId: string;
  /** The client ID of Sand's managed identity: turns the sand interface on. */
  sandAppId: string | null;
  /** The app registration the web app signs in with; null: the API app registration itself. */
  webClientId: string | null;
  /**
   * The public address (SWITCHBOARD_PUBLIC_URL), an https origin such as a custom domain. Null: the module sets the
   * app's own address, https://<appName>.<default domain of the environment>.
   */
  publicUrl: string | null;
  /** The configuration seed (JSON text, checked), used on the first start only. */
  seedConfig: string;
  /** The environment variables of static upstream credentials, each a Key Vault secret. */
  staticSecrets: string[];
  /** Switchboard's own Key Vault (in the resource group): the seal key, the static secrets, the admin secrets and keys. */
  vaultName: string;
  /** The storage account of the SQLite replica (in the resource group); null: the module's generated name. */
  storageName: string | null;
  /** The agent identities (checked JSON of [{ name, clientId }]), from a file in the format of Sand's SAND_IDENTITIES; "" for none. */
  identities: string;
  /** The resource IDs of the managed identities of managed-identity credentials, assigned to the container app. */
  upstreamIdentities: string[];
  syncInterval: string;
  minReplicas: number;
  auditDays: number;
  imageTag: string | null;
  /** "local": build a missing image with the local docker buildx and push it. Null: a missing image stops the deploy. */
  build: "local" | null;
  /** Run the Azure DevOps MCP sidecar. The upstream URL names the organization. */
  azureDevOpsSidecar: boolean;
  /** MCP hosts in sandboxes: the sandbox group in the resource group. Null: off. */
  mcpHosts: { group: string } | null;
  dryRun: boolean;
}

/**
 * The profile field store: { "url": "https://<host>/<db>/" }, the sqliteless database. An HTTPS URL with a host, no
 * credentials, query or fragment, and a path that names the database and ends with "/". A token in the profile is
 * refused: it comes from SWITCHBOARD_DB_TOKEN (dbTokenFromEnv).
 */
export function parseStore(value: unknown): string {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error('store must be an object { "url": "https://<host>/<db>/" }');
  const raw = value as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (key === "token" || key === "authToken") throw new Error(`store.${key} is refused: the token is not in the profile; give it in the environment variable SWITCHBOARD_DB_TOKEN`);
    if (key !== "url") throw new Error(`store has an unknown field "${key}"`);
  }
  const text = raw.url;
  let url: URL;
  try {
    if (typeof text !== "string") throw new Error();
    url = new URL(text);
  } catch {
    throw new Error('store.url must be the HTTPS URL of the sqliteless database, for example "https://<host>/switchboard/"');
  }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password || url.search || url.hash) {
    throw new Error("store.url must be an HTTPS URL without credentials, query, or fragment");
  }
  if (url.pathname === "/" || !url.pathname.endsWith("/")) throw new Error('store.url must name the database with a path that ends with "/", for example "https://<host>/switchboard/"');
  return text as string;
}

/** The vault secret of the sqliteless token; infra/switchboard.bicep reads the same name. */
export const DB_TOKEN_SECRET = "db-token";

/**
 * The token of the sqliteless database, from the environment of the deploy (the release workflow gives the secret
 * SWITCHBOARD_DB_TOKEN). Null for the file store. Never in a message: the token is a secret.
 */
export function dbTokenFromEnv(d: Pick<Deployment, "storeUrl">, env: Record<string, string | undefined>): string | null {
  if (!d.storeUrl) return null;
  const token = env.SWITCHBOARD_DB_TOKEN?.trim() ?? "";
  if (!token) {
    throw new Error(
      "the profile sets store.url (sqliteless), but the environment variable SWITCHBOARD_DB_TOKEN is missing or empty: " +
        "set it to the bearer token of the database (it is never in the profile)",
    );
  }
  return token;
}

/**
 * Reads the profile (JSON text, at `profileDir`) and the flags. Throws an Error with a message for the person. No
 * Azure call. `readFile` reads the seed configuration.
 */
export function parseDeployment(
  argv: string[],
  profileText: string | undefined,
  readFile: (path: string) => string,
  profileDir = process.cwd(),
  env: Record<string, string | undefined> = {},
): Deployment {
  const { values: flags } = parseArgs({ args: argv, options: OPTIONS, strict: true, allowPositionals: false });
  const explicit = new Set(argv.filter((a) => a.startsWith("--")).map((a) => a.slice(2).split("=")[0]));
  const merged: Record<string, string | boolean | undefined> = { ...flags };
  let seedBase = process.cwd();
  let identitiesBase = process.cwd();
  let storeUrl: string | null = null;
  if (profileText !== undefined) {
    const profile = JSON.parse(profileText) as Record<string, unknown>;
    if (typeof profile !== "object" || profile === null || Array.isArray(profile)) throw new Error("the profile must be a JSON object");
    for (const [key, value] of Object.entries(profile)) {
      // The field "registry" named the Azure Container Registry before GHCR: the images are in GHCR now, so it is ignored.
      if (key === "registry") continue;
      // The store has no flag: an object, from the profile only.
      if (key === "store") {
        storeUrl = parseStore(value);
        continue;
      }
      const flag = (FIELDS as Record<string, string>)[key];
      if (!flag) throw new Error(`the profile has an unknown field "${key}"`);
      if (explicit.has(flag)) continue;
      merged[flag] = key === "staticSecrets" || key === "mcpHosts" ? JSON.stringify(value) : String(value);
      if (key === "seedConfig") seedBase = profileDir;
      if (key === "identities") identitiesBase = profileDir;
    }
  }
  // A profile without store: the URL can come from SWITCHBOARD_STORE_URL (a secret of the release workflow), so that the
  // profile does not name the host of the database. The profile field wins; the same checks apply.
  const envStoreUrl = env.SWITCHBOARD_STORE_URL?.trim();
  let storeUrlFromEnv = false;
  if (storeUrl === null && envStoreUrl) {
    try {
      storeUrl = parseStore({ url: envStoreUrl });
    } catch (error) {
      throw new Error(`SWITCHBOARD_STORE_URL: ${(error as Error).message}`);
    }
    storeUrlFromEnv = true;
  }
  const need = (flag: string): string => {
    const value = merged[flag];
    if (typeof value !== "string" || !value) throw new Error(`give --${flag} (or its profile field)`);
    return value;
  };
  const optional = (flag: string): string | null => {
    const value = merged[flag];
    return typeof value === "string" && value ? value : null;
  };
  const entraApiClientId = need("entra-api-client-id");
  if (!UUID.test(entraApiClientId)) throw new Error("entraApiClientId must be the client ID (a UUID) of the switchboard API app registration");
  const sandAppId = optional("sand-app-id");
  if (sandAppId && !UUID.test(sandAppId)) throw new Error("sandAppId must be the client ID (a UUID) of Sand's managed identity");
  const webClientId = optional("web-client-id");
  if (webClientId && !UUID.test(webClientId)) throw new Error("webClientId must be the client ID (a UUID) of an app registration");
  const publicUrl = optional("public-url");
  if (publicUrl !== null) {
    let url: URL | null = null;
    try {
      url = new URL(publicUrl);
    } catch {}
    if (!url || url.protocol !== "https:" || (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash || url.username || url.password) {
      throw new Error("publicUrl must be an https origin, such as https://switchboard.example.com (no path)");
    }
  }
  const prefix = need("prefix");
  const appName = need("app-name");
  for (const [field, value] of [["prefix", prefix], ["appName", appName]] as const) {
    if (!NAME.test(value)) throw new Error(`${field} must have 3 to 32 lower-case letters, digits or "-"`);
  }
  const vaultName = optional("vault-name") ?? resourceNames({ prefix, subscription: need("subscription"), resourceGroup: need("resource-group") }).vault;
  if (!KEY_VAULT_NAME.test(vaultName)) throw new Error("vaultName must be 3 to 24 lower-case letters, digits or hyphens");
  const storageName = optional("storage-name");
  if (storageName !== null && !STORAGE_NAME.test(storageName)) throw new Error("storageName must be 3 to 24 lower-case letters or digits");
  const minReplicas = Number(need("min-replicas"));
  if (minReplicas !== 0 && minReplicas !== 1) throw new Error("minReplicas must be 0 or 1");
  const syncInterval = need("sync-interval");
  if (!/^\d+(ms|s|m)$/.test(syncInterval)) throw new Error('syncInterval must be a time such as "1s" or "60s"');
  const auditDays = Number(need("audit-days"));
  if (!Number.isInteger(auditDays) || auditDays < 1) throw new Error("auditDays must be a whole number of days, 1 or more");
  const list = (flag: string): unknown => {
    const raw = optional(flag);
    if (!raw) return [];
    try {
      return JSON.parse(raw);
    } catch {
      return raw.split(",").map((item) => item.trim()).filter(Boolean);
    }
  };
  const staticSecrets = list("static-secrets");
  if (!Array.isArray(staticSecrets) || staticSecrets.some((name) => typeof name !== "string" || !ENV_NAME.test(name))) {
    throw new Error("staticSecrets must be a list of environment variable names (upper case, digits, _)");
  }
  const upstreamIdentities = list("upstream-identities");
  const IDENTITY_ID = /^\/subscriptions\/[^/]+\/resourceGroups\/[^/]+\/providers\/Microsoft\.ManagedIdentity\/userAssignedIdentities\/[^/]+$/i;
  if (!Array.isArray(upstreamIdentities) || upstreamIdentities.some((id) => typeof id !== "string" || !IDENTITY_ID.test(id))) {
    throw new Error("upstreamIdentities must be a list of resource IDs of user-assigned managed identities");
  }
  const resourceGroup = need("resource-group");
  const outside = (upstreamIdentities as string[]).filter((id) => !inResourceGroup(id, need("subscription"), resourceGroup));
  if (outside.length > 0) {
    throw new Error(`upstreamIdentities must be in the resource group ${resourceGroup} (each product deploys alone): ${outside.join(", ")}`);
  }
  let identities = "";
  const identitiesPath = optional("identities");
  if (identitiesPath) {
    const path = resolve(identitiesBase, identitiesPath);
    try {
      const parsed = parseIdentities(readFile(path));
      identities = parsed.length > 0 ? JSON.stringify(parsed) : "";
    } catch (error) {
      throw new Error(`the agent identities ${path} are not valid: ${error instanceof Error ? error.message.split("\n")[0] : "unknown error"}`);
    }
  }
  const seedPath = resolve(seedBase, need("seed-config"));
  let seed: ReturnType<typeof parseConfig>;
  try {
    seed = parseConfig(JSON.parse(readFile(seedPath)));
  } catch (error) {
    throw new Error(`the seed configuration ${seedPath} is not valid: ${error instanceof Error ? error.message.split("\n")[0] : "unknown error"}`);
  }
  const seedConfig = JSON.stringify(seed);
  // The secrets the seed reads from the environment: static credentials, and the client secrets of OAuth apps.
  const usedEnv = seed.upstreams.flatMap(({ credentials }) =>
    credentials.flatMap((entry) =>
      entry.kind === "static" && entry.env ? [entry.env] : entry.kind === "oauth" && entry.clientSecretEnv ? [entry.clientSecretEnv] : [],
    ),
  );
  for (const name of usedEnv) {
    if (!(staticSecrets as string[]).includes(name)) throw new Error(`the seed configuration uses ${name}; add it to staticSecrets`);
  }
  // A GitHub App key is a key of switchboard's own vault: the identity has a role on that vault only.
  for (const upstream of seed.upstreams) {
    for (const entry of upstream.credentials) {
      if (entry.kind !== "github-app") continue;
      const match = /^https:\/\/([^.]+)\.vault\.azure\.net\/keys\/[0-9a-zA-Z-]+(?:\/[0-9a-zA-Z]+)?\/?$/.exec(entry.keyUrl);
      if (!match || match[1] !== vaultName) throw new Error(`${upstream.name}: keyUrl must be a key of switchboard's vault, https://${vaultName}.vault.azure.net/keys/<name>`);
    }
  }
  const sidecar = merged["azure-devops-sidecar"];
  if (sidecar !== undefined && sidecar !== true && sidecar !== false && sidecar !== "true" && sidecar !== "false") {
    throw new Error("azureDevOpsSidecar must be true or false");
  }
  const azureDevOpsSidecar = sidecar === true || sidecar === "true";
  const build = optional("build");
  if (build !== null && build !== "local") throw new Error('--build takes only "local" (the local docker buildx); without it the images must be in GHCR');
  const mcpHosts = parseMcpHosts(optional("mcp-hosts"), prefix);
  return {
    ...(storeUrl === null ? {} : { storeUrl }),
    ...(storeUrlFromEnv ? { storeUrlFromEnv: true as const } : {}),
    subscription: need("subscription"),
    resourceGroup: need("resource-group"),
    location: need("location"),
    prefix,
    appName,
    entraApiClientId: entraApiClientId.toLowerCase(),
    sandAppId: sandAppId?.toLowerCase() ?? null,
    webClientId: webClientId?.toLowerCase() ?? null,
    publicUrl: publicUrl === null ? null : new URL(publicUrl).origin,
    seedConfig,
    vaultName,
    storageName,
    staticSecrets: [...new Set(staticSecrets as string[])],
    identities,
    upstreamIdentities: [...new Set(upstreamIdentities as string[])],
    syncInterval,
    minReplicas,
    auditDays,
    imageTag: optional("image-tag"),
    build,
    azureDevOpsSidecar,
    mcpHosts,
    dryRun: merged["dry-run"] === true,
  };
}

/** One container image of the deploy: `<IMAGE_REGISTRY>/<repository>:<tag>`, and how a local build makes it. */
export interface DeployImage {
  repository: string;
  tag: string;
  /** The Dockerfile; the build context is the repository root. */
  file: string;
  buildArgs: Record<string, string>;
}

/** The images that this deploy runs: switchboard, and the sidecars that the profile turns on. All have the same tag. */
export function deployImages(d: Pick<Deployment, "azureDevOpsSidecar" | "mcpHosts">, tag: string): DeployImage[] {
  return [
    { repository: "switchboard", tag, file: "Dockerfile", buildArgs: { IMAGE_TAG: tag } },
    ...(d.azureDevOpsSidecar ? [{ repository: "azure-devops-mcp", tag, file: ADO_MCP_DOCKERFILE, buildArgs: {} }] : []),
    ...(d.mcpHosts ? [{ repository: "mcp-tunnel", tag, file: MCP_TUNNEL_DOCKERFILE, buildArgs: {} }] : []),
  ];
}

/**
 * The command of a local build and push (`--build local`): `docker buildx` for linux/amd64, one image manifest (no
 * provenance or SBOM attestation, so the image is one manifest with one tag).
 */
export function localBuildCommand(image: DeployImage): string[] {
  return [
    "docker", "buildx", "build", "--platform", "linux/amd64", "--provenance=false", "--sbom=false",
    "--file", image.file,
    ...Object.entries(image.buildArgs).flatMap(([name, value]) => ["--build-arg", `${name}=${value}`]),
    "--tag", imageName(image.repository, image.tag), "--push", ".",
  ];
}

/**
 * True when GHCR has the image. The packages are public, so an anonymous token reads them; a private package answers
 * no token and counts as missing (the deploy then stops with the message below).
 */
export async function imageInGhcr(name: string): Promise<boolean> {
  const [repository, tag] = name.slice(`${IMAGE_REGISTRY}/`.length).split(":") as [string, string];
  const path = `${IMAGE_REGISTRY.slice("ghcr.io/".length)}/${repository}`;
  const token = await fetch(`https://ghcr.io/token?scope=repository:${path}:pull`).then(
    (response) => (response.ok ? (response.json() as Promise<{ token?: string }>) : null),
    () => null,
  );
  if (!token?.token) return false;
  return fetch(`https://ghcr.io/v2/${path}/manifests/${tag}`, {
    method: "HEAD",
    headers: { Authorization: `Bearer ${token.token}`, Accept: "application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.index.v1+json" },
  }).then((response) => response.status === 200, () => false);
}

/** The text of a missing image: how to get it. */
export function missingImageMessage(name: string): string {
  return (
    `the image ${name} is not in GitHub Container Registry (or its package is private). The deploy does not build images. Get it one of two ways:\n` +
    `  - GitHub Actions: push the release tag v<version> (.github/workflows/release.yml, job "image", builds and pushes it);\n` +
    `  - this computer, with Docker and buildx: run docker login ghcr.io, then the deploy again with --build local (docs/deploy.md).`
  );
}

/** True when an Azure resource ID is in this subscription and resource group (case does not matter). */
export function inResourceGroup(id: string, subscription: string, resourceGroup: string): boolean {
  const match = /^\/subscriptions\/([^/]+)\/resourceGroups\/([^/]+)\//i.exec(id);
  return !!match && match[1]!.toLowerCase() === subscription.toLowerCase() && match[2]!.toLowerCase() === resourceGroup.toLowerCase();
}

/**
 * The profile field mcpHosts (flag --mcp-hosts, JSON): false or missing (off), true (the group "<prefix>-hosts"), or
 * { "group": "<sandbox group name>" }.
 */
function parseMcpHosts(raw: string | null, prefix: string): { group: string } | null {
  const message = 'mcpHosts must be true, false or { "group": "<sandbox group name>" } (3 to 32 lower-case letters, digits or "-")';
  if (raw === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    throw new Error(message);
  }
  if (value === false) return null;
  const group = value === true ? `${prefix}-hosts` : typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>).group : undefined;
  if (value !== true && (typeof value !== "object" || value === null || Object.keys(value).some((key) => key !== "group"))) throw new Error(message);
  if (typeof group !== "string" || !NAME.test(group)) throw new Error(message);
  return { group };
}

/** The region name of the sandbox data plane: "Central US" is "centralus". */
export function regionName(location: string): string {
  return location.toLowerCase().replace(/\s+/g, "");
}

/** The files of the MCP host disk image (DISK_SOURCES), each with its path from the repository root. */
export function diskSourceFiles(root: string): { path: string; text: string }[] {
  const files: { path: string; text: string }[] = [];
  const walk = (path: string) => {
    const full = join(root, path);
    let entries: import("node:fs").Dirent[] | null = null;
    try {
      entries = readdirSync(full, { withFileTypes: true });
    } catch (error) {
      if ((error as { code?: string }).code !== "ENOTDIR") throw error;
    }
    if (!entries) {
      files.push({ path, text: readFileSync(full, "utf8") });
      return;
    }
    for (const entry of entries) walk(`${path}/${entry.name}`);
  };
  for (const path of DISK_SOURCES) walk(path);
  return files;
}

/**
 * The name of the MCP host disk image: "mcp-host-" and 12 hex characters of a hash of its files (line ends as LF).
 * The same files give the same name, so a deploy makes the disk image only when the source changed.
 */
export function diskImageName(files: { path: string; text: string }[]): string {
  const hash = createHash("sha256");
  for (const { path, text } of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    hash.update(`${path}\0${text.replaceAll("\r\n", "\n")}\0`);
  }
  return `mcp-host-${hash.digest("hex").slice(0, 12)}`;
}

/** The `host` object of an upstream that runs in this deploy's sandbox group (src/config.ts, SandboxHost). */
export function hostConfig(d: Deployment, diskImageId: string) {
  if (!d.mcpHosts) throw new Error("mcpHosts is off");
  return { kind: "sandbox", subscriptionId: d.subscription, resourceGroup: d.resourceGroup, group: d.mcpHosts.group, region: regionName(d.location), diskImage: diskImageId };
}

/** What an admin does after a deploy with mcpHosts. Printed, never run. */
export function mcpHostSteps(d: Deployment, diskImageId: string | null): string[] {
  if (!d.mcpHosts) return [];
  if (!diskImageId) return [`The sandbox group ${d.mcpHosts.group} has no disk image of the hosts yet: MCP hosts do not work until it has one (see above).`];
  return [
    "To run an upstream in a sandbox for each owner, set its URL to the address in the sandbox and add this host (admin area, or /api/admin/*):",
    `  "url": "http://mcp-host/mcp/<organization>",`,
    `  "host": ${JSON.stringify(hostConfig(d, diskImageId))}`,
    "A new disk image (a deploy with changed host files) has a new ID: change diskImage of each such upstream. Sandboxes that exist keep their disk.",
  ];
}

/** The Key Vault secret name of a static secret: static-<env in lower case, "_" as "-"> (src/keyvault.ts). */
export function secretName(env: string): string {
  return `static-${env.toLowerCase().replaceAll("_", "-")}`;
}

/**
 * The names of the Azure resources that this script makes around the module infra/switchboard.bicep (which names its
 * own identity and storage account). A Key Vault name is global: it has a short hash of the subscription and the
 * resource group.
 */
export function resourceNames(d: Pick<Deployment, "prefix" | "subscription" | "resourceGroup"> & Partial<Pick<Deployment, "vaultName">>) {
  const unique = createHash("sha256").update(`${d.subscription}/${d.resourceGroup}`.toLowerCase()).digest("hex").slice(0, 8);
  const compact = d.prefix.replace(/-/g, "");
  return {
    logs: `${d.prefix}-logs`,
    environment: `${d.prefix}-env`,
    vault: d.vaultName ?? `${compact.slice(0, 13)}kv${unique}`,
  };
}

/** True when two Azure region names are the same ("Central US" and "centralus"); undefined when one is missing. */
export function sameRegion(a: string | undefined, b: string): boolean | undefined {
  if (!a) return undefined;
  const norm = (value: string) => value.toLowerCase().replace(/\s+/g, "");
  return norm(a) === norm(b);
}

/** The module that makes switchboard in an environment. Not published: the deploy reads it from this checkout (the tag). */
export const MODULE = resolve(import.meta.dir, "..", "infra", "switchboard.bicep");

export interface ModuleIds {
  environmentId: string;
  image: string;
  tag: string;
  tenantId: string;
  /** False: the vault exists in the resource group; the module only sets the roles. Default true. */
  createVault?: boolean;
}

/**
 * The status endpoint for the platform dashboard (platform ADR 0009), from the environment of the deploy (the
 * release workflow gives the secrets PLATFORM_STATUS_KEY and PLATFORM_DASHBOARD_IDS). Optional: null
 * when either is missing, and the deploy is the same as before.
 */
/** The vault secret of the platform status key; infra/switchboard.bicep reads the same name. */
export const PLATFORM_STATUS_SECRET = "platform-status-key";

export interface PlatformStatus {
  key: string;
  dashboardIds: string;
}

export function platformStatusFromEnv(env: Record<string, string | undefined>): PlatformStatus | null {
  const key = env.PLATFORM_STATUS_KEY?.trim().toLowerCase() ?? "";
  const dashboardIds = (env.PLATFORM_DASHBOARD_IDS ?? "")
    .split(",")
    .map((id) => id.trim().toLowerCase())
    .filter(Boolean);
  if (!key || dashboardIds.length === 0) return null;
  if (!/^[0-9a-f]{64}$/.test(key)) throw new Error("PLATFORM_STATUS_KEY must be 64 hexadecimal characters");
  for (const id of dashboardIds) if (!/^[0-9a-f]{64}$/.test(id)) throw new Error(`PLATFORM_DASHBOARD_IDS: "${id}" is not an endpoint ID (64 hexadecimal characters)`);
  return { key, dashboardIds: dashboardIds.join(",") };
}

/**
 * The parameters of infra/switchboard.bicep, as a parameters file for `az deployment group create`. No secret value:
 * the module reads the secrets from the Key Vault (the platform status key too: only the dashboard IDs are here).
 */
export function moduleParameters(d: Deployment, ids: ModuleIds, deployApp: boolean, platform: PlatformStatus | null = null) {
  const values: Record<string, unknown> = {
    location: d.location,
    prefix: d.prefix,
    appName: d.appName,
    environmentId: ids.environmentId,
    image: ids.image,
    imageTag: ids.tag,
    deployApp,
    vaultName: d.vaultName,
    storageName: d.storageName ?? "",
    createVault: ids.createVault ?? true,
    tenantId: ids.tenantId,
    entraApiClientId: d.entraApiClientId,
    sandAppId: d.sandAppId ?? "",
    webClientId: d.webClientId ?? "",
    publicUrl: d.publicUrl ?? "",
    seedConfig: d.seedConfig,
    staticSecrets: d.staticSecrets,
    identities: d.identities,
    upstreamIdentityIds: d.upstreamIdentities,
    syncInterval: d.syncInterval,
    minReplicas: d.minReplicas,
    auditDays: d.auditDays,
    azureDevOpsSidecar: d.azureDevOpsSidecar,
  };
  // Off: no parameter, so the deploy is the same as before the setting.
  if (d.mcpHosts) values.mcpHostsGroup = d.mcpHosts.group;
  // The file store (no store in the profile): no parameter, so the deploy is the same as before the setting.
  if (d.storeUrl) values.storeUrl = d.storeUrl;
  if (platform) values.platformDashboardIds = platform.dashboardIds;
  return {
    $schema: "https://schema.management.azure.com/schemas/2019-04-01/deploymentParameters.json#",
    contentVersion: "1.0.0.0",
    parameters: Object.fromEntries(Object.entries(values).map(([key, value]) => [key, { value }])),
  };
}

/** The Log Analytics workspace and the Container Apps environment. The workspace key is read inside the template. */
export function environmentTemplate(d: Deployment) {
  const n = resourceNames(d);
  const workspace = `resourceId('Microsoft.OperationalInsights/workspaces', '${n.logs}')`;
  return {
    $schema: "https://schema.management.azure.com/schemas/2019-04-01/deploymentTemplate.json#",
    contentVersion: "1.0.0.0",
    resources: [
      {
        type: "Microsoft.OperationalInsights/workspaces",
        apiVersion: "2023-09-01",
        name: n.logs,
        location: d.location,
        properties: { sku: { name: "PerGB2018" }, retentionInDays: 30 },
      },
      {
        type: "Microsoft.App/managedEnvironments",
        apiVersion: "2024-03-01",
        name: n.environment,
        location: d.location,
        dependsOn: [`[${workspace}]`],
        properties: {
          appLogsConfiguration: {
            destination: "log-analytics",
            logAnalyticsConfiguration: {
              customerId: `[reference(${workspace}, '2023-09-01').customerId]`,
              sharedKey: `[listKeys(${workspace}, '2023-09-01').primarySharedKey]`,
            },
          },
        },
      },
    ],
  };
}

/** What an operator does in Sand after the deploy. Printed, never run. */
export function sandSteps(d: Deployment, fqdn: string): string[] {
  // The Entra resources of the seed's `entra` upstreams: a sandbox with an agent identity sends its own token for each
  // (Sand's tokenResources, at most 4). Upstreams added later in the admin area are not in the seed: add theirs.
  const seed = JSON.parse(d.seedConfig) as { upstreams?: { credentials?: { kind: string; resource?: string }[] }[] };
  const tokenResources = [...new Set((seed.upstreams ?? []).flatMap((upstream) => (upstream.credentials ?? []).flatMap((entry) => (entry.kind === "entra" && entry.resource ? [entry.resource] : []))))].slice(0, 4);
  const gateway = {
    url: `https://${fqdn}`,
    auth: { kind: "entra", audience: `api://${d.entraApiClientId}` },
    ...(tokenResources.length > 0 ? { tokenResources } : {}),
  };
  const steps = [
    "Give Sand this gateway: the `gateway` object of Sand's deploy profile (Sand 0.19.0 or later; Sand's docs/mcp.md, \"Switchboard as the gateway\"), then deploy Sand:",
    `  "gateway": ${JSON.stringify(gateway)}`,
  ];
  if (d.sandAppId) {
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    steps.push(
      "Give Sand's managed identity the app role Switchboard.Relay on the switchboard API app:",
      `  az ad app role assignment create --assignee-object-id "$(az ad sp show --id ${quote(d.sandAppId)} --query id -o tsv)" --assignee-principal-type ServicePrincipal --app-role-id "$(az ad app show --id ${quote(d.entraApiClientId)} --query "appRoles[?value=='Switchboard.Relay' && isEnabled].id | [0]" -o tsv)" --resource-id "$(az ad sp show --id ${quote(d.entraApiClientId)} --query id -o tsv)"`,
    );
  } else {
    steps.push("sandAppId is not set: the sand interface is off until you deploy with it.");
  }
  return steps;
}

/** Polls /healthz until it is ok with the expected image tag. 0: ok, 2: not verified in time. */
export async function checkHealth(
  url: string,
  tag: string,
  options: { fetcher?: (url: string, init?: RequestInit) => Promise<Response>; maxWaitMs?: number; intervalMs?: number; log?: (m: string) => void } = {},
): Promise<0 | 2> {
  const fetcher = options.fetcher ?? fetch;
  const log = options.log ?? console.log;
  const deadline = Date.now() + (options.maxWaitMs ?? 5 * 60_000);
  while (Date.now() < deadline) {
    try {
      const response = await fetcher(url, { signal: AbortSignal.timeout(20_000) });
      const body = await response.text();
      const health = response.status === 200 ? (JSON.parse(body) as { ok?: unknown; imageTag?: unknown }) : null;
      if (health?.ok === true && health.imageTag === tag) {
        log(`  GET /healthz: ${body}`);
        return 0;
      }
      log(`  GET /healthz: HTTP ${response.status}: ${body.slice(0, 200)}`);
    } catch {
      log("  GET /healthz: no answer yet; retrying");
    }
    await Bun.sleep(options.intervalMs ?? 5_000);
  }
  return 2;
}

async function main(): Promise<void> {
  const configPath = parseArgs({ options: { config: { type: "string" } }, strict: false, allowPositionals: true }).values.config;
  let d: Deployment;
  let dbToken: string | null;
  try {
    d = parseDeployment(
      process.argv.slice(2),
      typeof configPath === "string" ? await Bun.file(configPath).text() : undefined,
      (path) => readFileSync(path, "utf8"),
      typeof configPath === "string" ? dirname(resolve(configPath)) : process.cwd(),
      process.env,
    );
    // Before any Azure call: a sqliteless profile without its token stops here.
    dbToken = dbTokenFromEnv(d, process.env);
  } catch (error) {
    console.error(`deploy: ${(error as Error).message}`);
    process.exit(2);
  }
  const n = resourceNames(d);
  const sub = ["--subscription", d.subscription];
  const rg = [...sub, "--resource-group", d.resourceGroup];

  /** Runs the Azure CLI. The output does not go to the screen, because it can have secrets. --dry-run only prints. */
  async function azRun(args: string[]): Promise<{ code: number; out: string; err: string }> {
    if (d.dryRun) {
      console.log(`  az ${args.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}`);
      return { code: 0, out: "", err: "" };
    }
    const command = process.platform === "win32" ? ["cmd", "/c", "az", ...args] : ["az", ...args];
    const child = Bun.spawn(command, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code, out: out.trim(), err: err.trim() };
  }
  async function az(args: string[], options: { allowFailure?: boolean } = {}): Promise<string> {
    const { code, out, err } = await azRun(args);
    if (code !== 0 && !options.allowFailure) throw new Error(`az ${args.slice(0, 3).join(" ")} failed:\n${err}`);
    return code === 0 ? out : "";
  }
  const read = async (args: string[], dry: string) => (d.dryRun ? (await az(args), dry) : az(args));
  const step = (text: string) => console.log(`\n== ${text}`);
  /** A temporary file for a body, a spec or a secret; it is removed after `work`, also on a failure. */
  async function withFile<T>(name: string, text: string, work: (path: string) => Promise<T>): Promise<T> {
    const path = join(tmpdir(), `switchboard-${name}-${crypto.randomUUID()}`);
    await Bun.write(path, text);
    try {
      return await work(path);
    } finally {
      await Bun.file(path).delete();
    }
  }
  const role = (assignee: string, type: "User" | "ServicePrincipal", name: string, scope: string) =>
    az(["role", "assignment", "create", "--assignee-object-id", assignee, "--assignee-principal-type", type, "--role", name, "--scope", scope, "-o", "none"], { allowFailure: true });

  if (d.dryRun) console.log("Dry run: the az commands are printed, not run. Reads print too and give a placeholder.");

  step("Entra: the switchboard API app registration (reuse, never create)");
  const tenantId = await read(["account", "show", ...sub, "--query", "tenantId", "-o", "tsv"], "<tenant>");
  if (!d.dryRun) {
    const app = JSON.parse(await az(["ad", "app", "show", "--id", d.entraApiClientId, "-o", "json"])) as {
      identifierUris?: string[];
      api?: { oauth2PermissionScopes?: { value: string; isEnabled: boolean }[] };
      appRoles?: { value: string; isEnabled: boolean; allowedMemberTypes?: string[] }[];
    };
    if (!(app.identifierUris ?? []).includes(`api://${d.entraApiClientId}`)) {
      throw new Error(`the registration has no identifier api://${d.entraApiClientId}; tokens would not have the audience`);
    }
    if (!(app.api?.oauth2PermissionScopes ?? []).some((s) => s.value === "Switchboard.Use" && s.isEnabled)) {
      console.warn("  warning: the registration does not expose the scope Switchboard.Use: people's harnesses cannot sign in");
    }
    if (d.sandAppId && !(app.appRoles ?? []).some((r) => r.value === "Switchboard.Relay" && r.isEnabled && r.allowedMemberTypes?.includes("Application"))) {
      throw new Error("the registration has no application role Switchboard.Relay: Sand's relay token would be refused");
    }
  }

  // The tag of the images: the release tag, else this checkout's short commit.
  const tag = d.imageTag ?? (d.dryRun ? "<git short sha>" : (await Bun.$`git rev-parse --short HEAD`.text()).trim());
  const image = imageName("switchboard", tag);

  step(`Images: in GitHub Container Registry (${IMAGE_REGISTRY})${d.build === "local" ? " (--build local: a missing image is built here)" : ""}`);
  // Before the first change in Azure. The deploy builds nothing in Azure: GitHub Actions or --build local builds.
  for (const wanted of deployImages(d, tag)) {
    const name = imageName(wanted.repository, wanted.tag);
    if (d.dryRun) continue;
    if (await imageInGhcr(name)) {
      console.log(`  ${name} is in GHCR`);
      continue;
    }
    if (d.build !== "local") throw new Error(missingImageMessage(name));
    console.log(`  --build local: ${name} is built with docker buildx and pushed (after docker login ghcr.io)`);
    const child = Bun.spawn(localBuildCommand(wanted), { cwd: resolve(import.meta.dir, ".."), stdin: "ignore", stdout: "inherit", stderr: "inherit" });
    if ((await child.exited) !== 0) throw new Error(`the local build of ${name} failed (docker buildx)`);
    console.log(`  ${name}: built and pushed`);
  }
  if (d.dryRun) console.log(`  (a missing image stops the deploy${d.build === "local" ? "; with --build local: docker buildx build --push" : ""})`);

  step("Base resources: the Log Analytics workspace and the Container Apps environment");
  await az(["group", "create", ...sub, "--name", d.resourceGroup, "--location", d.location, "-o", "none"]);
  await withFile("env-template.json", JSON.stringify(environmentTemplate(d)), (template) =>
    az(["deployment", "group", "create", ...rg, "--name", `${d.prefix}-environment`, "--template-file", template, "-o", "none"]),
  );
  const environmentId = await read(["containerapp", "env", "show", ...rg, "--name", n.environment, "--query", "id", "-o", "tsv"], "<environment id>");
  step("Existing resources: switchboard's Key Vault and the storage account");
  // An existing vault (an earlier deploy, or an Azure resource move) is not written again: an ARM PUT replaces the
  // properties that the module does not set, and a vault in another region stops the deploy. The module only sets the
  // roles on it. The storage account must be in the region of the profile, because the module updates it.
  let createVault = true;
  if (d.dryRun) {
    await az(["keyvault", "show", ...rg, "--name", n.vault, "-o", "json"], { allowFailure: true });
    console.log("  (an existing vault: createVault=false)");
  } else {
    const shown = await azRun(["keyvault", "show", ...rg, "--name", n.vault, "--query", "{location: location, rbac: properties.enableRbacAuthorization, purge: properties.enablePurgeProtection}", "-o", "json"]);
    if (shown.code === 0 && shown.out) {
      const vault = JSON.parse(shown.out) as { location?: string; rbac?: boolean | null; purge?: boolean | null };
      if (sameRegion(vault.location, d.location) === false) throw new Error(`the Key Vault ${n.vault} is in ${vault.location}, not in ${d.location}; set location in the profile to ${vault.location}`);
      if (vault.rbac !== true) throw new Error(`the Key Vault ${n.vault} does not use Azure RBAC; switchboard's identity gets roles, not access policies`);
      if (vault.purge !== true) console.warn(`  warning: the Key Vault ${n.vault} has no purge protection. Turn it on (it cannot be turned off):\n    az keyvault update --name ${n.vault} --resource-group ${d.resourceGroup} --enable-purge-protection true`);
      console.log(`  the Key Vault ${n.vault} exists: it is used as it is (createVault=false)`);
      createVault = false;
    } else if (!/ResourceNotFound|not found/i.test(shown.err)) {
      throw new Error(`cannot read the Key Vault ${n.vault}:\n${shown.err}`);
    } else {
      console.log(`  the Key Vault ${n.vault} is new`);
    }
    if (d.storageName && !d.storeUrl) {
      const location = await az(["storage", "account", "show", ...rg, "--name", d.storageName, "--query", "location", "-o", "tsv"], { allowFailure: true });
      if (location && sameRegion(location, d.location) === false) throw new Error(`the storage account ${d.storageName} is in ${location}, not in ${d.location}; set location in the profile to ${location}`);
      console.log(location ? `  the storage account ${d.storageName} exists: its data stays` : `  the storage account ${d.storageName} is new`);
    }
  }

  const ids = { environmentId, image, tag, tenantId, createVault };
  /** One step of the module infra/switchboard.bicep. Returns its outputs. */
  const platform = platformStatusFromEnv(process.env);
  const deployModule = (deployApp: boolean) =>
    withFile("parameters.json", JSON.stringify(moduleParameters(d, ids, deployApp, deployApp ? platform : null)), async (parameters) => {
      const out = await az([
        "deployment", "group", "create", ...rg, "--name", `${d.prefix}-${deployApp ? "app" : "base"}`,
        "--template-file", MODULE, "--parameters", `@${parameters}`, "--query", "properties.outputs", "-o", "json",
      ]);
      return out ? (JSON.parse(out) as Record<string, { value: string }>) : {};
    });

  step(
    d.storeUrl
      ? `The module, first step: the identity, switchboard's Key Vault and the roles (the store is sqliteless at ${d.storeUrlFromEnv ? "the URL of SWITCHBOARD_STORE_URL" : d.storeUrl}: no storage account; an existing one is kept for a rollback)`
      : "The module, first step: the identity, the store (SQLite with Litestream in Blob Storage), switchboard's Key Vault and the roles",
  );
  await deployModule(false);

  step("Secrets: the seal key and the static upstream secrets in switchboard's Key Vault");
  const vaultId = await read(["keyvault", "show", ...rg, "--name", n.vault, "--query", "id", "-o", "tsv"], "<vault id>");
  // A person (az login) or a service principal (the deploy workflow, azure/login).
  const account = d.dryRun ? { name: "", type: "user" } : (JSON.parse(await az(["account", "show", ...sub, "--query", "user", "-o", "json"])) as { name: string; type: string });
  const asPrincipal = account.type === "servicePrincipal";
  const me = asPrincipal
    ? await az(["ad", "sp", "show", "--id", account.name, "--query", "id", "-o", "tsv"])
    : await read(["ad", "signed-in-user", "show", "--query", "id", "-o", "tsv"], "<your object id>");
  await role(me, asPrincipal ? "ServicePrincipal" : "User", "Key Vault Secrets Officer", vaultId);
  if (d.dryRun) console.log("  (if the vault has no seal-key: 32 random bytes, base64, go to it through a temporary file; never made again)");
  else await ensureSecret(n.vault, "seal-key", () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64"));
  if (d.mcpHosts) {
    // The gateway's iroh key (hex, as mcp-tunnel reads it) and the token of the hello check. Never made again: a new
    // key changes the gateway's endpoint ID, which every sandbox has as GATEWAY_ID.
    if (d.dryRun) console.log(`  (if the vault has no ${MCP_SECRETS.tunnelKey} or ${MCP_SECRETS.controlToken}: 32 random bytes each, through a temporary file; never made again)`);
    else {
      await ensureSecret(n.vault, MCP_SECRETS.tunnelKey, () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex"));
      await ensureSecret(n.vault, MCP_SECRETS.controlToken, () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url"));
    }
  }
  if (platform) {
    // The key of the status endpoint for the platform dashboard: the release workflow's secret PLATFORM_STATUS_KEY,
    // written to the vault on each deploy (so a new key in the workflow is used), through a temporary file.
    if (d.dryRun) console.log(`  (the platform status key goes to the vault as ${PLATFORM_STATUS_SECRET}, through a temporary file)`);
    else await withFile("secret", platform.key, (file) => az(["keyvault", "secret", "set", "--vault-name", n.vault, "--name", PLATFORM_STATUS_SECRET, "--file", file, "--query", "id", "-o", "none"]));
  }
  if (dbToken !== null) {
    // The token of the sqliteless database (SWITCHBOARD_DB_TOKEN), written on each deploy so a new token is used.
    if (d.dryRun) console.log(`  (the sqliteless token goes to the vault as ${DB_TOKEN_SECRET}, through a temporary file)`);
    else await withFile("secret", dbToken, (file) => az(["keyvault", "secret", "set", "--vault-name", n.vault, "--name", DB_TOKEN_SECRET, "--file", file, "--query", "id", "-o", "none"]));
  }
  const missing: string[] = [];
  for (const env of d.staticSecrets) {
    const show = ["keyvault", "secret", "show", "--vault-name", n.vault, "--name", secretName(env), "--query", "id", "-o", "tsv"];
    if (!d.dryRun && !(await az(show, { allowFailure: true }))) missing.push(env);
  }
  if (missing.length > 0) {
    const lines = missing.map((env) => `  az keyvault secret set --vault-name ${n.vault} --name ${secretName(env)} --file <file with the value of ${env}>`);
    throw new Error(`set these secrets in the Key Vault first, then run the deploy again:\n${lines.join("\n")}`);
  }

  /**
   * Makes a secret once (the seal key, the keys of MCP hosts). It is never made again: a new seal key makes every
   * stored credential unreadable, a new tunnel key cuts off every sandbox. A new value is written only when the vault
   * answers that there is no such secret; any other answer stops the deploy. The value goes through a temporary file.
   */
  async function ensureSecret(vault: string, name: string, make: () => string): Promise<void> {
    const show = ["keyvault", "secret", "show", "--vault-name", vault, "--name", name, "--query", "id", "-o", "tsv"];
    // The role of the deployer on a new vault can need some minutes.
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const found = await azRun(show);
      if (found.code === 0 && found.out) return;
      if (/Forbidden/i.test(found.err)) {
        await Bun.sleep(15_000);
        continue;
      }
      if (!/SecretNotFound/.test(found.err)) throw new Error(`cannot read the secret "${name}" of the Key Vault ${vault}:\n${found.err}`);
      const made = await withFile("secret", make(), (file) =>
        azRun(["keyvault", "secret", "set", "--vault-name", vault, "--name", name, "--file", file, "--query", "id", "-o", "tsv"]),
      );
      if (made.code === 0) {
        console.log(`  made the secret "${name}"`);
        return;
      }
      if (/deleted but recoverable|Conflict/i.test(made.err)) {
        throw new Error(`the secret "${name}" is deleted but recoverable; recover it, never make a new one:\n  az keyvault secret recover --vault-name ${vault} --name ${name}`);
      }
      if (!/Forbidden/i.test(made.err)) throw new Error(`cannot write the secret "${name}" to the Key Vault ${vault}:\n${made.err}`);
      await Bun.sleep(15_000);
    }
    throw new Error(`no access to the secret "${name}" of the Key Vault ${vault} after 5 minutes`);
  }

  step("The module, second step: the container app");
  if (d.dryRun) {
    const shown = moduleParameters(d, ids, true);
    // A URL from SWITCHBOARD_STORE_URL is not printed.
    if (d.storeUrlFromEnv) shown.parameters.storeUrl = { value: "<SWITCHBOARD_STORE_URL>" };
    console.log(`  the parameters (no secret values):\n${JSON.stringify(shown, null, 2).replace(/^/gm, "    ")}`);
  }
  console.log(platform ? "  the platform dashboard: the status endpoint is on" : "  the platform dashboard: no status endpoint (PLATFORM_STATUS_KEY or PLATFORM_DASHBOARD_IDS is not set)");
  const outputs = await deployModule(true);
  const fqdn = outputs.fqdn?.value ?? "<app address>";
  // In GitHub Actions the address is masked before it is printed: the logs of a public repository do not show it.
  if (process.env.GITHUB_ACTIONS === "true" && !d.dryRun && outputs.fqdn?.value) console.log(`::add-mask::${fqdn}`);
  const publicAddress = outputs.publicUrl?.value || d.publicUrl || `https://${fqdn}`;
  if (process.env.GITHUB_ACTIONS === "true" && !d.dryRun && d.publicUrl) console.log(`::add-mask::${new URL(d.publicUrl).host}`);
  console.log(`  the public address (SWITCHBOARD_PUBLIC_URL): ${publicAddress}`);
  // The release workflow registers the deploy with the platform dashboard at this address.
  if (process.env.GITHUB_OUTPUT && !d.dryRun) appendFileSync(process.env.GITHUB_OUTPUT, `url=https://${fqdn}\n`);

  step("Check");
  // The web app signs in with a SPA redirect URI of its app registration.
  const webApp = d.webClientId ?? d.entraApiClientId;
  const redirect = `https://${fqdn}/app/`;
  const spa = d.dryRun ? "" : await az(["ad", "app", "show", "--id", webApp, "--query", "spa.redirectUris", "-o", "json"], { allowFailure: true });
  if (!d.dryRun && !(JSON.parse(spa || "[]") as string[]).includes(redirect)) {
    console.warn(`  warning: the app registration ${webApp} has no SPA redirect URI ${redirect}: the explorer cannot sign in. Add it:`);
    console.warn(`    az rest --method PATCH --url "https://graph.microsoft.com/v1.0/applications(appId='${webApp}')" --headers "Content-Type=application/json" --body '${JSON.stringify({ spa: { redirectUris: [...(JSON.parse(spa || "[]") as string[]), redirect] } })}'`);
    console.warn(`  The body must list all existing SPA redirect URIs plus the new one: PATCH replaces the list.`);
  }
  if (!d.dryRun && (await checkHealth(`https://${fqdn}/healthz`, tag)) === 2) {
    console.warn(`  warning: deployed but not verified within 5 minutes (expected image tag ${tag}).`);
    process.exitCode = 2;
  }

  let diskImageId: string | null = null;
  if (d.mcpHosts) {
    step(`MCP hosts: the disk image in the sandbox group ${d.mcpHosts.group}`);
    diskImageId = await ensureDiskImage(d.mcpHosts.group, me, asPrincipal ? "ServicePrincipal" : "User");
  }

  step("Sand (printed only; not run)");
  for (const line of sandSteps(d, fqdn)) console.log(`  ${line}`);
  if (d.mcpHosts) {
    step("MCP hosts (printed only; not run)");
    for (const line of mcpHostSteps(d, diskImageId)) console.log(`  ${line}`);
  }
  console.log(`\nswitchboard: https://${fqdn}/mcp`);

  /**
   * Finds the disk image of the hosts for this source (diskImageName) in the sandbox group, or makes it with the `aca`
   * program (about 8 minutes). The disk image is data of the group, so the deployer gets the data role on the group.
   * Returns its ID; null when it is missing and `aca` is not installed (a warning with the command to run).
   */
  async function ensureDiskImage(group: string, deployer: string, type: "User" | "ServicePrincipal"): Promise<string | null> {
    const root = resolve(import.meta.dir, "..");
    const name = diskImageName(diskSourceFiles(root));
    const region = regionName(d.location);
    const groupId = `/subscriptions/${d.subscription}/resourceGroups/${d.resourceGroup}/providers/Microsoft.App/sandboxGroups/${group}`;
    await role(deployer, type, SANDBOX_DATA_OWNER, groupId);
    const url = `https://management.${region}.azuredevcompute.io/subscriptions/${d.subscription}/resourceGroups/${d.resourceGroup}/sandboxGroups/${group}/diskimages?api-version=${SANDBOX_DATA_API}`;
    const create = ["sandboxgroup", "disk", "create", "-s", d.subscription, "-g", d.resourceGroup, "--group", group, "--region", region, "--name", name, "--source", "<the files of DISK_SOURCES, with the Dockerfile at the top>"];
    if (d.dryRun) {
      await az(["rest", "--method", "get", "--url", url, "--resource", "https://management.azuredevcompute.io", "-o", "json"]);
      console.log(`  (if the group has no disk image ${name}: aca ${create.join(" ")})`);
      return null;
    }
    type Disk = { id: string; name?: string; status?: { state?: string; errorMessage?: string } };
    /** The disk image with this name; waits while it is being made. The new data role can need some minutes. */
    const find = async (): Promise<Disk | null> => {
      for (let attempt = 0; attempt < 80; attempt += 1) {
        const listed = await azRun(["rest", "--method", "get", "--url", url, "--resource", "https://management.azuredevcompute.io", "-o", "json"]);
        if (listed.code !== 0) {
          if (/Forbidden|Unauthorized|40[13]|AuthorizationFailed|PermissionDenied/i.test(listed.err) && attempt < 20) {
            await Bun.sleep(15_000);
            continue;
          }
          throw new Error(`cannot list the disk images of the sandbox group ${group}:\n${listed.err}`);
        }
        const disk = ((JSON.parse(listed.out || "{}") as { value?: Disk[] }).value ?? []).find((item) => item.name === name) ?? null;
        const state = disk?.status?.state;
        if (!disk || state === "Ready") return disk;
        if (/Fail/i.test(state ?? "")) {
          throw new Error(`the disk image ${name} (${disk.id}) failed: ${disk.status?.errorMessage ?? ""}\n  delete it, then deploy again: aca sandboxgroup disk delete -s ${d.subscription} -g ${d.resourceGroup} --group ${group} --region ${region} --id ${disk.id}`);
        }
        console.log(`  the disk image ${name} is ${state ?? "not ready"}; waiting`);
        await Bun.sleep(15_000);
      }
      throw new Error(`the disk image ${name} is not ready after 20 minutes`);
    };
    const found = await find();
    if (found) {
      console.log(`  the disk image ${name} exists (${found.id}); not made again`);
      return found.id;
    }
    const aca = Bun.which("aca");
    if (!aca) {
      console.warn(`  warning: the sandbox group has no disk image ${name}, and the program "aca" is not installed. Make it from a computer with aca:`);
      console.warn(`    scripts/sandbox-disk.sh ${MCP_HOST_IMAGE} ${d.resourceGroup} ${group} ${region} ${name}`);
      return null;
    }
    // The build context: only the files of the image, with its Dockerfile at the top (as scripts/sandbox-disk.sh).
    const context = join(tmpdir(), `switchboard-disk-${crypto.randomUUID()}`);
    try {
      for (const path of DISK_SOURCES) {
        mkdirSync(join(context, dirname(path)), { recursive: true });
        cpSync(join(root, path), join(context, path), { recursive: true });
      }
      cpSync(join(root, "images", MCP_HOST_IMAGE, "Dockerfile"), join(context, "Dockerfile"));
      console.log(`  making the disk image ${name} with aca (about 8 minutes)`);
      const child = Bun.spawn([aca, ...create.slice(0, -1), context], { stdin: "ignore", stdout: "pipe", stderr: "pipe", env: { ...process.env, ACA_SUBSCRIPTION: d.subscription } });
      const [, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      if (code !== 0) throw new Error(`aca sandboxgroup disk create failed:\n${err.trim().split("\n").slice(-20).join("\n")}`);
    } finally {
      rmSync(context, { recursive: true, force: true });
    }
    const made = await find();
    if (!made) throw new Error(`aca made no disk image ${name} in the sandbox group ${group}`);
    console.log(`  made the disk image ${name} (${made.id})`);
    return made.id;
  }
}

if (import.meta.main) {
  await main().catch((error) => {
    console.error(`deploy: ${(error as Error).message}`);
    process.exit(1);
  });
}
