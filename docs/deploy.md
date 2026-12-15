# Deploy switchboard

`scripts/deploy.ts` deploys switchboard to Azure Container Apps with the lowest cost: one container that sleeps
when there are no requests, an embedded SQLite file that Litestream keeps in Blob Storage, and switchboard's own Key
Vault for the secrets. No database server, nothing billed by the hour while it sleeps. Optionally (profile field
`store`, see "The store"), the database is a sqliteless database instead of the file.

Switchboard deploys alone (platform ADR 0008, "each product deploys alone"): everything it runs on is in one resource
group (`<resource-group>` below). That is the Container Apps environment, the managed
identities (`<prefix>-id`, and one for the Azure DevOps upstream, `<ado identity>` below), the vault, the storage and the
log workspace. The deploy refuses an `upstreamIdentities` entry in another resource group. Its deploy
app (`<deploy app>` below) has roles only in that group.

| Resource (in `<resource-group>`; defaults for the prefix `switchboard`) | Name |
| --- | --- |
| Container app | `switchboard` |
| Container Apps environment, Log Analytics | `switchboard-env`, `switchboard-logs` |
| Key Vault | `<vault>` (globally unique) |
| Storage account (SQLite replica, container `sqlite`) | `<storage account>` (globally unique) |
| Managed identities | `switchboard-id`, `<ado identity>` |
| Sandbox group of MCP hosts | `switchboard-hosts` |

## Before the first deploy

1. **The switchboard API app registration** (Entra). The script reuses it and never makes one. It needs:
   - the identifier URI `api://<client ID>`;
   - a delegated scope `Switchboard.Use` (people's harnesses and the explorer sign in with it);
   - an application role `Switchboard.Relay`, allowed member type Application (Sand's relay token has it);
   - optional: the access token claim `idtyp` (Token configuration > Add optional claim). Switchboard also
     accepts an app token without it (no `scp`, `oid` equal to `sub`), as Entra sends it by default;
   - the SPA redirect URI `https://<switchboard address>/app/` for the explorer (the deploy prints the command when it
     is missing; the address is known after the first deploy). Another app registration can be the explorer's
     instead: `webClientId`;
   - an application role `Switchboard.Admin`, allowed member type Users/Groups: the admin area and `/api/admin/*`;
   - for agent identities that call switchboard themselves (not through sand): an application role
     `Switchboard.Agent`, allowed member type Application, granted to each agent identity;
   - for `entra` upstreams (Azure DevOps): an API permission on the upstream's resource (for Azure DevOps, see
     [presets/azure-devops.md](presets/azure-devops.md)) with admin consent, and a client credential for on-behalf-of: a federated credential for
     switchboard's managed identity (issuer `https://login.microsoftonline.com/<tenant>/v2.0`, subject the identity's
     object ID, audience `api://AzureADTokenExchange`; the identity's IDs are deploy outputs). No secret is needed.
   Make this registration yourself, once. Sand does not make it: since Sand 0.19.0, Sand deploys no Switchboard and
   makes no Switchboard registration (see "After the deploy: Sand").
2. **GitHub Container Registry**: the images (`ghcr.io/nquandt/<image>`) are public packages, so nothing is needed in
   Azure for them. The release workflow builds and pushes them in GitHub Actions; a deploy with no CI builds them on
   your computer with `--build local` (see "Deploy"). A new package is private after its first push: make it public
   (`gh api -X PATCH user/packages/container/<name> -f visibility=public`), so that the app pulls with no credential.
3. **The seed configuration**: a JSON file like `switchboard.example.json` with the upstreams and rules. It is read
   on the first start only; later changes go through the admin area (`/app/#/admin`) and `/api/admin/*`, which keep
   each version with who changed it.
4. **A profile** outside the repository. It has identifiers and paths, never a secret:

```json
{
  "subscription": "<subscription ID>",
  "resourceGroup": "<resource-group>",
  "location": "eastus2",
  "entraApiClientId": "<switchboard API app client ID>",
  "sandAppId": "<client ID of Sand's managed identity>",
  "seedConfig": "switchboard-seed.json",
  "staticSecrets": ["DOCS_MCP_TOKEN"]
}
```

`seedConfig` and `identities` are relative to the folder of the profile. Other paths are relative to the working
folder. `staticSecrets` lists the environment variables of `static` credentials and
of OAuth client secrets (`clientSecretEnv`). Each one is a secret in switchboard's vault (see "The Key Vault").
`clientSecretName` and `secretName` name an admin secret instead; those do not go in `staticSecrets`.

Other fields: `prefix` (default `switchboard`), `appName`, `vaultName` (default: a name made from the prefix and a
hash of the subscription and the resource group), `storageName` (see below), `minReplicas` (0 or 1), `syncInterval` (default `1s`), `auditDays`
(default 90), `imageTag`, `webClientId`, `publicUrl`, `store` (see "The store").

`publicUrl` (flag `--public-url`): the public address of switchboard, an https origin such as a custom domain
(`https://switchboard.example.com`). Default: the app's own address, `https://<appName>.<default domain of the
environment>`. The module sets it as `SWITCHBOARD_PUBLIC_URL`, which the service needs to start: it is the base of the
OAuth redirect URI `<address>/connect/callback` and of the sign-in metadata. Set it when people reach switchboard at
a custom domain, and give the upstreams' OAuth apps that redirect URI.

`storageName` (flag `--storage-name`): the storage account of the SQLite replica, 3 to 24 lower-case letters or
digits. Default: the module makes a name from the prefix and a hash of the resource group. The hash changes with the
resource group, so a deploy into a new resource group makes a new, empty storage account. To keep the data after an
Azure resource move, set `storageName` (and `vaultName`) to the names of
the moved account and vault. The account must be in the resource group and in the region of the profile.

### The store

The default store is the SQLite file on the container's disk, kept in Blob Storage by Litestream. The optional profile
field `store` runs switchboard on a sqliteless database (Hrana, platform ADR 0017) instead:

```json
"store": { "url": "https://<host>/switchboard/" }
```

`store.url` must be an HTTPS URL with no credentials, query or fragment, and a path that names the database and ends
with `/`. The store has no flag. The token is never in the profile (a `token` field is refused): the deploy reads it
from the environment variable `SWITCHBOARD_DB_TOKEN` and stops with exit code 2, before any Azure call, when it is
missing or empty. The deploy writes it to switchboard's vault as `db-token` (through a temporary file) on each deploy,
and the app reads it as a Key Vault secret. The app then gets `SWITCHBOARD_DB_URL` and `SWITCHBOARD_DB_TOKEN` and no
part of the file store: no `SWITCHBOARD_DB`, no replica or Litestream variables, no disk. The module makes no storage
account, container or role on one; an existing storage account (of the file store) is not changed and not deleted, so
a rollback to the file store uses it again. A profile without `store` deploys as before.

The URL can also come from the environment variable `SWITCHBOARD_STORE_URL` when the profile has no `store` (the
profile field wins; the same checks apply, and the token is required as above). The release workflow passes the
environment secret `SWITCHBOARD_STORE_URL` to the Deploy step only, so that the profile and the log do not name the
host of the database; the deploy does not print a URL that came from it. Empty or not set, and no `store`: the file
store.

To move a deployment from the file to sqliteless, and back, see the upgrade note in CHANGELOG.md (the release after
0.15.0): stop switchboard, `litestream restore` the current database, `warden import` it into sqliteless, set
`SWITCHBOARD_DB_TOKEN` and `store`, then deploy.

An existing vault is used as it is: the deploy reads it (`az keyvault show`) and gives the module `createVault=false`,
so the module only sets the roles. It stops when the vault is in another region or does not use Azure RBAC, and warns
when it has no purge protection.

`identities` is a file (relative to the profile) in the format of Sand's `SAND_IDENTITIES`: the agent identities
switchboard knows (their name and client ID).

`upstreamIdentities` (flag `--upstream-identities`): the resource IDs of user-assigned managed identities that the
container app also gets, for `managed-identity` credentials (for example the Azure DevOps identity of agent
identities, see [presets/azure-devops.md](presets/azure-devops.md)). Make the identity first
(`az identity create`), in the resource group of the profile: the deploy refuses an identity in another resource
group. In the examples here it is `<ado identity>`.

`azureDevOpsSidecar` (flag `--azure-devops-sidecar`, default false): the Azure DevOps MCP sidecar for the preset
`azure-devops-local` ([presets/azure-devops-local.md](presets/azure-devops-local.md)). The container app gets a second
container, `azure-devops-mcp`, that listens on 127.0.0.1:8090 only. Its image is `ghcr.io/nquandt/azure-devops-mcp:<tag>`: a release publishes it; for another tag, `--build local` builds it from `images/azure-devops-mcp/Dockerfile`
(the original `@azure-devops/mcp` behind the [MCP adapter](adapter.md)). The sidecar has no organization: the upstream (in the admin area) names it in
its URL, `http://127.0.0.1:8090/mcp/<organization>`.

`mcpHosts` (flag `--mcp-hosts`, JSON, default off): MCP hosts in Azure Container Apps sandboxes
([mcp-hosts.md](mcp-hosts.md)). The value is one of:

- `true`: the sandbox group `<prefix>-hosts` (for example `switchboard-hosts`);
- `{ "group": "<sandbox group name>" }`: a sandbox group with this name (3 to 32 lower-case letters, digits or `-`);
- `false`, or no field: off. The deploy is then the same as without the field.

The sandbox group is in the resource group and the region of the profile. With `mcpHosts`, the deploy:

1. makes the sandbox group, with no managed identity (the module), and gives switchboard's identity the role
   "Container Apps SandboxGroup Data Owner" on it;
2. makes two secrets in switchboard's vault, once: `mcp-tunnel-key` (the iroh key of the tunnel gateway) and
   `mcp-control-token` (the token of the hello check);
3. uses the image `mcp-tunnel:<tag>` (a release publishes it; for another tag, `--build local` builds it from
   `images/mcp-tunnel/Dockerfile`);
4. adds the container `mcp-tunnel` (`mcp-tunnel gateway`, HTTP on 127.0.0.1:8092 only) to the container app, and
   sets `SWITCHBOARD_MCP_GATEWAY`, `SWITCHBOARD_CONTROL_PORT` (8093) and `SWITCHBOARD_CONTROL_TOKEN` on switchboard;
5. after the check, gives you "Container Apps SandboxGroup Data Owner" on the group and makes the disk image of the
   hosts when the group does not have it (see below);
6. prints the `host` object for the upstream configuration.

Switchboard reads the gateway's iroh endpoint ID from the gateway (`GET /info`) and gives it to each new sandbox as
`GATEWAY_ID`. The key is in the vault, so the endpoint ID stays the same after a deploy. Do not delete
`mcp-tunnel-key`: a new key cuts off every sandbox that exists.

The disk image: its name is `mcp-host-` and 12 characters of a hash of its files (`DISK_SOURCES` in
`scripts/deploy.ts`: the tunnel, the adapter and the two image folders). A deploy makes it only when the group has no
disk image with this name, so a deploy with the same files is fast. It needs the program `aca` (about 8 minutes).
`mise.toml` pins `aca` (the GitHub release of microsoft/azure-container-apps), so `mise install` and the workflow
`release.yml` (jdx/mise-action) have it. Without `aca`, the deploy gives a warning and the command to run
(`scripts/sandbox-disk.sh`). The person who runs the script needs the role "Container Apps SandboxGroup Data Owner" on
the group (the deploy gives it only to switchboard's identity and to the deploy identity); without it, the upload gives
HTTP 403. A new disk image has a new ID: change `diskImage` in the `host` of each upstream. Sandboxes that exist keep
their disk.

The sandbox group settings are not variables of the container: each upstream names its sandbox group in its `host`
object (in the admin area, or in the seed):

```json
{
  "name": "ado",
  "url": "http://mcp-host/mcp/<organization>",
  "credential": { "kind": "per-user" },
  "host": {
    "kind": "sandbox",
    "subscriptionId": "<subscription ID>",
    "resourceGroup": "<resource group>",
    "group": "<sandbox group>",
    "region": "<region, for example centralus>",
    "diskImage": "<disk image ID>"
  }
}
```

`cpu` (default `250m`), `memory` (`512Mi`), `idleSeconds` (300) and `deleteAfterDays` (14) are optional.

GitHub App keys (credential kind `github-app`): upload the app's private key (.pem) in the admin area, or import it
yourself into switchboard's vault (`az keyvault key import --pem-file`). The key never leaves the vault. A `keyUrl` in
the seed must be a key of switchboard's vault; the deploy checks this.

## The Key Vault

Switchboard always has its own Key Vault. No other service shares it. The module `infra/switchboard.bicep` creates it with Azure RBAC, soft delete and purge protection. The
identity of switchboard gets two roles on the vault: "Key Vault Secrets Officer" and "Key Vault Crypto Officer".

The names in the vault:

| Name | What | Who writes it |
| --- | --- | --- |
| `seal-key` | The seal key of stored credentials (base64 of 32 bytes) | The deploy, once. Never again. |
| `static-<env>` | A static secret. `<env>` is the variable name in lower case, `_` as `-`: `DOCS_MCP_TOKEN` is `static-docs-mcp-token` | The operator, before the deploy |
| `mcp-tunnel-key` | The iroh secret key of the tunnel gateway (hex of 32 bytes), with `mcpHosts` | The deploy, once. Never again. |
| `mcp-control-token` | The token of the hello check between the gateway and switchboard, with `mcpHosts` | The deploy, once |
| `db-token` | The bearer token of the sqliteless database, with `store` (`SWITCHBOARD_DB_TOKEN`) | The deploy, on each deploy |
| `managed-<name>` (secret) | A secret that an admin put in the admin area | Switchboard |
| `managed-<name>` (key) | A private key (.pem) that an admin uploaded in the admin area | Switchboard |
| Other keys | A GitHub App key that an operator imported with `az` | The operator |

The admin area never shows a secret value or key material. A deleted name stays in the vault for 90 days (soft
delete). Switchboard recovers it when an admin uses the name again.

## Deploy

```sh
bun scripts/deploy.ts --config <profile> --dry-run                   # the plan, no Azure call
bun scripts/deploy.ts --config <profile> --image-tag v0.13.0         # a release: its images are in GHCR
bun scripts/deploy.ts --config <profile> --build local               # no CI: build the missing images here
```

The steps, each safe to run again:

1. The Entra checks.
2. The images, before the first change in Azure. The deploy builds nothing in Azure. The tag is `imageTag`
   (`--image-tag`, a release such as `v0.13.0`), else the short commit of this checkout. The images are
   `switchboard:<tag>`, and `azure-devops-mcp:<tag>` with `azureDevOpsSidecar`, and `mcp-tunnel:<tag>` with
   `mcpHosts`. An image that is in GHCR is used as it is. A missing image stops the deploy with the two ways
   to get it: the release workflow (a tag `v<version>`; its job `image` builds and pushes), or `--build local`.
3. The resource group, the Log Analytics workspace and the Container Apps environment.
4. The module `infra/switchboard.bicep`, first step: the identity, the storage account (no
   shared keys, no public blobs), switchboard's Key Vault and the roles of the identity ("Storage Blob Data
   Contributor" on the store, the two officer roles on the vault).
5. The secrets. You get "Key Vault Secrets Officer" on the vault. The seal key is made once (32 random bytes, through
   a temporary file). The deploy makes it only when the vault says there is no `seal-key`. It never replaces one.
   A static secret that is not in the vault stops the deploy with the `az keyvault secret set` command to run.
6. The module, second step: the container app.
7. A check of `/healthz` with the new image tag.
8. With `mcpHosts`: the disk image of the hosts, when it is missing.

### Deploy without CI: `--build local`

A tenant with no GitHub Actions (or a deploy from a computer) builds the images on the computer:
`--build local` (a flag, not a profile field). For each missing image, the deploy runs the local Docker (sign in first with `docker login ghcr.io`):

```sh
docker buildx build --platform linux/amd64 --provenance=false --sbom=false --file <Dockerfile> \
  [--build-arg IMAGE_TAG=<tag>] --tag ghcr.io/nquandt/<image>:<tag> --push .
```

You need Docker with buildx (Docker Desktop has it; on an ARM computer buildx emulates linux/amd64, which is slow for
the Rust build of `mcp-tunnel`), and a token that can push to GHCR (`docker login ghcr.io`, with `write:packages`).
An image whose tag is already in GHCR is not built again. Without `--image-tag`, the tag is the short commit:
commit first, because the build takes the files of the folder, also changes that are not committed. To deploy a
release by hand, check out its tag and give the same tag:

```sh
git checkout v0.13.0
bun scripts/deploy.ts --config <profile> --image-tag v0.13.0 --build local
```

A new role can take some minutes before it works.

The deployer can be a person (`az login`) or a service principal (`azure/login`). A service principal finds its own
object ID with `az ad sp show`, and the Entra check reads the API app registration (`az ad app show`). Both are
Microsoft Graph reads: the service principal needs the Graph application permission `Application.Read.All`.

## The release workflow

`.github/workflows/release.yml` releases and deploys switchboard, in the GitHub environment `poc`. It has two jobs;
both run on GitHub-hosted runners (`ubuntu-24.04`):

- **`image`**: on a tag only. It builds the images with Docker buildx (linux/amd64, layers in the GitHub Actions
  cache) and pushes them to GHCR (`ghcr.io/nquandt/<image>`) with the workflow's token (`packages: write`). It does not sign in to Azure. An image whose tag
  is in GHCR is not built again.
- **`release`**, after `image`: it signs in to Azure with OIDC (`azure/login`), then the type check and the tests, the
  module build, the deploy of that tag, and the platform dashboard. The Azure CLI is on the runner; `az bicep` uses a Bicep binary that the workflow
  checks against its SHA-256.

- **A tag `v<version>`** (the version in `package.json` and the CHANGELOG): both jobs (see "Releases").
- **A manual run** deploys a release that exists again. The job `image` does not run; the deploy stops when the
  image is not in GHCR. The environment `poc` accepts only tag refs, so run the workflow on the tag
  (`--ref`); a run on `main` is refused by the environment:

```sh
gh workflow run release.yml --ref v0.13.0 -f tag=v0.13.0
```

The environment `poc` needs these secrets. Every setting is a secret, so that the logs show no Azure ID, resource name
or host name (GitHub masks secrets in the logs, not variables). A secret goes only to the steps that need it.

| Name | Secret | What |
| --- | --- | --- |
| `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID` | yes | The deploy app `<deploy app>` (OIDC; these are IDs, not credentials). The job `release` signs in with it (federated credential of the environment `poc`) |
| `SWITCHBOARD_DEPLOY_PROFILE` | yes | The profile, JSON text |
| `SWITCHBOARD_SEED_CONFIG` | yes | The seed configuration, JSON text |
| `SWITCHBOARD_IDENTITIES` | yes, optional | The agent identities, in the format of Sand's `SAND_IDENTITIES` |
| `SWITCHBOARD_APP_URL` | yes, optional | The app's address (`https://<host>`), for the dashboard registration when the deploy step gives none |
| `SWITCHBOARD_DB_TOKEN` | yes, optional | The bearer token of the sqliteless database; required when the profile has `store` (see "The store"). Only the Deploy step gets it |
| `SWITCHBOARD_STORE_URL` | yes, optional | The URL of the sqliteless database (`store.url`) when the profile has no `store`; the profile field wins (see "The store"). Only the Deploy step gets it |
| `PLATFORM_STATUS_KEY` | yes, optional | The platform dashboard: the key of switchboard's status endpoint (64 hexadecimal characters; keep it, so the endpoint ID does not change) |
| `PLATFORM_DASHBOARD_IDS` | yes, optional | The platform dashboard: its endpoint ID (`endpointId` of its `GET /v1/version`) |
| `PLATFORM_DASHBOARD_URL`, `PLATFORM_DASHBOARD_AUDIENCE` | yes, optional | The platform dashboard and its app ID URI: the release registers each deploy there |

Before it uses the files, the workflow masks the Azure IDs and names in them for the rest of the job: every GUID, every
resource ID, and the profile's `subscription`, `registry`, `vaultName`, `storageName`, `entraApiClientId`, `sandAppId`,
`webClientId` and `publicUrl`. The deploy masks the app's address before it prints it.

The workflow writes the three files into one folder, `$RUNNER_TEMP/deploy`: `profile.json`, the seed with the name in
the profile's `seedConfig`, and the identities with the name in the profile's `identities`. So `seedConfig` and
`identities` must be plain file names (`switchboard-seed.json`, `identities.json`). The workflow stops with an error
when a secret is missing, when the profile names `identities` without the secret, or when the secret is set and the
profile has no `identities`. It removes the folder at the end. Then the workflow runs:

```sh
bun scripts/deploy.ts --config "$RUNNER_TEMP/deploy/profile.json" --image-tag <tag>
```

A profile (the POC has this form):

```json
{
  "subscription": "<subscription ID>",
  "resourceGroup": "<resource-group>",
  "location": "<region>",
  "prefix": "switchboard",
  "entraApiClientId": "<client ID of the switchboard API app>",
  "sandAppId": "<client ID of Sand's managed identity>",
  "vaultName": "<vault>",
  "storageName": "<storage account>",
  "azureDevOpsSidecar": true,
  "upstreamIdentities": [
    "/subscriptions/<subscription ID>/resourceGroups/<resource-group>/providers/Microsoft.ManagedIdentity/userAssignedIdentities/<ado identity>"
  ],
  "seedConfig": "switchboard-seed.json",
  "identities": "identities.json",
  "mcpHosts": true
}
```

### The platform dashboard (optional)

The platform dashboard (platform ADR 0009, `nquandt/platform` `dashboard/`) shows the deploys, the versions and the
live status of the products. All its settings are optional; without them the release and the service are as before.

- **Status endpoint.** With the secrets `PLATFORM_STATUS_KEY` and `PLATFORM_DASHBOARD_IDS`, the deploy
  writes the key to switchboard's vault as `platform-status-key`, and the module gives the app `PLATFORM_STATUS_KEY`
  (a Key Vault reference) and `PLATFORM_DASHBOARD_IDS`. Switchboard then answers the dashboard over iroh (ALPN
  `platform/status/1`, `src/platform.ts`), with its version, `requires` and two checks (the database, the number of
  upstreams). The checks call no upstream. It is a separate endpoint and key from the MCP host tunnel. It is off,
  with one log line, when a setting is missing or `@number0/iroh` (an optional dependency) cannot load.
- **Registration.** With the secret `PLATFORM_DASHBOARD_URL`, the release sends the deploy to the dashboard after
  the deploy (`bun src/vendor/platform-status.ts register`). The deploy app needs the app role `Platform.Register` on
  the dashboard's app (`PLATFORM_DASHBOARD_AUDIENCE`). A failure there is a warning; the release does not fail.

`src/vendor/platform-status.ts` is a copy of the platform's file; do not change it here.

The deploy app `<deploy app>` has roles only in `<resource-group>`:

- "Owner" on the resource group (it makes resources and role assignments, and assigns `<ado identity>` to the
  container app);
- the Graph application permission `Application.Read.All` (see above).

Its federated credential trusts only this repository's environment `poc`. GitHub sends the ID-based subject
`repo:<owner>@<owner ID>/switchboard@<repository ID>:environment:poc` when the repository uses the immutable subject
prefix (owner and repository IDs), else `repo:<owner>/switchboard:environment:poc`.

With `mcpHosts`, "Owner" on the resource group also covers the sandbox group and the two role assignments on it. The
deploy identity gives itself "Container Apps SandboxGroup Data Owner" on the group to read the disk images.

## After the deploy: Sand

The script prints these steps; it does not run them.

Switchboard is a gateway of Sand (Sand 0.19.0 and later; Sand's `docs/mcp.md`, "Switchboard as the gateway"). Sand
deploys no Switchboard: you deploy it here, then give Sand its address.

1. Put the `gateway` object in Sand's deploy profile, then deploy Sand (`scripts/deploy-control.ts`). Sand writes it to
   `SAND_GATEWAYS` as the gateway `default`, with `default: true`:

   ```json
   {
     "gateway": {
       "url": "https://<switchboard host>",
       "auth": { "kind": "entra", "audience": "api://<switchboard API client ID>" },
       "tokenResources": ["499b84ac-1321-427f-aa17-267ca6975798"]
     }
   }
   ```

   `tokenResources` lists the Entra resources of the `entra` upstreams (at most 4; Azure DevOps is
   `499b84ac-1321-427f-aa17-267ca6975798`): a sandbox with an agent identity sends its own token for each one
   (`x-switchboard-upstream-token`). Leave it out when there is no such upstream. The deploy prints this object with
   the address and the resources of the seed's `entra` upstreams. Do not add Switchboard to `SAND_SERVICES` as a
   platform relay: that was the way before Sand 0.19.0.
2. Give Sand's managed identity the app role `Switchboard.Relay` on the switchboard API app (the printed
   `az ad app role assignment create` command). Sand's deploy does not give it.
3. The agent identities that Sand uses must also be in Switchboard's list (`identities` of the profile, in the format
   of Sand's `SAND_IDENTITIES`): Switchboard checks that an agent token belongs to the owner's identity.

Every sandbox with the credentials outside then has the gateway as an MCP server at its next start. README
"Compatibility" in Sand gives the Switchboard version that Sand needs.

## The module

`infra/switchboard.bicep` is the one description of a switchboard service; `scripts/deploy.ts` deploys it. It goes into
an existing Container Apps environment and makes switchboard's own Key Vault:

| Parameter | |
| --- | --- |
| `environmentId` | where it runs |
| `prefix`, `appName` | the names (default `switchboard`) |
| `entraApiClientId`, `tenantId`, `sandAppId`, `webClientId` | the API app, the tenant (default: the tenant of the deploy), Sand's managed identity and the explorer's app registration |
| `identities`, `upstreamIdentityIds` | the agent identities (JSON text) and the user-assigned managed identities of `managed-identity` credentials |
| `image`, `imageTag` | the image, such as `ghcr.io/nquandt/switchboard:v0.1.0` |
| `vaultName` | switchboard's Key Vault, in this resource group. Empty: a generated name |
| `storageName` | the storage account of the SQLite replica, in this resource group. Empty: a generated name |
| `storeUrl` | the sqliteless database (profile `store.url`). Set: `SWITCHBOARD_DB_URL` and the vault secret `db-token` as `SWITCHBOARD_DB_TOKEN`; no storage account, file store variables or disk. Empty (default): the file store |
| `createVault` | `true` (default): create the vault, or update it to the module's settings. `false`: the vault exists; only set the roles |
| `seedConfig`, `staticSecrets` | the configuration seed (JSON text) and the variables of static credentials |
| `publicUrl` | `SWITCHBOARD_PUBLIC_URL`. Empty: `https://<appName>.<default domain of the environment>` (read from `environmentId`) |
| `deployApp` | `false`: the identity, the store, the vault and the roles only; `true`: also the container app |
| `minReplicas`, `syncInterval`, `auditDays` | as the profile |
| `cpu`, `memory` | the size of the switchboard container (default `0.25`, `0.5Gi`). Not a profile field |
| `azureDevOpsSidecar`, `azureDevOpsMcpImage`, `azureDevOpsMcpPort` | the Azure DevOps MCP sidecar (port 8090) |
| `mcpHostsGroup`, `mcpTunnelImage` | MCP hosts: the sandbox group (empty: off) and the image of the tunnel gateway (empty: `mcp-tunnel` of the release) |
| `platformDashboardIds` | the platform dashboard's endpoint IDs (`PLATFORM_DASHBOARD_IDS`) |

Outputs: `url`, `mcpUrl`, `fqdn`, `publicUrl`, `identityId`, `identityPrincipalId`, `identityClientId`, `storageName`
(empty with `storeUrl`), `vaultName`, `vaultUri`, `sandboxGroupName`.
No parameter is a secret. The container app always gets `SWITCHBOARD_SECRETS_VAULT`. The seal key and each static
secret must be in the vault before the second step. Deploy it twice (`deployApp` false, then true): a new role takes
time before the container app can use it.

## Releases

The images are public packages in GitHub Container Registry (`ghcr.io/nquandt`), not in Azure. The module is not published. A tag `v<version>` (the version
in `package.json`) runs `.github/workflows/release.yml`. It writes these with the same tag, never writes a tag twice
(a tag that is in GHCR is not built or published again), and then deploys the tag (see "The release
workflow"):

- the image `ghcr.io/nquandt/switchboard:v<version>` (job `image`, GitHub Actions);
- the sidecar images `azure-devops-mcp:v<version>` and `mcp-tunnel:v<version>` (the tunnel gateway, a Rust build;
  job `image`);
- the module is not published: the job `release` compiles `infra/switchboard.bicep` (`az bicep build`) and the deploy reads
  it from the tag. Bicep's `az bicep publish` to `ghcr.io` answers `405 Method Not Allowed` (release 0.14.0).

The Rust build of `mcp-tunnel` is slow, so the release also tags that image `mcp-tunnel:src-<hash>`. The hash comes
from the files `tunnel/Cargo.toml`, `tunnel/Cargo.lock`, `tunnel/src` and `images/mcp-tunnel/Dockerfile` in the Git
index. When that tag is already in GHCR, the release copies its manifest to `mcp-tunnel:v<version>` with
`docker buildx imagetools create` (a copy, not a build) and does not build. The other layers come from the GitHub
Actions cache (`type=gha`, one scope per image) when they did not change.

The images are built in GitHub Actions and pushed to GHCR. Each image is one manifest for linux/amd64, with no provenance or SBOM attestation.

```sh
# Release: set the version in package.json and the CHANGELOG, merge, then
git tag v0.13.0 && git push origin v0.13.0
```

The setup is in "The release workflow": the environment `poc`, its secrets and the deploy app.

## Before Sand 0.19.0: bundled with Sand

Up to Sand 0.18.x, Sand's deploy could make switchboard with the published module (`gateway: "bundled"`, the profile
field `switchboard`). Sand 0.19.0 removed that mode (platform ADR 0008): Sand deploys no Switchboard, and a Sand
profile with `"bundled"` or `switchboard` stops Sand's deploy. Deploy switchboard with this script, then give Sand
the `gateway` object (see "After the deploy: Sand"). Nothing deploys a published module: the deploy reads
`infra/switchboard.bicep` from the tag.

## Upgrade: the public address and the connect cookie (after 0.12.0)

- `SWITCHBOARD_PUBLIC_URL` is required unless `SWITCHBOARD_DEV_AUTH=1`; without it the service exits at the start
  with "set SWITCHBOARD_PUBLIC_URL". A deploy with `scripts/deploy.ts` and this release's module sets it to the app's
  own address, or to the profile's `publicUrl`: nothing to do for the default address. A service run in another way
  (another template, `docker run`) must set it to the address that people and the upstreams' OAuth apps use.
- The OAuth redirect URI is `<SWITCHBOARD_PUBLIC_URL>/connect/callback`. If it differs from the address that the
  upstreams' OAuth apps allow (for example a custom domain), set `publicUrl` or update the apps. A discovered client
  (`discover: true`) with a stored registration for another redirect URI registers again once.
- An OAuth connect must finish in the browser that started it (a cookie of the start answer). Connects in progress
  during the upgrade are dropped (the database migration 7); start them again. A script that asks for the URL and
  opens it in another browser no longer works.

## Migrate from 0.2.x

Release 0.2.x kept the secrets in another layout. Standalone, the vault of `scripts/deploy.ts` was already
switchboard's, but static secrets had no `static-` prefix. Bundled with Sand, the secrets were in Sand's vault with the
prefix `switchboard-`. Do these steps before the first deploy of the new version. You need "Key Vault Secrets Officer"
on both vaults.

```sh
OLD=<old vault>        # standalone: the same vault; with Sand: Sand's vault
NEW=<switchboard's vault>
P=                     # the old name prefix: empty standalone, "switchboard-" with Sand
```

**1. The seal key.** Copy it EXACTLY. A new seal key makes every stored credential unreadable: every person must
connect again. Standalone, the name does not change; skip this step. With Sand, make the new vault first (the first
step of the module, `deployApp=false`), then copy:

```sh
umask 077
az keyvault secret download --vault-name "$OLD" --name "${P}seal-key" --file seal.txt
az keyvault secret set --vault-name "$NEW" --name seal-key --file seal.txt -o none
az keyvault secret download --vault-name "$NEW" --name seal-key --file seal-check.txt
cmp seal.txt seal-check.txt && echo "same seal key"
rm -f seal.txt seal-check.txt
```

Do this before the deploy writes a seal key into the new vault. The deploy makes a new one only when there is none.

**2. Each static secret.** For each name in `staticSecrets`, for example `DOCS_MCP_TOKEN`:

```sh
umask 077
az keyvault secret download --vault-name "$OLD" --name "${P}docs-mcp-token" --file secret.txt
az keyvault secret set --vault-name "$NEW" --name static-docs-mcp-token --file secret.txt -o none
rm -f secret.txt
```

**3. Each GitHub App key.** Key Vault does not export a private key, so a key cannot be copied. Import it again from
its .pem file, in the admin area (a `key` field of the upstream), or with:

```sh
az keyvault key import --vault-name "$NEW" --name github-app-key --pem-file app.pem --ops sign -o none
```

Then set the upstream's `keyUrl` to `https://<NEW>.vault.azure.net/keys/github-app-key` (the admin area does this
for an upload). If you lost the .pem, make a new private key in the GitHub App settings. Standalone, the keys are
already in switchboard's vault; they keep working, because the identity has "Key Vault Crypto Officer" on the vault.

**4. Remove the old names** after the new version works. Standalone, delete the static secrets without the
`static-` prefix. With Sand, delete the `switchboard-` secrets and keys in Sand's vault.

Settings that are gone: the profile field `signingKeys` and the module parameters `secretPrefix` and `signingKeys`.
A profile with `signingKeys` is refused. Standalone, the deploy uses an existing vault as it is (`createVault=false`)
and warns when it has no purge protection.

## Cost and limits

- At rest: the storage account and the Key Vault operations. Container Apps consumption bills only while it runs.
- The first call after a sleep waits for the container and the restore of the SQLite file (seconds). `minReplicas: 1`
  removes this for a cost by the hour.
- One replica at most. During a deploy the old and the new revision run together; a blob lease selects the writer,
  and a write on the new revision waits for the handoff.
- A crash of the writer loses the writes after the last sync (`syncInterval`).
- The seal key must stay the same: a new key makes the stored credentials unreadable. Do not delete `seal-key`.
