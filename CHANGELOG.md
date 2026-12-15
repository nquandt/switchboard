# Changelog

## 0.17.0

Read [docs/upgrades/0.17.0.md](docs/upgrades/0.17.0.md) before the deploy.

- The sand adapter reads `x-sand-profile`, the profile that Sand fixed for the session. With no profile in the path it
  is the caller's profile; the same profile in `/mcp/<profile>` changes nothing; another profile in the path is refused
  with 403 and `reason: "profile_mismatch"`, and an audit record `request.denied`. A value that is not a profile name
  is 401. A person's, an agent identity's and a dev direct caller's `x-sand-profile` is ignored.

## 0.16.2

Read [docs/upgrades/0.16.2.md](docs/upgrades/0.16.2.md) before the deploy.

- Platform status: the database check says "sqliteless" when `SWITCHBOARD_DB_URL` selects sqliteless. Before, it said
  "local file" for every store without a blob handoff.

## 0.16.1

Read [docs/upgrades/0.16.1.md](docs/upgrades/0.16.1.md) before the deploy.

- The deploy takes `store.url` also from the environment variable `SWITCHBOARD_STORE_URL` when the profile has no
  `store` (the profile field wins, the same checks apply, and a URL from it is not printed); the release workflow
  passes the secret `SWITCHBOARD_STORE_URL` to the Deploy step (docs/deploy.md, "The store").

## 0.16.0

Read [docs/upgrades/0.16.0.md](docs/upgrades/0.16.0.md) before the deploy.

- A second store: sqliteless over Hrana (platform ADR 0017), selected by `SWITCHBOARD_DB_URL` and
  `SWITCHBOARD_DB_TOKEN` (README, "Configuration"; docs/design.md, "Stack"). The SQLite file with Litestream stays the
  default and does not change. With the URL, switchboard opens no file and starts no Litestream and no writer
  handoff; it refuses to start when `SWITCHBOARD_DB` or `SWITCHBOARD_REPLICA_ACCOUNT` is also set. Every database call
  is async now; a change is one statement or one batch (one round trip), never an interactive transaction.
- A database that is not there for a moment (sqliteless restarts, a reset or refused connection, a 502/503/504 of its
  gateway, and the handoff's `UnavailableError`) answers 503 with `Retry-After`. Before, the handoff's error was a 500.
- The deploy can run switchboard on sqliteless: the optional profile field `store: { "url": "https://<host>/<db>/" }`
  (HTTPS, no credentials, query or fragment, a path that ends with `/`). The token is never in the profile (a `token`
  field is refused): the deploy reads it from the environment variable `SWITCHBOARD_DB_TOKEN` (the release workflow:
  the secret `SWITCHBOARD_DB_TOKEN` of the environment, for the Deploy step only), stops with exit code 2 when it is
  missing, and writes it to switchboard's vault as `db-token`. The app then gets `SWITCHBOARD_DB_URL` and the token as
  a Key Vault secret, and no part of the file store (no `SWITCHBOARD_DB`, no Litestream or replica variables, no
  disk); the module makes no storage account and no role on one. An existing storage account stays, not used, for a
  rollback. A profile without `store` deploys as before: a test compares the deploy's output with a baseline written
  by the previous deploy (`test/fixtures/deploy-file-store.json`).

  Upgrade note, to move a deployment from the file to sqliteless:

  1. Stop switchboard, so that nothing writes (for example, deactivate its active revision). The writer does its last
     sync to Blob Storage at the stop.
  2. Get the current database: `litestream restore -o switchboard.db abs://<storage account>@sqlite/switchboard` (a
     sign-in with read access to the storage account).
  3. Import it into the switchboard database of sqliteless with `warden import` (the sqliteless README has the
     arguments).
  4. Set the secret `SWITCHBOARD_DB_TOKEN` (the bearer token of that database) in the environment of the deploy, and
     add `"store": { "url": "https://<host>/switchboard/" }` to the profile (`SWITCHBOARD_DEPLOY_PROFILE`).
  5. Deploy (the release workflow, or `SWITCHBOARD_DB_TOKEN=... bun scripts/deploy.ts --config <profile.json>
     --image-tag v<version>`). The new revision has no disk and no Litestream; check `GET /healthz`.

  To go back: remove `store` from the profile and deploy. The file store then restores its last copy from Blob
  Storage: the writes made on sqliteless are not in it.
- CI: a job `test-sqliteless` runs the tests against a real sqliteless (`ghcr.io/nquandt/sqliteless:sha-f455684`)
  with Azurite, as Orchestra's job. `SWITCHBOARD_TEST_SQLITELESS_URL` selects it for a local run (test/test-db.ts).
- `@libsql/client` 0.18.0 (the Hrana client, `@libsql/client/web`).

## 0.15.0

Grants with an expiry, caller facts to upstreams, the kill switch of an upstream, a connect link in
`credential_missing`, and upgrade notes. Read [docs/upgrades/0.15.0.md](docs/upgrades/0.15.0.md) before the deploy.

- Grants with an expiry: a rule takes an optional `expires` (an ISO 8601 date and time with a time zone). From that
  time the rule grants nothing; the other rules still apply. A call that only that rule opened is denied with the
  reason `grant_expired`. The checks warn about an ended rule (`rule_expired`), and a rule that ends first does not
  cover another rule (`rule_adds_nothing`, `rule_covered`).
- Audit: an admin's start of a sign-in (OAuth connect) for an agent or service owner is a record
  `admin.credential.connect` (the admin, the target owner and the upstream). Before, only the log had it; the put and
  delete of a secret were already audited.
- CI: a job `tunnel` runs `cargo test --locked` for mcp-tunnel on every pull request (before, only a release built
  it). Dependabot also watches the sidecar's `@azure-devops/mcp`, the tunnel crates and the Docker base images.
- Release workflow: the job `release` has `packages: read` (it only checks that the image is in GHCR), not `write`.
  Comments and mcp-hosts.md no longer name the module publish (removed in 0.14.1).
- Bun 1.4.5 (`mise.toml` and the image `oven/bun:1.4.5-slim`).
- Updates: jose 6.3.1, vite 8.4.2, @vitejs/plugin-react 6.3.1, the tunnel crates (`cargo update`, semver-compatible),
  jdx/mise-action v5.6.1.
- OAuth connections: two calls that use an access token near its end send one refresh, also when the second call
  read the old tokens while the first refresh ran. Before, the second call could refresh again with the old refresh
  token; an upstream that rotates refresh tokens then refused it, and the connection was removed.
- Docs checked against the code: the module is not published (README, deploy.md, the `azure-devops-local` preset); the
  job `image` of the release does not sign in to Azure; deploy.md lists every module parameter and output, and `cpu`
  and `memory` are not profile fields; README lists the MCP host variables, `SWITCHBOARD_IMAGE_TAG` and the missing
  source files; mcp-credentials.md: no read-only header in the GitHub preset, stdio servers behind the MCP adapter,
  only an admin sets an agent identity's credential; design.md: the database has no receipts. The CHANGELOG lists
  0.14.1 above 0.14.0.
- Caller facts to upstreams (opt-in): an upstream with `callerHeaders` (`true`, or a list of `owner`, `user`,
  `interface`, `profile`) gets `x-switchboard-owner`, `x-switchboard-user`, `x-switchboard-interface` and
  `x-switchboard-profile` on each request. Off by default: no upstream gets a new header with no change of the
  configuration. The values come from the checked caller, never from a request header; a credential `header` that
  starts with `x-switchboard-` is refused. The upstream must trust the headers only from switchboard
  (docs/mcp-credentials.md, "Caller facts").
- Beta fixes from a local walk: a call that only an ended rule allowed (a higher tier, a tool or arguments of that
  rule) is denied with `grant_expired` ("your access to <tool> has ended"), not with the refusal of the rules that
  remain. A stored credential that does not open (sealed with another seal key, such as after a dev restart) is
  `credential_missing` ("connect it again"); before, the call failed with a JSON-RPC error and no audit record. The
  explorer says why an upstream shows no tools (all above the tier of the rules) and shows the reason of a connection
  that must be made again.
- A connect link in `credential_missing`: the tool result has `upstream`, `connectUrl` and `connectBy`, and the
  message names the page. A person gets their connections page in the web app (`<switchboard>/app/#/connections`);
  for an agent identity or a service owner, the message says that an admin must connect it, at
  `<switchboard>/app/#/admin/agents/<owner>`. A credential that is not connected (`static`, `github-app`,
  `managed-identity`) gets no link. The base is `SWITCHBOARD_PUBLIC_URL`.
- Kill switch of an upstream: `DELETE /api/admin/upstreams/<name>/connections` and the admin button "Delete all
  connections" delete the stored connection of every owner for one upstream, and the connects that started and did not
  come back. The audit record `admin.credential.delete_all` has the upstream and the count, never a value. Switchboard
  does not revoke the tokens at the upstream. A token refresh that runs at that time no longer stores its tokens.
- Images: each base image (`FROM`) has its tag and the digest of its multi-platform index (`node:26-alpine@sha256:…`),
  so that a build uses the same base until a change in this repository. Dependabot (docker) proposes a new digest.
- Sidecar images (`azure-devops-mcp`, `azure-devops-mcp-host`): Node.js 26 (`node:26-alpine`), before 24.
- Upgrade notes: `docs/upgrade.md` (the procedure) and `docs/upgrades/unreleased.md` (what an operator must do or may
  do for the changes that have no version yet). Each version after 0.14.1 has a note `docs/upgrades/<version>.md`; a
  test checks that it is there and complete.
- Upgrade notes for the changes after them: a credential `header` that starts with `x-switchboard-` (change it
  before the deploy), `callerHeaders`, the kill switch and `admin.credential.delete_all`, the base images by digest,
  `connectUrl` and `connectBy` in `credential_missing`, `grant_expired` for a tool that only an ended rule allowed,
  and `credential_missing` for a credential that does not open. The Unreleased list has no empty lines.
- Sidecar image (`azure-devops-mcp`, also in `azure-devops-mcp-host`): `@azure/msal-node` 7.2.4, an npm `overrides`
  entry over the ^5.5.0 of `@azure-devops/mcp` 2.11.1 (advisory GHSA-xcx6-jx8p-x3h5, the authorization code flow).
  The sidecar runs the server with `--authentication envvar` and never uses that flow. The tool list is the same.
- CI: a job `images` builds the images of the release (switchboard, azure-devops-mcp, mcp-tunnel) with no push, so
  that a bad Dockerfile or base image digest fails at the pull request, not at a release. On a pull request it builds
  only the images whose files changed. The layers are in the GitHub Actions cache. Not a required check.

## 0.14.1

- The Bicep module is no longer published (release 0.14.0 failed at `az bicep publish` to `ghcr.io`: 405 Method Not
  Allowed). Nothing deployed it; the deploy reads `infra/switchboard.bicep` from the tag.

- Docs: no work item IDs and no names of the owner's own Azure resources (resource group, Azure DevOps identity, deploy app,
  federated credential, region) in the docs and presets; placeholders such as `<resource-group>` and `<ado identity>`
  instead.
- Docs: a manual release run needs `--ref v<tag>` (the environment `poc` accepts only tag refs); the masked profile
  fields include `publicUrl`; the federated credential of the public repository is documented; README names Sand's gateway (not
  its service relay), the current version and the missing folders; design.md no longer links Sand pull requests of
  its former repository.

## 0.14.0

**Breaking (release workflow and deploy):** the images (`ghcr.io/nquandt/<image>`) are in GitHub Container Registry, not
in Azure Container Registry. Their packages are public, so the app pulls them with no credential. The release needs no
`SWITCHBOARD_REGISTRY` secret: remove it from the environment `poc`. The profile's `registry` field is ignored (remove it
from the profile at your next change). The Bicep module has no registry, and the app has no AcrPull role (`infra/acr-pull.bicep` is removed). The registry
cleanup is removed: GHCR storage has no 10 GB limit. The owner deletes the Azure Container Registry after the release.

## 0.13.0

The first release from the public repository nquandt/switchboard, deployed by GitHub-hosted runners.

**Breaking (release workflow):** every setting of the environment `poc` is now a secret, so that the logs show no
Azure ID, resource name or host name. Move the variables `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID`,
`SWITCHBOARD_REGISTRY`, `SWITCHBOARD_DEPLOY_PROFILE`, `SWITCHBOARD_SEED_CONFIG`, `PLATFORM_DASHBOARD_IDS`,
`PLATFORM_DASHBOARD_URL` and `PLATFORM_DASHBOARD_AUDIENCE` to secrets of the same names
([docs/deploy.md](docs/deploy.md), "The release workflow").

- Every job of CI and the release runs on a GitHub-hosted runner (`ubuntu-24.04`). The release uses the Azure CLI
  of the runner; actions are pinned to full SHAs, checkouts do not keep the token, and the Bicep binary is checked
  against its SHA-256.
- The release masks the Azure IDs and names of the profile, the seed and the identities, and the deploy masks the
  app's address, in the logs.
- `SECURITY.md`: report a vulnerability privately.
- The docs use placeholders for the POC's Azure IDs and resource names; the record of the POC's move is removed.

### Security

- The OAuth connect is bound to the browser that started it. `POST .../connect` (person and admin) sets a random
  nonce in an HttpOnly, SameSite=Lax cookie (`__Host-` and Secure over HTTPS, one for each connect); the state keeps
  only its SHA-256 hash, and `/connect/callback` refuses a missing or wrong cookie before it trades the code. Before,
  the callback trusted the state alone. Database migration 7 adds the hash and drops connects in progress.
- The OAuth redirect URI, the client registration of `discover: true` upstreams, the sign-in metadata and the MCP URL
  of `/api/config` no longer come from the `Host` or `X-Forwarded-Host` headers outside dev mode. They come from
  `SWITCHBOARD_PUBLIC_URL`, now **required** unless `SWITCHBOARD_DEV_AUTH=1`: the service refuses to start without it
  (an https origin). A stored registration is replaced only when its redirect URI is not the configured one.
- Deploy: the module sets `SWITCHBOARD_PUBLIC_URL` to the app's own address (`https://<appName>.<default domain of
  the environment>`), or to the new parameter and profile field `publicUrl` (a custom domain); new output
  `publicUrl`. See docs/deploy.md, "Upgrade: the public address and the connect cookie".

## 0.12.0

- Audit of admin changes: an admin set or delete of an agent identity's credential is an audit record
  (`admin.credential.put`, `admin.credential.delete`), and so is each saved configuration version
  (`admin.config.save`, from `PUT /api/admin/config` and the upstream put and delete), with the admin, the target,
  the new version and `basedOn`. Never a value. A failure of the audit does not fail the request. Before, these went
  only to the console and the version log. See "Admin" in [docs/design.md](docs/design.md).
- Images build in GitHub Actions, never in the registry (no `az acr build`, no ACR Task: Task time is billed). The
  release workflow has a new job `image` (`ubuntu-24.04`): Docker buildx,
  linux/amd64, the GitHub Actions cache, actions pinned to full SHAs; it pushes `switchboard`, `azure-devops-mcp` and
  `mcp-tunnel` with the release tag when the tag is not in the registry (`mcp-tunnel:src-<hash>` is still copied
  with `az acr import` when its sources did not change). The deploy (`scripts/deploy.ts`) builds nothing: before its
  first change in Azure it checks the images, and a missing image stops it with the two ways to get it. New flag
  `--build local`: build a missing image with the local `docker buildx` and push it (a deploy with no CI). New
  `scripts/registry-cleanup.ts` (as in Sand and Agent Plane), a step of the release before the deploy: keeps the
  newest 10 version tags, the deployed tag, the live images and the current `mcp-tunnel:src-<hash>`; deletes the
  rest. A run again after a failed deploy no longer stops at "released before": images and the module whose tag is
  in the registry are not written again. See docs/deploy.md, "Deploy" and "The release workflow".
- Docs: Sand 0.19.0 and later takes switchboard as its `gateway` object (not a platform relay in `SAND_SERVICES`);
  the deploy prints that object (with the `tokenResources` of the seed's `entra` upstreams). The "Bundled with Sand"
  text is gone: Sand deploys no switchboard since 0.19.0.
- Refuse configurations where rules with overlapping callers open the same upstream with different argument
  filters, preventing an unfiltered rule from bypassing a filter.

## 0.11.1

- The `call_tool` schema gave `github__get_me` as its example name. An agent identity that uses GitHub through a
  GitHub App has no such tool (an App is not a GitHub user), so agents tried it and got `unknown_tool`. The example is
  now `github__list_pull_requests`.

## 0.11.0

The platform dashboard (platform ADR 0009), optional: switchboard can show on it.

- A status endpoint over iroh (ALPN `platform/status/1`, `src/platform.ts`), on only with `PLATFORM_STATUS_KEY` and
  `PLATFORM_DASHBOARD_IDS`. It answers only the dashboard's endpoint IDs, with the version, the API version,
  `requires` and two checks (the database, the number of upstreams) that call no upstream, so a look at the dashboard
  wakes nothing. It never throws, the start does not wait for it, and it is off (one log line) when a setting is
  missing or `@number0/iroh` (a new optional dependency) cannot load. A separate endpoint and key from the MCP host
  tunnel.
- The deploy: with the release workflow's secret `PLATFORM_STATUS_KEY` and variable `PLATFORM_DASHBOARD_IDS`, the key
  goes to switchboard's vault (`platform-status-key`) and the module parameter `platformDashboardIds` turns the
  endpoint on. Without them the parameters are as before.
- The release registers the deploy with the dashboard when the variable `PLATFORM_DASHBOARD_URL` is set; a failure
  there does not fail the release.

## 0.10.2

Fix: on a cold start, tools/list waited for the resume of the caller's MCP host, and a harness could get no tools.

- The cause: the gateway listed each upstream for tools/list (and the toolbox `load`, `tool_search`, the explorer)
  with `Promise.all`, and an upstream with a host gave its tools only through a real tools/list on the host, which
  first resumes a suspended sandbox. After a scale to zero (20 s of start) and a resume (30 s) the harness (omp, 30 s
  for an MCP server) gave up, with no tools of any upstream.
- Switchboard keeps the last tool list of each upstream with a host in the database (migration 6, table
  `mcp_host_tools`; any change of the upstream's configuration drops it) and answers tools/list from it at once. The
  real tools/list runs in the background: it resumes the caller's host, so a following tools/call finds it running
  or waits for it as before, and it refreshes the stored list.
- A listing waits at most 10 s for the tools of one upstream. A slower upstream is left out of that answer and
  logged (`tools/list of <upstream> is slow`); its listing goes on and fills the 60 s cache. The first use of an
  upstream with a host (no stored list yet) waits up to that 10 s. A tools/call still waits for its upstream.
- The database is version 6: switchboard 0.10.1 or older refuses to start on it. A rollback first drops the table
  (`DROP TABLE mcp_host_tools; PRAGMA user_version = 5`).
- The host files did not change: no new disk image.

## 0.10.1

Fix: the first call to a new MCP host could fail with 502 `host stream failed`.

- The cause: in the sandbox, `mcp-tunnel host` and the adapter start at the same time, and the tunnel said hello
  before the adapter listened. The gateway sent the first request at once; the host could not connect to
  `127.0.0.1:8090` and reset the stream (gateway log: `forward: connection error: stream reset by peer: error 1`).
- `mcp-tunnel host` now says hello only after the local MCP server answers: it polls `GET /healthz` of the target
  (100 ms backoff up to 1 s, at most 120 s; then it says hello anyway, with a warning). Settings: `MCP_HOST_READY_PATH`
  (default `/healthz`; empty: the port only) and `MCP_HOST_READY_TIMEOUT` (seconds).
- Switchboard sends a request once more (after 1 s) when a host that connected in the last 30 s after a make or a
  resume answers 502 `host stream failed`.
- The host files changed, so the deploy makes a new disk image (`mcp-host-ffe72244f791`). The `ado` upstream uses the
  fix only after its `host.diskImage` is set to the new ID (admin area, a new config version). Sandboxes that exist
  keep their disk.

## 0.10.0

Switchboard deploys alone (platform ADR 0008): its own resource group, registry, identities and release workflow.

**Breaking (deploy and address):**

- The POC moved to a new resource group, so the URL is new. Consumers that use the old URL
  break until they change it: **Sand** (the `gateway` URL in Sand's POC profile; Sand redeploys). People's harnesses
  that have the old `/mcp` URL need the new one.
- New resources, all in switchboard's resource group: switchboard's own registry (was Sand's registry), vault and storage
  account (were in Sand's resource group), switchboard's identity and the Azure DevOps identity of agent identities. The vault secrets and keys
  (backup and restore, the same versions) and the SQLite replica were copied.
- The `ado` upstream's agent credential uses a new managed identity in switchboard's resource group (it replaces
  the one in Sand's resource group). Until an Azure DevOps administrator adds it to the organization and to the project
  group of the old identity, agent calls to Azure DevOps fail. People's own calls (`entra`, on-behalf-of) work.
- The deploy refuses a registry or an `upstreamIdentities` entry outside the resource group of the profile.

**Other changes:**

- `GET /v1/version` (no sign-in): `{ version, api, requires }`. The API version is 1; switchboard needs nothing from
  the other products. README: a "Compatibility" section.
- `release.yml` now deploys: a tag `v<version>` runs the tests, the release in switchboard's registry and the deploy to
  the POC. A manual run (`gh workflow run release.yml -f tag=v<version>`) deploys a release that exists again.
  `deploy.yml` is removed.
- The release builds `mcp-tunnel` only when its sources change. It tags the image `mcp-tunnel:src-<hash>`, and
  copies that image to the new release tag with `az acr import` when the tag is already in the registry.
- The Azure DevOps presets name an example identity in switchboard's resource group.

## 0.9.0

The deploy of MCP hosts.

- The deploy of MCP hosts ([docs/mcp-hosts.md](docs/mcp-hosts.md), [docs/deploy.md](docs/deploy.md)): new profile
  field `mcpHosts` (flag `--mcp-hosts`), `true` or `{ "group": "<sandbox group>" }`. The module makes the sandbox
  group (no managed identity) and the role "Container Apps SandboxGroup Data Owner" of switchboard's identity on it,
  and adds the tunnel gateway sidecar `mcp-tunnel` with `SWITCHBOARD_MCP_GATEWAY`, `SWITCHBOARD_CONTROL_PORT` and
  `SWITCHBOARD_CONTROL_TOKEN`. The deploy makes the vault secrets `mcp-tunnel-key` and `mcp-control-token` once, and
  the disk image of the hosts with `aca` when it is missing. New module parameters `mcpHostsGroup` and
  `mcpTunnelImage`. Without `mcpHosts`, the deploy does not change.
- The release also publishes the image `mcp-tunnel:v<version>` (`images/mcp-tunnel/Dockerfile`).

## 0.8.0

MCP hosts in Azure Container Apps sandboxes, and a deploy of switchboard as its own product.

- MCP hosts ([docs/mcp-hosts.md](docs/mcp-hosts.md)): one Azure Container Apps sandbox for each identity runs an MCP
  server. The host agent in the sandbox connects to switchboard over an iroh tunnel (ALPN `switchboard/mcp-host/1`),
  with a one-time join token and a pinned key. When a host is offline, switchboard resumes the sandbox and calls again.
- New profile field `storageName` (flag `--storage-name`): the deploy can use an existing storage account. With an
  existing Key Vault, the deploy does not change the vault (`createVault` false) and checks its region and RBAC mode.
- The deploy works with a service principal login (`az ad sp show`).
- New workflow `deploy.yml`: deploys a release tag to the environment `poc` from the GitHub variables
  `SWITCHBOARD_DEPLOY_PROFILE` and `SWITCHBOARD_SEED_CONFIG` and the secret `SWITCHBOARD_IDENTITIES`
  ([docs/deploy.md](docs/deploy.md)).

## 0.7.0

The MCP adapter, and the Azure DevOps sidecar on the original server through it.

- New MCP adapter (`src/adapter/`, [docs/adapter.md](docs/adapter.md)): it starts a stdio MCP server from a spec and
  gives it a stateless Streamable HTTP endpoint `/mcp/<params>`. One process for each credential (the key is the SHA-256
  of the token and the path parameters), idle stop, `maxChildren`, a user and an empty HOME for each process when it
  runs as root, the optional header `x-mcp-adapter-key`. No dependencies: it runs with Node's type stripping.
- The Azure DevOps MCP sidecar image (`azure-devops-mcp:v<version>`) is now the original `@azure-devops/mcp` (2.11.1,
  `--authentication envvar`) behind the MCP adapter, built from `images/azure-devops-mcp/Dockerfile`. The fork
  nquandt/azure-devops-mcp and `infra/azure-devops-mcp.source` are gone. The path, the port and the preset do not
  change. One server process for each token (at most 6, stopped after 5 minutes with no request), so the sidecar now
  has 0.5 CPU and 1 GiB (it had 0.25 CPU and 0.5 GiB).

## 0.6.0

The Azure DevOps MCP server as a sidecar of switchboard, and one Azure DevOps upstream.

- The remote preset is now titled "Azure DevOps (remote)".
- New preset `azure-devops-local`: the Azure DevOps MCP server as a sidecar of switchboard, for a tenant that cannot
  enable the remote server's enterprise app. It needs only the delegated permission Azure DevOps `user_impersonation`.
  People get on-behalf-of tokens for Azure DevOps; agent identities get the managed identity's token. The default
  name is `ado`, as for the remote server, so the tools have the same names with either one.
- New deploy option `azureDevOpsSidecar` (flag `--azure-devops-sidecar`, Bicep `azureDevOpsSidecar`): the container
  `azure-devops-mcp` on 127.0.0.1:8090. It has no organization: the preset's Organization field puts it in the upstream
  URL, `http://127.0.0.1:8090/mcp/<organization>`, so one sidecar can serve more than one organization. A release publishes its image `azure-devops-mcp:v<version>`
  from the fork commit that `infra/azure-devops-mcp.source` pins.
- New warning `azure_devops_twice`: two upstreams are Azure DevOps MCP servers. Keep one, the remote server or the
  sidecar.
- Docs: the Azure DevOps preset setup step tells to give the project group "View project-level information". Without it, Azure DevOps hides the project from the managed identity (`TF401019`).

## 0.5.0

A managed identity for the agent callers of an upstream. **Changed behavior:** the Azure DevOps preset no longer
sends the agent identity's own token.

- New credential kind `managed-identity`: a token of a user-assigned managed identity of switchboard for `resource`,
  shared by the agent identities of the entry; their rules limit what each one can do. New deploy flag
  `--upstream-identities` (Bicep `upstreamIdentityIds`) gives the container app those identities. See
  docs/mcp-credentials.md 2.2a.
- **Changed:** the Azure DevOps preset no longer sends the agent identity's own token. Azure DevOps cannot add an
  Entra agent identity as a user (`VS403283`), so that token was always refused. The new optional field "Managed
  identity for agent identities" adds an `agent:*` entry of kind `managed-identity`; with no value, agent identities
  have no credential for the upstream. The setup steps tell how to make the identity and add it to the organization.
  An upstream made from the preset before keeps its `entra` entry for `agent:*`: change it in the admin area.

## 0.4.0

Argument filters and the rule editor, the toolbox, and descriptive denied reasons. **Changed behavior:** with the
toolbox, `tools/list` gives only the tools of the `?load=` patterns and the meta-tools. Sand 0.14.0 writes the
patterns from the `tools` of an MCP entry.

- Argument filters: a rule can have `arguments`, filters that allow (`allow`) or block (`deny`) values of one argument
  of some tools, such as the GitHub owners and repositories of an agent identity. Patterns as elsewhere (exact, or a
  prefix and `*`), with `ignoreCase`. A filter limits its rule only. A value that is an object is refused. New
  `denied` reasons: `argument_missing`, `argument_not_allowed` and `argument_denied`, with `argument`. A tool with
  filters has "Limits for you" in its description. See [docs/rules.md](docs/rules.md).
- Rule editor in the admin area: a form for the rules and profiles (JSON stays as the second way), templates, the
  help of each field from the schema, and a field reference. Each change is checked: warnings of meaning (a pattern
  that matches no tool, an argument that a tool does not have, a filter that another rule bypasses, a rule that adds
  nothing, and others) and a preview of what changes for the known callers. New admin API:
  `POST /api/admin/config/check`, `GET /api/admin/schema`.
- Simulator: "Test a call" gives the decision, the reason and the rules for one call with its arguments, with no call
  to the upstream (`POST /api/admin/simulate/call`). Tools with argument filters show "limited".
- docs/rules.md: how to write the rules, made from the schema by `scripts/rules-doc.ts` (a test checks that it is
  current).
- Denied tool calls say why: `structuredContent` has `reason` (`no_rule`, `profile_narrowed`, `tool_not_listed`,
  `tool_denied`, `tier_too_high`), `tool` and `tier`, and the message tells the agent not to do the same work with
  another tool. A call to an upstream that no rule opens is now `denied` with `no_rule` (before: `unknown_tool`). The
  audit keeps the reason (new column `detail`, migration 4), and the audit pages show it.
- Toolbox: `tools/list` gives only the tools that the `load` patterns of the address name
  (`/mcp?load=github__get_me,github__*issue*`), plus the meta-tools `tool_search(query, limit)` and
  `call_tool(name, arguments)`. With no `load`, the list has only the meta-tools. A direct `tools/call` of an allowed
  tool still works. The rules and the audit are the same. See "Toolbox" in [docs/design.md](docs/design.md).
  **Changed behavior:** a harness that expects every tool in `tools/list` must add `?load=` patterns or use
  `tool_search`.
- Fix: Sand's relay token (and an agent identity's token) was refused with "this kind of token is not accepted"
  when the API app does not send the optional claim `idtyp`, which is the Entra default. Then a sandbox got no tools.
  An app token is now also a token with no `idtyp`, no `scp`, and `oid` equal to `sub`. The error names the app ID and
  the token type.

## 0.3.0

Switchboard always has its own Key Vault. Read "Migrate from 0.2.x" in [docs/deploy.md](docs/deploy.md) before you
deploy this version.

- Admin secrets: put and delete secrets in the admin area. The value goes to switchboard's Key Vault (sealed SQLite
  for local runs). No API or page returns it. The list shows the name, the time and the upstreams that use it. A
  secret in use cannot be deleted. The audit has no value.
- Admin keys: upload a GitHub App private key (.pem) in the admin area. It is imported into switchboard's Key Vault as
  an RSA key that can only sign. The audit has the thumbprint, never the key. A key in use cannot be deleted.
- Credentials: `clientSecretName` on `oauth` (next to `clientSecretEnv`) and `secretName` on `static` name an admin
  secret.
- Presets: setup steps for each preset, shown next to the fields, and generated as [docs/presets/](docs/presets/).
  Field types `secret` (a password input) and `key` (a .pem upload). The GitHub preset uploads the GitHub App key.
  The Atlassian preset uses `https://mcp.atlassian.com/v2/mcp`. The Azure DevOps preset has a rule for agents.
- Deploy: the module creates switchboard's Key Vault (Azure RBAC, soft delete, purge protection), or uses an existing
  one with `createVault=false`. The identity gets "Key Vault Secrets Officer" and "Key Vault Crypto Officer" on the
  vault. Static secrets are `static-<env>`. The deploy makes the seal key once and never replaces it.
- Removed: the module parameters `secretPrefix` and `signingKeys`, and the profile field `signingKeys`. Switchboard no
  longer shares Sand's vault.

## 0.2.0

Milestones 2 and 3: credentials by owner, `entra` and `github-app` credentials, the admin API and admin area,
presets, and the startup fix.
