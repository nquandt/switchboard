# switchboard

Switchboard is a central MCP gateway. Agents and engineers' harnesses connect to one MCP endpoint, `/mcp`.
Switchboard joins the tools of the upstream MCP servers, adds the credential of the person on the way out, applies
one policy and audits every call. It behaves the same on every interface.

It works with [sand](https://github.com/nquandt/sand) as Sand's MCP gateway, with any harness that speaks
remote MCP, and is meant to serve [orchestra](https://github.com/nquandt/orchestra) later. It imports code from
none of them. See [docs/design.md](docs/design.md).

## Status

| Area | Status |
| --- | --- |
| One MCP endpoint `POST /mcp[/<profile>]` for every interface (initialize, ping, tools/list, tools/call) | Done |
| Toolbox: `?load=<patterns>` for the listed tools, `tool_search` and `call_tool` for the others | Done |
| Sand interface: Sand's relay token (`Switchboard.Relay` app role) and `x-sand-*` headers | Done |
| Direct interface: a person's Entra token (`Switchboard.Use` scope), sign-in metadata (RFC 9728) | Done; public client ID and CLI fallback are next |
| Upstreams over Streamable HTTP (JSON and SSE answers, MCP session per person) | Done |
| Policy by caller attributes and tool tier (read, write, destructive); profiles that narrow | Done |
| Embedded SQLite: configuration versions (seeded from the JSON file), credentials, audit with retention | Done |
| Credentials: none, static (environment or managed secret), per-user, OAuth connect with refresh (sealed with AES-GCM in SQLite) | Done |
| Owners: credentials by sandbox owner (`x-sand-principal`: a person, or an agent identity shared by a team) | Done |
| Person API `/api/me/*` (connections, OAuth connect, tools with their reason, a tool call, history) | Done |
| Explorer web app at `/app/`: your tools and why, try a tool, connect accounts, your history, harness setup | Done |
| Audit in SQLite and as JSON lines | Done |
| Image and Azure deploy (scale to zero, Litestream, writer handoff, Key Vault) | Done, see [docs/deploy.md](docs/deploy.md) |
| Upgrade notes: what an operator must do for each version | Done, see [docs/upgrade.md](docs/upgrade.md) and [docs/upgrades/](docs/upgrades/) |
| Bicep module and releases (the images `ghcr.io/nquandt/<image>:v<version>`, built by GitHub Actions; the deploy reads the module from the tag) | Done |
| Credentials by owner (`credentials` with owner patterns); `entra` (on-behalf-of, connect, or the agent identity's own token), `github-app` and `managed-identity` | Done, see [docs/mcp-credentials.md](docs/mcp-credentials.md) |
| Agent identities: their own app token on the direct interface (`Switchboard.Agent`), read-mostly rules (`denyTools`) | Done |
| OAuth discovery and client registration (the MCP authorization spec) | Done |
| Presets: GitHub, Azure DevOps, Atlassian (`presets/`), with setup steps ([docs/presets/](docs/presets/)) | Preview: tool names to check against the live servers |
| Argument filters: per rule, allow or block values of a tool argument (such as GitHub owners and repositories); descriptive `denied` reasons | Done, see [docs/rules.md](docs/rules.md) |
| Rule editor: a form with templates and field help, checks of meaning, a preview of the change, and "test a call" in the simulator | Done |
| MCP adapter: a stdio MCP server behind Streamable HTTP, one process for each credential, idle stop | Done, see [docs/adapter.md](docs/adapter.md) |
| Admin API `/api/admin/*` and the admin area: upstreams, rules, agent credentials, managed secrets and keys, simulator, audit, change log; served with no restart | Done |

## Layout

```text
src/config.ts       The configuration (upstreams, rules) and its schema
src/auth.ts         The interface adapters (sand, direct, dev) that turn a call into a Caller
src/mcp.ts          The MCP endpoint (MCP SDK Server, stateless)
src/toolbox.ts      The toolbox: `load` patterns, `tool_search` and `call_tool`
src/server.ts       The HTTP router: /mcp, /api, /app, /connect/callback, /healthz, /ready, /v1/version, sign-in metadata
src/startup.ts      The public address check and the wait for the writer at the start
src/gateway.ts      Tool join, routing and policy checks
src/policy.ts       Rules, tool tiers and argument filters
src/lint.ts         The checks of a configuration (warnings) and the preview of a change
src/upstream.ts     The client of an upstream (MCP SDK Client)
src/credentials.ts  Credential kinds
src/db.ts           The SQLite file and its migrations
src/seal.ts         AES-GCM sealing of stored secrets
src/store.ts        Configuration, credential and audit stores
src/secrets.ts      Admin-managed secrets: switchboard's Key Vault in Azure, sealed SQLite for local runs
src/keys.ts         Admin-managed keys: GitHub App private keys imported into switchboard's Key Vault
src/keyvault.ts     The Key Vault REST client and the names in switchboard's vault
src/api.ts          The person API (/api/me/*)
src/admin.ts        The admin API (/api/admin/*), for the app role Switchboard.Admin
src/oauth.ts        OAuth connect: the authorization code flow with PKCE, token refresh
src/discovery.ts    OAuth discovery (RFC 9728, RFC 8414) and client registration (RFC 7591)
src/tokens.ts       The token broker: oauth, entra (on-behalf-of, agent tokens) and github-app tokens
src/presets.ts      Presets of well-known servers (data in presets/)
src/hosts.ts        MCP hosts: one sandbox for each owner and upstream, reached through the tunnel gateway
src/pattern.ts      Owner and tool patterns (`*`, `prefix*`, exact)
src/audit.ts        Audit records
src/adapter/        The MCP adapter: stdio MCP servers behind HTTP, no dependencies (docs/adapter.md)
src/handoff/        One SQLite writer with Litestream and a blob lease (copied from orchestra)
src/platform.ts     The status endpoint for the platform dashboard (optional)
src/vendor/         platform-status.ts, copied from nquandt/platform dashboard/status/
scripts/deploy.ts   The deploy to Azure Container Apps
scripts/preset-docs.ts  Writes docs/presets/ from presets/
scripts/rules-doc.ts    Writes docs/rules.md from the schema of the rules
scripts/sandbox-disk.sh     Makes the disk image of MCP hosts (docs/mcp-hosts.md)
presets/            The preset data (GitHub, Azure DevOps, Atlassian)
images/             The sidecar and MCP host images (azure-devops-mcp, azure-devops-mcp-host, mcp-tunnel)
tunnel/             mcp-tunnel (Rust): the iroh tunnel between switchboard and its MCP hosts
web/                The explorer web app (React and Vite), served under /app/
infra/              The Bicep module of the service (not published: the deploy reads it from the tag)
Dockerfile          The image
test/               Tests with a fake upstream
```

## Develop

The tool versions are in `mise.toml`. With [mise](https://mise.jdx.dev), `mise install` gives the same Bun as CI.

```sh
bun install
bun run typecheck
bun test
```

Run with no token check, for development only:

```sh
cp switchboard.example.json switchboard.json
SWITCHBOARD_DEV_AUTH=1 bun src/main.ts
```

The explorer: `bun run build:web` once, then it is at <http://localhost:8080/app/> (with the dev sign-in, a user ID
field in the header). While you change it, `bun run dev:web` serves it at <http://localhost:5180/app/> with hot
reload and sends the API to the service on port 8080.

## Configuration

| Variable | Meaning |
| --- | --- |
| `SWITCHBOARD_DB` | The SQLite file. Default `switchboard.db`. |
| `SWITCHBOARD_DB_URL` | The sqliteless database over Hrana, such as `https://<host>/switchboard/` (platform ADR 0017). Set: switchboard opens no file and starts no Litestream or writer handoff; it refuses to start when `SWITCHBOARD_DB` or `SWITCHBOARD_REPLICA_ACCOUNT` is also set. Not set: the SQLite file (the default). |
| `SWITCHBOARD_DB_TOKEN` | The bearer token of that database. Required with `SWITCHBOARD_DB_URL` unless dev mode (an open local sqliteless needs none). In Azure a Key Vault secret reference. |
| `SWITCHBOARD_CONFIG` | The configuration seed, read on the first start only (when the database has no configuration). Default `switchboard.json`. See `switchboard.example.json`. |
| `SWITCHBOARD_CONFIG_JSON` | The seed as JSON text, in place of the file (the deploy sets it). |
| `SWITCHBOARD_REPLICA_ACCOUNT` | The storage account of the Litestream copy. Set: the writer handoff is on (`_CONTAINER`, `_PATH`, `_SYNC_INTERVAL` too). |
| `SWITCHBOARD_SEAL_KEY` | Base64 of 32 bytes: the key that seals stored credentials. In Azure a Key Vault secret reference. Required unless dev mode. |
| `SWITCHBOARD_SECRETS_VAULT` | The URI of switchboard's own Key Vault (the deploy always sets it). Admin secrets and keys go there as `managed-<name>`. Unset (local runs): admin secrets are sealed in SQLite, and keys cannot be uploaded. |
| `SWITCHBOARD_AUDIT_DAYS` | How long the audit is kept. Default 90. |
| `SWITCHBOARD_TENANT_ID` | The Entra tenant. |
| `SWITCHBOARD_AUDIENCE` | The application ID URI of switchboard's API app, for example `api://<client ID>`. |
| `SWITCHBOARD_SAND_APP_ID` | The client ID of Sand's managed identity. Turns the sand interface on. |
| `SWITCHBOARD_DIRECT` | `0` turns the direct interface off. Default on. |
| `SWITCHBOARD_WEB_CLIENT_ID` | The app registration the explorer signs in with. Default: the API app registration itself. It needs the SPA redirect URI `https://<switchboard>/app/`. |
| `SWITCHBOARD_WEB_DIR` | The built web app. Default: `web/dist` when it is there. |
| `SWITCHBOARD_PUBLIC_URL` | The public address, an https origin such as `https://switchboard.example.com`: the base of the OAuth redirect URI `<address>/connect/callback` (and of its client registration), of the sign-in metadata and of the MCP URL. **Required unless dev mode**: the service refuses to start without it. The deploy sets it (the app's own address, or the profile's `publicUrl`). Request headers (`Host`, `X-Forwarded-Host`) are never used for it outside dev mode. |
| `SWITCHBOARD_IDENTITIES` | The agent identities switchboard knows: the JSON of Sand's `SAND_IDENTITIES` (or a list of `{ name, clientId }`). An identity's own app token with the app role `Switchboard.Agent` is the owner `agent:<name>` on the direct interface. |
| `SWITCHBOARD_CLIENT_SECRET` | A client secret of the API app registration, for on-behalf-of and the Entra connect of `entra` upstreams. Not set: the managed identity signs in as the app through a federated credential (Azure). |
| `SWITCHBOARD_DEV_AUTH` | `1`: trust `x-sand-principal` / `x-sand-user` / `x-switchboard-user` (and `x-switchboard-roles`) with no token, and a seal key for the run if none is set. Development only; the dev user of the web app is an admin. |
| `SWITCHBOARD_MCP_GATEWAY` | The address of the tunnel gateway of MCP hosts (`http://127.0.0.1:8092`). Set: MCP hosts are on ([docs/mcp-hosts.md](docs/mcp-hosts.md)). The deploy sets it with `mcpHosts`. |
| `SWITCHBOARD_CONTROL_PORT`, `SWITCHBOARD_CONTROL_TOKEN` | With MCP hosts: the port of the hello check on 127.0.0.1 (default 8093) and the token that the gateway sends to it. |
| `SWITCHBOARD_IMAGE_TAG` | The image tag, shown by `/healthz` and `/v1/version` as `imageTag`. The image sets it. |
| `PLATFORM_STATUS_KEY`, `PLATFORM_DASHBOARD_IDS` | Optional: the status endpoint for the platform dashboard (iroh, `platform/status/1`): its key (64 hexadecimal characters) and the dashboard endpoint IDs that may ask. Either missing: off. See docs/deploy.md, "The platform dashboard". |
| `PORT` | Default 8080. |

## Compatibility

`GET /v1/version` (no sign-in) gives the deployed version, the API version of switchboard and what this version needs
from the other products: `{ "version": "0.16.1", "api": 1, "requires": {}, "imageTag": "v0.16.1" }` (`imageTag` only in an image).

| Product | Lowest version that switchboard needs | API version |
| --- | --- | --- |
| Sand | none: switchboard calls no Sand API | - |
| Agent Plane | none: switchboard calls no Agent Plane API | - |
| Orchestra | none: switchboard calls no Orchestra API | - |

Switchboard calls only the upstream MCP servers of its configuration (GitHub, Azure DevOps and others) and Entra.
The other products call switchboard. Its API version is 1: the MCP endpoint `/mcp[/<profile>]`, the sand interface
(Sand's relay token with `Switchboard.Relay`, the `x-sand-*` headers, `x-switchboard-upstream-token`), the person API
`/api/me/*` and the admin API `/api/admin/*`. A change that breaks one of them increments it, and its release notes
name the break and the consumers it affects (platform ADR 0008).

| Consumer | Lowest consumer version | How |
| --- | --- | --- |
| Sand | 0.17.0 | An external gateway (the `gateway` object of Sand's profile) with switchboard's URL |

To upgrade a deployment, follow [docs/upgrade.md](docs/upgrade.md): it reads the upgrade note of each version
(`docs/upgrades/<version>.md`).

Switchboard 0.10.0 moved to its own resource group with a new URL
(`https://switchboard.<environment domain>.<region>.azurecontainerapps.io`). Sand's profile needs the new gateway URL.

## Connect

From every agent in sand (Sand 0.19.0 or later): put switchboard in Sand's deploy profile as the `gateway` object,
`{ "url": "https://<switchboard>", "auth": { "kind": "entra", "audience": "api://<switchboard API app ID>" } }` (plus
`tokenResources` for `entra` upstreams such as Azure DevOps), and give Sand's managed identity the app role
`Switchboard.Relay` on switchboard's API app. See [docs/deploy.md](docs/deploy.md), "After the deploy: Sand".

A person connects an `oauth` upstream from the explorer (or `POST /api/me/connections/<upstream>/connect`, then
open the returned URL in the same browser: the answer sets a cookie that the callback needs), or stores their own
token for a `per-user` upstream:

```sh
curl -X PUT https://<switchboard>/api/me/connections/github -H "authorization: Bearer <your Entra token>" \
  -H "content-type: application/json" -d '{"secret":"<personal access token>"}'
```

From an engineer's harness:

```sh
claude mcp add --transport http switchboard https://<switchboard>/mcp
```

or `{ "mcpServers": { "switchboard": { "type": "http", "url": "https://<switchboard>/mcp" } } }`. The harness signs
the person in with Entra on the first call.
