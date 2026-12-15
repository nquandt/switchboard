import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";
import {
  ADO_MCP_DOCKERFILE,
  DB_TOKEN_SECRET,
  dbTokenFromEnv,
  deployImages,
  DISK_SOURCES,
  diskImageName,
  diskSourceFiles,
  hostConfig,
  localBuildCommand,
  MCP_SECRETS,
  MCP_TUNNEL_DOCKERFILE,
  mcpHostSteps,
  missingImageMessage,
  MODULE,
  moduleParameters,
  parseDeployment,
  PLATFORM_STATUS_SECRET,
  platformStatusFromEnv,
  regionName,
  resourceNames,
  sameRegion,
  parseStore,
  sandSteps,
  secretName,
} from "../scripts/deploy.ts";
import { parseConfig } from "../src/config.ts";

const API = "11111111-2222-3333-4444-555555555555";
const SAND = "66666666-7777-8888-9999-000000000000";
const SEED = JSON.stringify({
  upstreams: [
    { name: "github", url: "https://api.githubcopilot.com/mcp/", credential: { kind: "per-user" } },
    { name: "docs", url: "https://docs.example.com/mcp", credential: { kind: "static", env: "DOCS_MCP_TOKEN" } },
  ],
  rules: [{ upstreams: ["github", "docs"], maxTier: "read" }],
});
const profile = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    subscription: "sub",
    resourceGroup: "rg-switchboard",
    registry: "exampleacr",
    entraApiClientId: API.toUpperCase(),
    sandAppId: SAND,
    seedConfig: "seed.json",
    staticSecrets: ["DOCS_MCP_TOKEN"],
    ...extra,
  });
const files = (raw: string) => {
  // The script resolves paths with the platform separator (a backslash path on Windows).
  const path = raw.replaceAll("\\", "/");
  if (path.endsWith("/profiles/seed.json")) return SEED;
  throw new Error(`no file ${path}`);
};

describe("parseDeployment", () => {
  test("reads the agent identities (Sand's format) and checks that GitHub App keys are in switchboard's vault", () => {
    const vault = resourceNames({ prefix: "switchboard", subscription: "sub", resourceGroup: "rg-switchboard" }).vault;
    const seed = JSON.stringify({
      upstreams: [
        {
          name: "github",
          url: "https://api.githubcopilot.com/mcp/",
          credentials: [{ owners: ["agent:*"], kind: "github-app", appId: "1", keyUrl: `https://${vault}.vault.azure.net/keys/gh-app`, installations: { "agent:*": 2 } }],
        },
      ],
    });
    const more = (raw: string) => {
      const path = raw.replaceAll("\\", "/");
      if (path.endsWith("/profiles/seed2.json")) return seed;
      if (path.endsWith("/profiles/identities.json")) return JSON.stringify({ blueprints: [], identities: [{ name: "release-bot", blueprint: "b", clientId: SAND.toUpperCase(), users: [] }] });
      return files(path);
    };
    const d = parseDeployment([], profile({ seedConfig: "seed2.json", staticSecrets: [], identities: "identities.json" }), more, "/x/profiles");
    expect(JSON.parse(d.identities)).toEqual([{ name: "release-bot", clientId: SAND }]);
    expect(d.vaultName).toBe(vault);
    const other = (path: string) => (path.replaceAll("\\", "/").endsWith("seed2.json") ? seed.replace(vault, "othervault") : more(path));
    expect(() => parseDeployment([], profile({ seedConfig: "seed2.json", staticSecrets: [] }), other, "/x/profiles")).toThrow("switchboard's vault");
    // A named vault: the keys must be in that one.
    expect(parseDeployment([], profile({ seedConfig: "seed2.json", staticSecrets: [], vaultName: "othervault" }), other, "/x/profiles").vaultName).toBe("othervault");
    // The shared-vault and signing-key fields are gone.
    expect(() => parseDeployment([], profile({ signingKeys: ["gh-app"] }), files, "/x/profiles")).toThrow('unknown field "signingKeys"');
    expect(() => parseDeployment([], profile({ managedSecretsPrefix: "x-" }), files, "/x/profiles")).toThrow('unknown field "managedSecretsPrefix"');
    expect(() => parseDeployment([], profile({ vaultName: "Bad_Vault" }), files, "/x/profiles")).toThrow("vaultName");
  });

  test("reads the profile, resolves the seed next to it, and lowers the ids", () => {
    const d = parseDeployment([], profile(), files, "/x/profiles");
    expect(d).toMatchObject({ entraApiClientId: API, sandAppId: SAND, minReplicas: 0, prefix: "switchboard", staticSecrets: ["DOCS_MCP_TOKEN"] });
    expect(JSON.parse(d.seedConfig).upstreams).toHaveLength(2);
    expect(parseDeployment(["--min-replicas", "1"], profile(), files, "/x/profiles").minReplicas).toBe(1);
  });

  test("refuses unknown fields, bad ids, a bad seed, and a static secret missing from staticSecrets", () => {
    expect(() => parseDeployment([], profile({ password: "x" }), files, "/x/profiles")).toThrow('unknown field "password"');
    expect(() => parseDeployment([], profile({ entraApiClientId: "nope" }), files, "/x/profiles")).toThrow("UUID");
    expect(() => parseDeployment([], profile({ minReplicas: 2 }), files, "/x/profiles")).toThrow("0 or 1");
    expect(() => parseDeployment([], profile({ seedConfig: "other.json" }), files, "/x/profiles")).toThrow("not valid");
    expect(() => parseDeployment([], profile({ staticSecrets: [] }), files, "/x/profiles")).toThrow("DOCS_MCP_TOKEN");
    expect(() => parseDeployment([], profile({ staticSecrets: ["lower"] }), files, "/x/profiles")).toThrow("staticSecrets");
  });

  test("storageName names an existing storage account (3 to 24 lower-case letters or digits); none: the module's name", () => {
    expect(parseDeployment([], profile(), files, "/x/profiles").storageName).toBeNull();
    expect(parseDeployment([], profile({ storageName: "examplestore1" }), files, "/x/profiles").storageName).toBe("examplestore1");
    expect(parseDeployment(["--storage-name", "flagstore1"], profile({ storageName: "profilestore" }), files, "/x/profiles").storageName).toBe("flagstore1");
    for (const bad of ["ab", "Upper1", "with-hyphen", "a".repeat(25)]) {
      expect(() => parseDeployment([], profile({ storageName: bad }), files, "/x/profiles")).toThrow("storageName");
    }
  });

  test("upstreamIdentities must be in the deploy's resource group (each product deploys alone)", () => {
    const id = (rg: string) => `/subscriptions/sub/resourceGroups/${rg}/providers/Microsoft.ManagedIdentity/userAssignedIdentities/ado-id`;
    expect(parseDeployment([], profile({ upstreamIdentities: [id("RG-Switchboard")] }), files, "/x/profiles").upstreamIdentities).toEqual([id("RG-Switchboard")]);
    expect(() => parseDeployment([], profile({ upstreamIdentities: [id("rg-sand")] }), files, "/x/profiles")).toThrow("must be in the resource group rg-switchboard");
    const otherSubscription = id("rg-switchboard").replace("/subscriptions/sub/", "/subscriptions/other/");
    expect(() => parseDeployment([], profile({ upstreamIdentities: [otherSubscription] }), files, "/x/profiles")).toThrow("must be in the resource group");
  });

  test("resolves seedConfig and identities relative to the profile, and other paths relative to the working folder", () => {
    const seen: string[] = [];
    const record = (raw: string) => {
      const path = raw.replaceAll("\\", "/");
      seen.push(path);
      if (path.endsWith("/identities.json")) return JSON.stringify({ blueprints: [], identities: [] });
      if (path.endsWith("/seed.json")) return SEED;
      throw new Error(`no file ${path}`);
    };
    parseDeployment([], profile({ identities: "identities.json" }), record, "/runner/temp/deploy");
    expect(seen.every((path) => path.endsWith("/runner/temp/deploy/identities.json") || path.endsWith("/runner/temp/deploy/seed.json"))).toBe(true);
    expect(seen).toHaveLength(2);
  });
});

test("resource names fit the Azure limits", () => {
  const n = resourceNames({ prefix: "switchboard-organization-wide", subscription: "s", resourceGroup: "r" });
  expect(n.vault).toMatch(/^[a-z][a-z0-9-]{1,22}[a-z0-9]$/);
});

const bicep = readFileSync(MODULE, "utf8");
/** The parameters of the module: name, and whether it has a default. */
const declared = new Map([...bicep.matchAll(/^param (\w+) \w+( =)?/gm)].map((m) => [m[1]!, m[2] !== undefined]));

test("the module parameters are the parameters of infra/switchboard.bicep, with no secret value", () => {
  const d = parseDeployment([], profile(), files, "/x/profiles");
  const ids = { environmentId: "env-id", image: "ghcr.io/nquandt/switchboard:v0.1.0", tag: "v0.1.0", tenantId: "tenant" };
  const { parameters } = moduleParameters(d, ids, true);
  for (const name of Object.keys(parameters)) expect(declared.has(name)).toBe(true);
  for (const [name, hasDefault] of declared) if (!hasDefault) expect(parameters).toHaveProperty(name);
  expect(parameters).toMatchObject({
    entraApiClientId: { value: API },
    sandAppId: { value: SAND },
    staticSecrets: { value: ["DOCS_MCP_TOKEN"] },
    vaultName: { value: resourceNames(d).vault },
    createVault: { value: true },
    minReplicas: { value: 0 },
    deployApp: { value: true },
  });
  expect(moduleParameters(d, ids, false).parameters.deployApp).toEqual({ value: false });
  // An existing vault: only the roles. An existing storage account: its name.
  expect(moduleParameters(d, { ...ids, createVault: false }, false).parameters.createVault).toEqual({ value: false });
  expect(parameters.storageName).toEqual({ value: "" });
  const named = parseDeployment([], profile({ storageName: "examplestore2" }), files, "/x/profiles");
  expect(moduleParameters(named, ids, true).parameters.storageName).toEqual({ value: "examplestore2" });
  expect(JSON.stringify(parameters)).not.toMatch(/"value":"[A-Za-z0-9+/]{43}="/);
});

test("publicUrl: empty by default (the module uses the app's own address), or an https origin such as a custom domain", () => {
  const ids = { environmentId: "env-id", image: "ghcr.io/nquandt/switchboard:v0.1.0", tag: "v0.1.0", tenantId: "tenant" };
  expect(moduleParameters(parseDeployment([], profile(), files, "/x/profiles"), ids, true).parameters.publicUrl).toEqual({ value: "" });
  const custom = parseDeployment([], profile({ publicUrl: "https://Switchboard.example.com/" }), files, "/x/profiles");
  expect(moduleParameters(custom, ids, true).parameters.publicUrl).toEqual({ value: "https://switchboard.example.com" });
  expect(parseDeployment(["--public-url", "https://sb.example.com"], profile(), files, "/x/profiles").publicUrl).toBe("https://sb.example.com");
  for (const bad of ["http://sb.example.com", "https://sb.example.com/app", "sb.example.com"]) {
    expect(() => parseDeployment([], profile({ publicUrl: bad }), files, "/x/profiles")).toThrow("publicUrl");
  }
  // The module always gives the service its public address: the service refuses to start without it.
  expect(bicep).toContain("{ name: 'SWITCHBOARD_PUBLIC_URL', value: publicAddress }");
  expect(bicep).toContain("var publicAddress = empty(publicUrl) ? 'https://${appName}.${containerEnv.properties.defaultDomain}' : publicUrl");
});

test("azureDevOpsSidecar turns on the Azure DevOps MCP sidecar, with the pinned source of its image", () => {
  const ids = { environmentId: "env-id", image: "ghcr.io/nquandt/switchboard:v0.1.0", tag: "v0.1.0", tenantId: "tenant" };
  expect(moduleParameters(parseDeployment([], profile(), files, "/x/profiles"), ids, true).parameters.azureDevOpsSidecar).toEqual({ value: false });
  const d = parseDeployment([], profile({ azureDevOpsSidecar: true }), files, "/x/profiles");
  expect(moduleParameters(d, ids, true).parameters.azureDevOpsSidecar).toEqual({ value: true });
  expect(parseDeployment(["--azure-devops-sidecar"], profile(), files, "/x/profiles").azureDevOpsSidecar).toBe(true);
  expect(() => parseDeployment([], profile({ azureDevOpsSidecar: "contoso" }), files, "/x/profiles")).toThrow("azureDevOpsSidecar");
  // The sidecar has no organization: the upstream URL names it.
  expect(bicep).not.toContain("ADO_ORG");
  expect(readFileSync(join(import.meta.dir, "..", ADO_MCP_DOCKERFILE), "utf8")).toContain("/opt/mcp-adapter/main.ts");
  // The sidecar listens on 127.0.0.1 only, and its default image is the release's azure-devops-mcp.
  expect(bicep).toContain("{ name: 'MCP_HOST', value: '127.0.0.1' }");
  expect(bicep).toContain("replace(image, '/switchboard:', '/azure-devops-mcp:')");
});

test("the module sets only variables that the service reads, keeps one replica, and reads secrets from the vault", () => {
  const source = ["src/main.ts", "src/startup.ts", "src/auth.ts", "src/handoff/azure.ts"].map((file) => readFileSync(join(import.meta.dir, "..", file), "utf8")).join("\n");
  for (const [, name] of bicep.matchAll(/name: '(SWITCHBOARD_\w+)'/g)) expect(source).toContain(name!);
  expect(bicep).toContain("maxReplicas: 1");
  expect(bicep).toContain("{ name: 'SWITCHBOARD_SEAL_KEY', secretRef: 'seal-key' }");
  expect(bicep).not.toMatch(/@secure\(\)/);
  // The secret names of the module and of the script agree.
  expect(bicep).toContain("'static-${replace(toLower(env), '_', '-')}'");
  expect(secretName("DOCS_MCP_TOKEN")).toBe("static-docs-mcp-token");
  expect(bicep).toContain("{ name: 'SWITCHBOARD_SECRETS_VAULT', value: vaultUri }");
  expect(bicep).not.toContain("SWITCHBOARD_SECRETS_PREFIX");
});

test("the module makes switchboard's own vault and gives the identity the two officer roles on it", () => {
  expect(bicep).toContain("enableRbacAuthorization: true");
  expect(bicep).toContain("enablePurgeProtection: true");
  expect(bicep).toContain("enableSoftDelete: true");
  // Key Vault Secrets Officer and Key Vault Crypto Officer (Azure built-in role IDs).
  expect(bicep).toContain("'b86a8fe4-44ce-4948-aee5-eccb2c155cd7'");
  expect(bicep).toContain("'14b46e9e-c2b7-41b4-b07b-48a6ebf60603'");
  // No per-secret or per-key roles, no shared-vault prefix.
  expect(bicep).not.toMatch(/secretPrefix|signingKeys|Secrets User|Crypto User/);
});

test("the Sand steps give Sand's gateway object (Sand 0.19.0 and later) and the app role", () => {
  const d = parseDeployment([], profile(), files, "/x/profiles");
  const text = sandSteps(d, "switchboard.example.azurecontainerapps.io").join("\n");
  expect(text).toContain(`"gateway": {"url":"https://switchboard.example.azurecontainerapps.io","auth":{"kind":"entra","audience":"api://${API}"}}`);
  expect(text).not.toContain("SAND_SERVICES");
  expect(text).toContain("Switchboard.Relay");
  // An entra upstream in the seed: its resource is a tokenResource of the gateway.
  const ado = (raw: string) =>
    raw.replaceAll("\\", "/").endsWith("/profiles/ado.json")
      ? JSON.stringify({ upstreams: [{ name: "ado", url: "http://127.0.0.1:8090/mcp/org", credentials: [{ owners: ["agent:*"], kind: "entra", resource: "499b84ac-1321-427f-aa17-267ca6975798" }] }] })
      : files(raw);
  const withAdo = parseDeployment([], profile({ seedConfig: "ado.json", staticSecrets: [] }), ado, "/x/profiles");
  expect(sandSteps(withAdo, "sb.example").join("\n")).toContain('"tokenResources":["499b84ac-1321-427f-aa17-267ca6975798"]');
});

test("sameRegion compares the display name and the name of a region", () => {
  expect(sameRegion("Central US", "centralus")).toBe(true);
  expect(sameRegion("centralus", "eastus2")).toBe(false);
  expect(sameRegion(undefined, "centralus")).toBeUndefined();
});

describe("mcpHosts", () => {
  const ids = { environmentId: "env-id", image: "ghcr.io/nquandt/switchboard:v0.9.0", tag: "v0.9.0", tenantId: "tenant" };

  test("off by default: no parameter, so the deploy is the same as before", () => {
    const d = parseDeployment([], profile(), files, "/x/profiles");
    expect(d.mcpHosts).toBeNull();
    expect(moduleParameters(d, ids, true).parameters).not.toHaveProperty("mcpHostsGroup");
    expect(parseDeployment([], profile({ mcpHosts: false }), files, "/x/profiles").mcpHosts).toBeNull();
    expect(mcpHostSteps(d, "id")).toEqual([]);
  });

  test("true: the group <prefix>-hosts; an object names the group; the flag takes JSON", () => {
    expect(parseDeployment([], profile({ mcpHosts: true }), files, "/x/profiles").mcpHosts).toEqual({ group: "switchboard-hosts" });
    expect(parseDeployment([], profile({ mcpHosts: true, prefix: "sb-poc" }), files, "/x/profiles").mcpHosts).toEqual({ group: "sb-poc-hosts" });
    const d = parseDeployment([], profile({ mcpHosts: { group: "switchboard-hosts-poc" } }), files, "/x/profiles");
    expect(d.mcpHosts).toEqual({ group: "switchboard-hosts-poc" });
    expect(moduleParameters(d, ids, false).parameters.mcpHostsGroup).toEqual({ value: "switchboard-hosts-poc" });
    expect(moduleParameters(d, ids, true).parameters.mcpHostsGroup).toEqual({ value: "switchboard-hosts-poc" });
    expect(parseDeployment(["--mcp-hosts", "true"], profile(), files, "/x/profiles").mcpHosts).toEqual({ group: "switchboard-hosts" });
    expect(parseDeployment(["--mcp-hosts", '{"group":"flag-group"}'], profile({ mcpHosts: true }), files, "/x/profiles").mcpHosts).toEqual({ group: "flag-group" });
    expect(parseDeployment(["--mcp-hosts", "false"], profile({ mcpHosts: true }), files, "/x/profiles").mcpHosts).toBeNull();
  });

  test("refuses other shapes and bad group names", () => {
    for (const bad of ["yes", 1, [], {}, { group: "Bad_Group" }, { group: "ok-group", size: "250m" }, { group: "ab" }]) {
      expect(() => parseDeployment([], profile({ mcpHosts: bad }), files, "/x/profiles")).toThrow("mcpHosts");
    }
    expect(() => parseDeployment(["--mcp-hosts", "group"], profile(), files, "/x/profiles")).toThrow("mcpHosts");
  });

  test("the module parameters are declared, and the module makes the group, the role, the gateway and its settings", () => {
    const d = parseDeployment([], profile({ mcpHosts: true }), files, "/x/profiles");
    for (const name of Object.keys(moduleParameters(d, ids, true).parameters)) expect(declared.has(name)).toBe(true);
    expect(declared.get("mcpHostsGroup")).toBe(true);
    expect(declared.get("mcpTunnelImage")).toBe(true);
    // The sandbox group has no managed identity: code in a sandbox must not get a token.
    const group = /resource sandboxGroup 'Microsoft\.App\/sandboxGroups@[^']+' = if \(mcpHosts\) \{[\s\S]*?\n\}/.exec(bicep)?.[0] ?? "";
    expect(group).toContain("properties: {}");
    expect(group).not.toContain("identity");
    // Container Apps SandboxGroup Data Owner (Azure built-in role ID), for switchboard's identity, on the group.
    expect(bicep).toContain("'c24cf47c-5077-412d-a19c-45202126392c'");
    expect(bicep).toMatch(/scope: sandboxGroup\n/);
    // The gateway: the release's mcp-tunnel image, on 127.0.0.1 only, with its key and the control token from the vault.
    expect(bicep).toContain("replace(image, '/switchboard:', '/mcp-tunnel:')");
    expect(bicep).toContain("{ name: 'MCP_TUNNEL_LISTEN', value: '127.0.0.1:${mcpGatewayPort}' }");
    expect(bicep).toContain("{ name: 'MCP_TUNNEL_SECRET', secretRef: 'mcp-tunnel-key' }");
    expect(bicep).toContain("{ name: 'MCP_TUNNEL_CONTROL_TOKEN', secretRef: 'mcp-control-token' }");
    expect(bicep).toContain("{ name: 'SWITCHBOARD_CONTROL_TOKEN', secretRef: 'mcp-control-token' }");
    expect(bicep).toContain("{ name: 'SWITCHBOARD_MCP_GATEWAY', value: 'http://127.0.0.1:${mcpGatewayPort}' }");
    expect(bicep).toContain("/internal/hosts/hello");
    for (const name of Object.values(MCP_SECRETS)) expect(bicep).toContain(`'${vaultSecretUrl(name)}'`);
    // The tunnel reads these variables (clap env names).
    const tunnel = readFileSync(join(import.meta.dir, "..", "tunnel", "src", "main.rs"), "utf8");
    for (const [, name] of bicep.matchAll(/name: '(MCP_TUNNEL_\w+)'/g)) expect(tunnel).toContain(`env = "${name}"`);
    expect(readFileSync(join(import.meta.dir, "..", MCP_TUNNEL_DOCKERFILE), "utf8")).toContain('ENTRYPOINT ["/usr/local/bin/mcp-tunnel"]');
  });

  test("the disk image name is a hash of the source files; the script and the deploy copy the same files", () => {
    const a = [{ path: "x/a", text: "one\n" }, { path: "x/b", text: "two\n" }];
    expect(diskImageName(a)).toMatch(/^mcp-host-[0-9a-f]{12}$/);
    expect(diskImageName([...a].reverse())).toBe(diskImageName(a));
    expect(diskImageName([{ path: "x/a", text: "one\r\n" }, a[1]!])).toBe(diskImageName(a));
    expect(diskImageName([{ path: "x/a", text: "one!\n" }, a[1]!])).not.toBe(diskImageName(a));
    const root = join(import.meta.dir, "..");
    const real = diskSourceFiles(root);
    expect(real.some((file) => file.path === "tunnel/src/main.rs")).toBe(true);
    expect(real.some((file) => file.path === "images/azure-devops-mcp-host/Dockerfile")).toBe(true);
    const script = readFileSync(join(root, "scripts", "sandbox-disk.sh"), "utf8");
    const listed = /for path in (.+); do/.exec(script)?.[1]!.split(" ").map((item) => item.replaceAll('"', "").replace("$image", "azure-devops-mcp-host"));
    expect(listed).toEqual(DISK_SOURCES);
  });

  test("the printed host object is a valid upstream host", () => {
    const d = parseDeployment([], profile({ mcpHosts: true, location: "Central US" }), files, "/x/profiles");
    expect(regionName("Central US")).toBe("centralus");
    const host = hostConfig(d, "00000000-0000-4000-8000-00000000d15c");
    expect(host).toEqual({ kind: "sandbox", subscriptionId: "sub", resourceGroup: "rg-switchboard", group: "switchboard-hosts", region: "centralus", diskImage: "00000000-0000-4000-8000-00000000d15c" });
    const config = parseConfig({ upstreams: [{ name: "ado", url: "http://mcp-host/mcp/contoso", credential: { kind: "per-user" }, host }] });
    expect(config.upstreams[0]!.host).toMatchObject(host);
    expect(mcpHostSteps(d, "id-1").join("\n")).toContain('"diskImage":"id-1"');
    expect(mcpHostSteps(d, null).join("\n")).toContain("no disk image");
  });
});

function vaultSecretUrl(name: string): string {
  return `${"${vaultUri}"}secrets/${name}`;
}

describe("the platform dashboard (platform ADR 0009)", () => {
  const KEY = "ab".repeat(32);
  const DASH = "cd".repeat(32);
  const ids = { environmentId: "env-id", image: "ghcr.io/nquandt/switchboard:v0.1.0", tag: "v0.1.0", tenantId: "tenant" };

  test("the status endpoint is on only with the key and the dashboard IDs", () => {
    expect(platformStatusFromEnv({})).toBeNull();
    expect(platformStatusFromEnv({ PLATFORM_STATUS_KEY: KEY })).toBeNull();
    expect(platformStatusFromEnv({ PLATFORM_DASHBOARD_IDS: DASH })).toBeNull();
    expect(platformStatusFromEnv({ PLATFORM_STATUS_KEY: KEY.toUpperCase(), PLATFORM_DASHBOARD_IDS: ` ${DASH} ,` })).toEqual({ key: KEY, dashboardIds: DASH });
    expect(() => platformStatusFromEnv({ PLATFORM_STATUS_KEY: "short", PLATFORM_DASHBOARD_IDS: DASH })).toThrow("64 hexadecimal");
    expect(() => platformStatusFromEnv({ PLATFORM_STATUS_KEY: KEY, PLATFORM_DASHBOARD_IDS: "nope" })).toThrow("not an endpoint ID");
  });

  test("without it the module parameters do not change; with it they are parameters of the module", () => {
    const d = parseDeployment([], profile(), files, "/x/profiles");
    const off = moduleParameters(d, ids, true).parameters;
    expect(off).not.toHaveProperty("platformDashboardIds");
    const on = moduleParameters(d, ids, true, { key: KEY, dashboardIds: DASH }).parameters;
    expect(on.platformDashboardIds).toEqual({ value: DASH });
    expect(declared.get("platformDashboardIds")).toBe(true);
    // The key never goes in the parameters: the module reads it from the vault, by the name the script writes.
    expect(JSON.stringify(on)).not.toContain(KEY);
    expect(bicep).toContain(`keyVaultUrl: '\${vaultUri}secrets/${PLATFORM_STATUS_SECRET}'`);
    expect(bicep).toContain("{ name: 'PLATFORM_STATUS_KEY', secretRef: 'platform-status-key' }");
  });
});

describe("images: the deploy never builds in Azure", () => {
  test("--build takes only local; it is a flag, not a profile field", () => {
    expect(parseDeployment([], profile(), files, "/x/profiles").build).toBeNull();
    expect(parseDeployment(["--build", "local"], profile(), files, "/x/profiles").build).toBe("local");
    expect(() => parseDeployment(["--build", "acr"], profile(), files, "/x/profiles")).toThrow('only "local"');
    expect(() => parseDeployment([], profile({ build: "local" }), files, "/x/profiles")).toThrow('unknown field "build"');
  });

  test("the images of the deploy follow the profile, all with one tag", () => {
    expect(deployImages({ azureDevOpsSidecar: false, mcpHosts: null }, "v0.12.0")).toEqual([
      { repository: "switchboard", tag: "v0.12.0", file: "Dockerfile", buildArgs: { IMAGE_TAG: "v0.12.0" } },
    ]);
    const all = deployImages({ azureDevOpsSidecar: true, mcpHosts: { group: "switchboard-hosts" } }, "abc1234");
    expect(all.map((image) => `${image.repository}:${image.tag} ${image.file}`)).toEqual([
      "switchboard:abc1234 Dockerfile",
      `azure-devops-mcp:abc1234 ${ADO_MCP_DOCKERFILE}`,
      `mcp-tunnel:abc1234 ${MCP_TUNNEL_DOCKERFILE}`,
    ]);
  });

  test("--build local: docker buildx for linux/amd64, one manifest, pushed; the image tag goes to /healthz", () => {
    const [image] = deployImages({ azureDevOpsSidecar: false, mcpHosts: null }, "v0.12.0");
    expect(localBuildCommand(image!)).toEqual([
      "docker", "buildx", "build", "--platform", "linux/amd64", "--provenance=false", "--sbom=false",
      "--file", "Dockerfile", "--build-arg", "IMAGE_TAG=v0.12.0", "--tag", "ghcr.io/nquandt/switchboard:v0.12.0", "--push", ".",
    ]);
  });

  test("a missing image names the two ways to get it; the images and the release are in GHCR, no ACR", () => {
    const text = missingImageMessage("ghcr.io/nquandt/switchboard:v0.12.0");
    expect(text).toContain("job \"image\"");
    expect(text).toContain("--build local");
    const script = readFileSync(join(import.meta.dir, "..", "scripts", "deploy.ts"), "utf8");
    expect(script).not.toMatch(/"acr", "build"|"acr", "run"|"acr", "task"|azurecr\.io|"acr"/);
    const release = readFileSync(join(import.meta.dir, "..", ".github", "workflows", "release.yml"), "utf8");
    expect(release).not.toMatch(/az acr|azurecr\.io|SWITCHBOARD_REGISTRY/);
  });
});

describe("the store: sqliteless (profile store.url, token SWITCHBOARD_DB_TOKEN)", () => {
  /**
   * The output of the deploy for two profiles without store, written by the deploy before the store setting (the
   * minimal profile and one with every field): the deployment and the module parameters of both steps, with and
   * without the platform status. It must stay the same, byte for byte.
   */
  const baseline = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "deploy-file-store.json"), "utf8")) as {
    files: Record<string, string>;
    ids: Parameters<typeof moduleParameters>[1];
    platform: NonNullable<Parameters<typeof moduleParameters>[3]>;
  } & Record<"minimal" | "full", { profile: Record<string, unknown>; deployment: unknown; base: unknown; app: unknown; appWithPlatform: unknown }>;
  const parse = (profileObject: Record<string, unknown>) =>
    parseDeployment([], JSON.stringify(profileObject), (path) => baseline.files[basename(path)] ?? "", "/x/profiles");

  test("a profile without store deploys byte for byte as before", () => {
    for (const name of ["minimal", "full"] as const) {
      const expected = baseline[name];
      const d = parse(expected.profile);
      expect(JSON.stringify(d)).toBe(JSON.stringify(expected.deployment));
      expect(JSON.stringify(moduleParameters(d, baseline.ids, false))).toBe(JSON.stringify(expected.base));
      expect(JSON.stringify(moduleParameters(d, baseline.ids, true))).toBe(JSON.stringify(expected.app));
      expect(JSON.stringify(moduleParameters(d, baseline.ids, true, baseline.platform))).toBe(JSON.stringify(expected.appWithPlatform));
      expect(dbTokenFromEnv(d, { SWITCHBOARD_DB_TOKEN: "ignored" })).toBeNull();
    }
  });

  test("store.url goes to the module as storeUrl; nothing else changes and no token is a parameter", () => {
    const url = "https://db.example.com/switchboard/";
    for (const name of ["minimal", "full"] as const) {
      const expected = baseline[name];
      const d = parse({ ...expected.profile, store: { url } });
      expect(d.storeUrl).toBe(url);
      const { storeUrl: _storeUrl, ...rest } = d;
      expect(JSON.stringify(rest)).toBe(JSON.stringify(expected.deployment));
      for (const [deployApp, platform, before] of [
        [false, null, expected.base],
        [true, null, expected.app],
        [true, baseline.platform, expected.appWithPlatform],
      ] as const) {
        const parameters = moduleParameters(d, baseline.ids, deployApp, platform);
        expect(parameters.parameters.storeUrl).toEqual({ value: url });
        const { storeUrl: _url, ...others } = parameters.parameters;
        expect(JSON.stringify({ ...parameters, parameters: others })).toBe(JSON.stringify(before));
        expect(JSON.stringify(parameters)).not.toContain("secret-token");
      }
    }
  });

  test("store.url from SWITCHBOARD_STORE_URL when the profile has no store; the profile field wins", () => {
    const url = "https://db.example.com/switchboard/";
    const parseEnv = (profileObject: Record<string, unknown>, env: Record<string, string | undefined>) =>
      parseDeployment([], JSON.stringify(profileObject), (path) => baseline.files[basename(path)] ?? "", "/x/profiles", env);
    const fromEnv = parseEnv(baseline.minimal.profile, { SWITCHBOARD_STORE_URL: ` ${url} ` });
    expect(fromEnv.storeUrl).toBe(url);
    expect(fromEnv.storeUrlFromEnv).toBe(true);
    expect(moduleParameters(fromEnv, baseline.ids, true).parameters.storeUrl).toEqual({ value: url });
    expect(() => dbTokenFromEnv(fromEnv, {})).toThrow("SWITCHBOARD_DB_TOKEN is missing or empty");
    // Empty: no store, and the deploy is byte for byte as before.
    for (const value of ["", "  "]) {
      const d = parseEnv(baseline.minimal.profile, { SWITCHBOARD_STORE_URL: value });
      expect(JSON.stringify(d)).toBe(JSON.stringify(baseline.minimal.deployment));
    }
    const other = "https://other.example.com/switchboard/";
    const profileWins = parseEnv({ ...baseline.minimal.profile, store: { url: other } }, { SWITCHBOARD_STORE_URL: url });
    expect(profileWins.storeUrl).toBe(other);
    expect(profileWins.storeUrlFromEnv).toBeUndefined();
    expect(() => parseEnv(baseline.minimal.profile, { SWITCHBOARD_STORE_URL: "http://db.example.com/switchboard/" })).toThrow(
      "SWITCHBOARD_STORE_URL: store.url must be an HTTPS URL",
    );
  });

  test("the token comes only from SWITCHBOARD_DB_TOKEN; without it the deploy stops", () => {
    const d = parse({ ...baseline.minimal.profile, store: { url: "https://db.example.com/switchboard/" } });
    expect(dbTokenFromEnv(d, { SWITCHBOARD_DB_TOKEN: " secret-token " })).toBe("secret-token");
    for (const env of [{}, { SWITCHBOARD_DB_TOKEN: "" }, { SWITCHBOARD_DB_TOKEN: "  " }]) {
      expect(() => dbTokenFromEnv(d, env)).toThrow("SWITCHBOARD_DB_TOKEN is missing or empty");
    }
    // The message never has the token.
    expect(() => dbTokenFromEnv(d, {})).not.toThrow("secret-token");
  });

  test("store.url is an HTTPS URL that names a database; a token in the profile is refused", () => {
    expect(parseStore({ url: "https://db.example.com/switchboard/" })).toBe("https://db.example.com/switchboard/");
    const refused: [unknown, string][] = [
      ["sqlite", "store must be an object"],
      [["https://db.example.com/switchboard/"], "store must be an object"],
      [{ url: "https://db.example.com/switchboard/", token: "x" }, "store.token is refused"],
      [{ url: "https://db.example.com/switchboard/", authToken: "x" }, "store.authToken is refused"],
      [{ url: "https://db.example.com/switchboard/", other: 1 }, 'unknown field "other"'],
      [{}, "store.url must be the HTTPS URL"],
      [{ url: 3 }, "store.url must be the HTTPS URL"],
      [{ url: "http://db.example.com/switchboard/" }, "HTTPS URL without credentials"],
      [{ url: "libsql://db.example.com/switchboard/" }, "HTTPS URL without credentials"],
      [{ url: "https://user:pass@db.example.com/switchboard/" }, "HTTPS URL without credentials"],
      [{ url: "https://db.example.com/switchboard/?x=1" }, "HTTPS URL without credentials"],
      [{ url: "https://db.example.com/switchboard/#x" }, "HTTPS URL without credentials"],
      [{ url: "https://db.example.com/" }, 'path that ends with "/"'],
      [{ url: "https://db.example.com/switchboard" }, 'path that ends with "/"'],
    ];
    for (const [value, message] of refused) expect(() => parseStore(value)).toThrow(message);
    // Through the profile, with the same messages.
    expect(() => parse({ ...baseline.minimal.profile, store: { url: "https://db.example.com/switchboard/", token: "x" } })).toThrow("store.token is refused");
  });

  test("the module: with storeUrl, the sqliteless variables and secret, and no file store, disk or storage account", () => {
    expect(bicep).toContain("param storeUrl string = ''");
    expect(bicep).toContain("var sqliteless = !empty(storeUrl)");
    expect(bicep).toContain(`var dbTokenSecret = '${DB_TOKEN_SECRET}'`);
    expect(bicep).toContain("keyVaultUrl: '${vaultUri}secrets/${dbTokenSecret}'");
    expect(bicep).toContain("{ name: 'SWITCHBOARD_DB_URL', value: storeUrl }");
    expect(bicep).toContain("{ name: 'SWITCHBOARD_DB_TOKEN', secretRef: dbTokenSecret }");
    expect(bicep).toContain("sqliteless ? [] : [{ name: 'SWITCHBOARD_DB', value: '${dataPath}/switchboard.db' }]");
    expect(bicep).toContain("volumeMounts: sqliteless ? [] : [{ volumeName: 'data', mountPath: dataPath }]");
    expect(bicep).toContain("volumes: sqliteless ? [] : [{ name: 'data', storageType: 'EmptyDir' }]");
    for (const resource of ["storage", "blobService", "replica", "replicaWrite"]) {
      expect(bicep).toMatch(new RegExp(`resource ${resource} '[^']+' = if \\(!sqliteless\\) \\{`));
    }
    // The replica variables only in the file store's branch: before the token, after the ternary's ":".
    const storeEnv = bicep.slice(bicep.indexOf("var storeEnv"), bicep.indexOf("]", bicep.indexOf("LITESTREAM_REPLICA_URL")));
    const fileBranch = storeEnv.slice(storeEnv.indexOf("] : ["));
    for (const name of ["SWITCHBOARD_REPLICA_ACCOUNT", "SWITCHBOARD_REPLICA_CONTAINER", "SWITCHBOARD_REPLICA_PATH", "SWITCHBOARD_REPLICA_SYNC_INTERVAL", "LITESTREAM_REPLICA_URL"]) {
      expect(fileBranch).toContain(name);
    }
    // The role on the storage account keeps its name (no second assignment for the file store).
    expect(bicep).toContain("guid(resourceId('Microsoft.Storage/storageAccounts', storageAccountName), identity.id, roleBlobDataContributor)");
  });
});
