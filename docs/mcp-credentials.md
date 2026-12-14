# MCP servers and credentials by owner (design, for review)

Status: built in milestone 3, with the admin area. To check against the live servers: the tool names in the presets
(`presets/`), the auth that GitHub's, Azure DevOps' and Atlassian's hosted servers accept, and the Atlassian
service account token scheme. An unknown tool falls back to its annotations for its tier.

## The problem

Switchboard must serve "every" MCP server an organization adds, for two kinds of caller:

- **People.** An engineer uses their own account of the upstream: their GitHub, their Azure DevOps, their Jira.
- **Agent identities.** A team agent or a service account (one name for both: *agent identity*) runs with no person
  at the keyboard. It must not use the account of whoever started it, and it gets fewer rights than a person.

Before milestone 3, an upstream had **one** credential, the same for every caller. The upstream GitHub with `oauth` works for
people, but an agent sandbox (`agent:release-bot`) would need someone to connect a GitHub account for the agent, and
the agent would then have the same tools as a person. This design made two changes:

1. **Credentials by owner:** an upstream picks its credential by the owner of the call.
2. **Two new credential kinds:** `entra` (a token of Entra for the owner) and `github-app` (an installation token
   of a GitHub App).

Plus presets for the well-known servers, and rules that keep agents read-mostly.

## Words

| Word | Meaning |
| --- | --- |
| Owner | Whose connections a call uses: an opaque principal `<kind>:<id>` (`Caller.owner`, sand `docs/mcp-design.md` 3.4). |
| `user:<object ID>` | A person. |
| `agent:<name>` | An *agent identity*: a team agent or a service account. In Azure it is an Entra Agent ID (sand `docs/agent-identity.md`). |
| Upstream | One MCP server behind switchboard: pure configuration. |
| Preset | A template of an upstream for a well-known server, filled in by an admin. |

## No second catalog

Sand has an admin catalog, `SAND_MCP_SERVERS` (sand `docs/mcp-design.md` section 2), and gateways,
`SAND_GATEWAYS` (section 3). They answer a different question: **which MCP entries a sandbox gets**. Switchboard's
configuration answers **which servers are behind the gateway, with which credential, for whom**. The line between
them:

| Where | What |
| --- | --- |
| Sand `SAND_MCP_SERVERS` | Entries of a sandbox: the gateway entry (`{ "gateway": "default" }`), stdio `command` servers, `url` servers that need no secret. Sand holds no secret for a server ("a server with a shared secret goes behind a gateway"). |
| Switchboard upstreams | Every remote server that needs a credential: its URL, its credentials by owner, its tool tiers. |

So a server with a credential is configured once, in switchboard, and every sandbox reaches it through the one
gateway entry. Sand's catalog points at switchboard; it never lists switchboard's upstreams. A sandbox that should see
only part of the tools uses a switchboard profile as the gateway `path` (`{ "gateway": "default", "path":
"/mcp/readonly" }`), which already works.

## The four cases

Who calls (a person or an agent identity) times what the upstream accepts (an Entra token or anything else). In every
case the caller signs in to switchboard with its own identity, and switchboard checks it before it picks a credential.
Through sand, the "caller" box is sand's relay acting for the sandbox (`x-sand-principal`); without sand, it is the
harness or agent runtime itself.

**1. A person, Entra upstream** (Azure DevOps). Switchboard exchanges the person's token.

```mermaid
sequenceDiagram
  participant P as Person's harness
  participant S as Switchboard
  participant E as Entra
  participant U as Upstream (Entra)
  P->>S: call, with the person's token for switchboard
  S->>S: check the token, owner = user:{id}
  alt direct interface (the person's token is here)
    S->>E: on-behalf-of: person's token -> token for the upstream
    E-->>S: person's token for the upstream
  else through sand (sand's token, not the person's)
    S->>S: refresh token the person connected once (sealed)
    S->>E: refresh -> token for the upstream
    E-->>S: person's token for the upstream
  end
  S->>U: call, with the person's upstream token
  U-->>S: result
  S-->>P: result
```

**2. A person, non-Entra upstream** (GitHub, Atlassian, an API key). The person connected their account once.

```mermaid
sequenceDiagram
  participant P as Person's harness
  participant S as Switchboard
  participant U as Upstream
  P->>S: call, with the person's token for switchboard
  S->>S: check the token, owner = user:{id}
  S->>S: the person's connection for this upstream (oauth or per-user, sealed, refresh if needed)
  S->>U: call, with the person's upstream token
  U-->>S: result
  S-->>P: result
```

**3. An agent identity, Entra upstream.** Entra will not exchange a token with no person in it, so the caller, which
holds the agent identity, gets the agent's upstream token itself and sends it along.

```mermaid
sequenceDiagram
  participant A as Agent runtime (sand relay, or another)
  participant E as Entra
  participant S as Switchboard
  participant U as Upstream (Entra)
  A->>E: agent identity: token for switchboard, and token for the upstream resource
  E-->>A: two tokens of the agent
  A->>S: call, with the token for switchboard + x-switchboard-upstream-token
  S->>S: check both: owner = agent:{name}, the upstream token is the same agent's, for this resource
  S->>U: call, with the agent's upstream token
  U-->>S: result
  S-->>A: result
```

**4. An agent identity, non-Entra upstream** (most servers). Switchboard holds a credential an admin bound to the agent
identity; the agent never sees it.

```mermaid
sequenceDiagram
  participant A as Agent runtime (sand relay, or another)
  participant S as Switchboard
  participant G as GitHub (for github-app)
  participant U as Upstream
  A->>S: call, as the agent identity
  S->>S: check it, owner = agent:{name}
  alt per-user or oauth set by an admin for agent:{name}
    S->>S: the agent's sealed token (refresh if needed)
  else static
    S->>S: the shared token for matching agents
  else github-app
    S->>G: app JWT (signed in Key Vault) -> installation token
    G-->>S: installation token (1 hour, cached)
  end
  S->>U: call, with that credential
  U-->>S: result
  S-->>A: result
```

In all four, the policy (section 3) runs after the owner is known and before the upstream call: an agent identity
gets the read-mostly tools only.

## 1. An upstream is configuration

```json
{
  "name": "github",
  "url": "https://api.githubcopilot.com/mcp/",
  "preset": "github",
  "credentials": [
    { "owners": ["user:*"], "kind": "oauth", "authorizationUrl": "...", "tokenUrl": "...", "clientId": "...", "clientSecretName": "github-oauth-secret", "scopes": ["repo"] },
    { "owners": ["agent:*"], "kind": "github-app", "appId": "123456", "keyUrl": "https://<vault>.vault.azure.net/keys/github-app", "installations": { "agent:release-bot": 7890 } }
  ],
  "tiers": { "merge_pull_request": "destructive" }
}
```

`clientSecretName` reads from the admin-managed SecretStore. `clientSecretEnv` remains available for an environment
variable. Set only one. A public OAuth client needs neither field.

- `url`, `tools`, `tiers`, `timeoutMs`: as now.
- `credentials`: a list. The **first** entry whose `owners` matches the owner of the call is used. A pattern is an
  exact owner (`agent:release-bot`) or a prefix with `*` (`user:*`, `agent:payments-*`). No match: the upstream is
  left out for that owner (`credential_missing`), as an upstream with no connection now.
- `credential` (one, as now) stays valid: it means `[{ "owners": ["*"], ...credential }]`. No migration of existing
  configurations.
- `preset`: the name of the preset it came from (section 4). Only for the admin area: the gateway does not read it.
- `callerHeaders`: send the caller facts to this upstream as headers (below). `true` for all of them, or a list of
  `owner`, `user`, `interface`, `profile`. Not set or `false` (the default): none.

**Caller facts.** An upstream that knows who calls can log it, or apply its own limits. With `callerHeaders`,
switchboard adds these headers to each request to that upstream (`initialize`, `tools/list`, `tools/call`):

| Fact | Header | Value |
| --- | --- | --- |
| `owner` | `x-switchboard-owner` | the owner of the call, for example `user:<object ID>` or `agent:<name>` |
| `user` | `x-switchboard-user` | the Entra object ID of the person behind the call. Not sent when no person is involved (an agent with no person). |
| `interface` | `x-switchboard-interface` | the interface of the call: `sand` or `direct` |
| `profile` | `x-switchboard-profile` | the profile of `/mcp/<profile>`. Not sent with no profile. |

- An upstream with no `callerHeaders` gets none of these headers. Turning it on is a change of the configuration.
- The values come from the caller that the adapter made after its token check, never from the request. Switchboard
  does not pass on any header of a caller to an upstream, so a caller cannot send its own `x-switchboard-owner` to
  an upstream. A credential `header` cannot start with `x-switchboard-`: the configuration refuses it.
- Switchboard keeps one MCP session for each owner and set of facts, and caches the tool list the same way. Thus each
  request carries the facts of its own caller.
- **Trust.** The headers are facts that switchboard states, not a proof. Any client that reaches the upstream can
  send them. An upstream must trust them only on a request that comes from switchboard: check switchboard's
  credential (the token or key that the upstream gave to switchboard), or accept requests only from switchboard's
  network address. An upstream that anyone else can reach must ignore the headers.

Switchboard still never branches on the kind of an owner in code: the configuration matches owners by pattern, as
the policy already matches the `owner` attribute.

## 2. Credential kinds

| Kind | For | Where the secret is | Who sets it |
| --- | --- | --- | --- |
| `none` | any | none | |
| `static` | any | an environment variable or the admin-managed secret store | the deploy (`staticSecrets`) or an admin |
| `per-user` | any owner | the credential store, by owner | a person for themselves (`/api/me`); an admin for an agent identity (milestone 3) |
| `oauth` | people, mostly | the credential store, by owner (refreshed) | the owner, by a sign-in in the browser |
| `entra` (new) | people and agent identities | none stored for agents; a refresh token for people | the person once (connect); the admin config for agents |
| `github-app` (new) | agent identities | the private key of the app in Key Vault (not exportable) | the admin config |
| `managed-identity` (new) | agent identities | none: a user-assigned managed identity of the container app | the admin config and the deploy (profile field `upstreamIdentities`, Bicep `upstreamIdentityIds`) |

"Service tokens" are `static` (one token for every matching owner) or `per-user` set by an admin for one agent
identity. With `owners`, one upstream can have a shared service token for agents and personal accounts for people.

### 2.1 `entra`

An upstream that accepts an Entra token (Azure DevOps' remote MCP server, an organization's server behind Entra, Microsoft
Graph-based servers).

```json
{ "owners": ["user:*", "agent:*"], "kind": "entra", "resource": "499b84ac-1321-427f-aa17-267ca6975798", "scopes": [".default"] }
```

In short: every caller, a person or an agent identity, calls switchboard with its own token. Switchboard never holds
a credential that signs in as an Entra identity (no blueprint credential, no client secret of an agent). It does hold
upstream credentials bound to an owner (section 2.3).

For an `entra` upstream, what differs is how the upstream token comes about: for a person switchboard
exchanges the person's token (on-behalf-of), and for an agent identity the caller sends it, because Entra does not
exchange a token with no person in it.

- **People.** Switchboard needs the person's delegated token for the resource. Two ways, both in the same kind:
  - *Direct interface:* the call carries the person's token for switchboard, so switchboard can use the
    on-behalf-of flow (OBO) for the resource. No stored state.
  - *Sand interface:* the call carries Sand's app token, not the person's, so OBO is not possible. The person
    connects once in the explorer (the same OAuth connect as `oauth`, with Entra as the provider and switchboard's own
    app registration as the client); switchboard keeps the refresh token, sealed, by owner. A person who connected
    once is served on both interfaces from the stored token; OBO is only a shortcut when there is none.
- **Agent identities.** The rule is the same as for a person: whoever holds the identity gets its tokens, and
  switchboard holds no identity of its own for anyone. One difference comes from Entra: an agent identity's token is
  an app-only token (no person in it), and Entra allows the on-behalf-of exchange only for a token with a person in
  it. So switchboard cannot turn the agent's token for switchboard into the agent's token for Azure DevOps. The
  caller that holds the agent identity gets that second token itself and sends it with the call:
  - The header `x-switchboard-upstream-token: <resource>=<token>` (one header per resource; most configurations have
    one Entra resource). Switchboard uses it only for the upstreams of that resource, and only when the owner of the
    call is an agent identity that the token belongs to (its `oid` is the agent ID, its audience is the resource).
  - Sand: the relay knows the agent identity of the sandbox and already gets its tokens (sand
    `docs/agent-identity.md`, "How a sandbox gets a token"), so it adds the header for the resources the gateway names
    (a `tokenResources` list in the `SAND_GATEWAYS` entry). No blueprint change.
  - Without sand: an agent with its own identity (Orchestra, a runtime in another product) calls `/mcp` with its own
    token for switchboard and the header for the upstream. The same contract, no sand in it.
  - The cost: a call through switchboard carries one more token per Entra resource (a few KB each; within header
    limits for one or two resources). The alternative, that switchboard gets the agent's tokens itself from the
    blueprint (its identity as a second federated credential), is in section 7.
### 2.2 `github-app`

GitHub's hosted MCP server accepts an installation token of a GitHub App. An installation token is short (1 hour),
scoped to the repositories and permissions of the installation, and is not a person.

```json
{ "owners": ["agent:*"], "kind": "github-app", "appId": "123456", "keyUrl": "https://<vault>.vault.azure.net/keys/github-app",
  "installations": { "agent:release-bot": 7890, "agent:docs-*": 7891 }, "permissions": { "contents": "read", "pull_requests": "write", "issues": "write" } }
```

- Switchboard signs the app JWT with the key in Key Vault (sign operation, the key never leaves the vault; the same
  method as sand's `githubAppKey`), then asks GitHub for an installation token, with `permissions` to narrow it
  further. The token is cached until 5 minutes before it ends.
- The key is in switchboard's own Key Vault. An admin uploads the app's `.pem` in the admin area (the `key` field of
  the GitHub preset, or `PUT /api/admin/keys/<name>`). Switchboard imports it as an RSA key that can only sign, named
  `managed-<name>`, and sets `keyUrl`. The PEM is not stored, logged, audited or returned; the audit has the name and
  the thumbprint of the public key. A key that an upstream names cannot be deleted (409).
- `installations` maps owner patterns to installation IDs (first match). It can be Sand's own GitHub App (sand
  `docs/git.md`), so a team agent has the same GitHub reach in Git and in MCP.

### 2.2a `managed-identity`

```json
{ "owners": ["agent:*"], "kind": "managed-identity", "clientId": "<client ID>", "resource": "2a72489c-aab2-4b65-b93a-a91edccf33b8" }
```

- A token of a user-assigned managed identity of switchboard's container app for `resource`, from the container's
  identity endpoint. The agent identities of the entry share it, as they share a GitHub App installation: the access
  of the managed identity at the upstream is the outer limit, and the rules of each owner (tools and argument filters)
  make it smaller.
- For upstreams that accept Entra principals but not an agent identity. Azure DevOps cannot add an Entra agent identity
  as a user of an organization (`VS403283`), so its token for an agent identity is refused; the preset uses this kind.
- The identity must be assigned to the container app: the deploy flag `--upstream-identities` (Bicep
  `upstreamIdentityIds`). An identity that is not assigned gives `credential_missing` with the reason.
- The upstream shows the managed identity as the actor; switchboard's audit records the agent identity.

### 2.3 Service tokens for an agent identity

Most upstreams will not take an Entra token at all: they want an API key, a personal access token of a service
account, an OAuth sign-in, or a GitHub App. Only `entra` upstreams use the caller's token; for every other kind,
switchboard **does** hold the credential, bound to the owner, the same way it holds a person's connection:

1. The caller proves who it is: Sand's relay with `x-sand-principal: agent:<name>`, or the agent identity's own Entra
   token on the direct interface (its object ID gives `agent:<name>` through the agent identity list).
2. Switchboard picks the `credentials` entry whose `owners` matches that owner.
3. The entry's secret goes to the upstream:
   - `per-user`: a token an admin set for `agent:<name>` (sealed, by owner, like a person's);
   - `oauth`: a connection an admin made for `agent:<name>`, by signing in once as the upstream's service account in
     the admin area (stored and refreshed like a person's);
   - `static`: one token for all matching agents;
   - `github-app`: an installation token;
   - `managed-identity`: a token of a managed identity of switchboard.

The secret never reaches the agent; only switchboard and the upstream see it. Setting a service token for an agent
identity is an admin action (section 5), never the agent's own.

## 3. Agents are read-mostly

The policy already matches the `owner` attribute; it gets owner patterns (`"owner": "agent:*"`) like `credentials`.
A rule also gets an optional `denyTools`:

```json
"rules": [
  { "match": { "owner": "user:*" }, "upstreams": ["github", "ado", "jira"], "maxTier": "write" },
  { "match": { "owner": "agent:*" }, "upstreams": ["github", "ado", "jira"], "maxTier": "write",
    "denyTools": ["github__merge_pull_request", "github__create_pull_request_review", "github__run_workflow", "ado__run_pipeline", "ado__approve_*"] }
]
```

- The tier system stays the base: an agent rule with `maxTier: "write"` already shuts out every `destructive` tool
  (deletes, and every tool with no annotation).
- The preset decides the tier of each known tool, so the defaults are right with no admin work: pull request create
  and comment are `write`; merge, approve and delete are `destructive`; a pipeline or workflow run is `destructive`.
- `denyTools` is for a `write` tool that a person may use and an agent may not. Patterns with `*` as in `owners`.
- Which rule opened a tool is already in the explorer's "why" (and the admin simulator).

The default for a new agent identity, from the presets: read tools, plus create pull request and comment, nothing
else. An admin can open more for one agent identity with a rule for its exact owner.

## 4. Presets

A preset is data in the repository (`presets/<name>.json`): the URL template, the credential entries with the
fields the admin fills in, and the tiers of the known tools. The admin area (milestone 3) shows "Add GitHub", asks
for the missing fields, checks the connection, and saves an ordinary upstream. A preset is never required: every
field can be set by hand, and the gateway only sees the result. A wrong tier in a preset is fixed by a change of
data, and an upstream that adds a tool gets the annotation rule (`toolTier`) until the preset knows it.

| Preset | URL | People | Agent identities | Notes |
| --- | --- | --- | --- | --- |
| `github` | `https://api.githubcopilot.com/mcp/` | `oauth` (a GitHub OAuth app or a GitHub App's user sign-in) | `github-app` | The server can also be narrowed with toolset paths (`/mcp/x/repos`) in the URL. Switchboard sends no toolset or read-only header: the tiers, `denyTools` and the argument filters limit agent owners. |
| `azure-devops` | `https://mcp.dev.azure.com/<organization>` | `entra` (connect once; OBO on the direct interface) | `managed-identity` (optional; Azure DevOps cannot add an agent identity) | The remote server is GA (August 2026). The resource is the Azure DevOps MCP application (`2a72489c-…`). Give switchboard's app granular delegated scopes (for example `repos.write`, `wit.write`, `pipelines.read`), never the legacy `Ado.Mcp.Tools`, which overrides them. The scopes do not limit the managed identity: the server accepts its app-only token (checked 2026-12-03, not documented by Microsoft), and only the rules and its Azure DevOps groups limit it. |
| `azure-devops-local` | `http://127.0.0.1:8090/mcp/<organization>` (the sidecar) | `entra` for Azure DevOps (`499b84ac-…`), delegated `user_impersonation` only | `managed-identity` for Azure DevOps (optional) | The Azure DevOps MCP server (the original package behind the [MCP adapter](adapter.md), one process for each token) as a sidecar of switchboard's container app. For a tenant that cannot enable the remote server's enterprise app. `user_impersonation` has no tool scopes: a person has all of their own Azure DevOps rights, and only the rules limit the tools. Have one Azure DevOps upstream, this one or `azure-devops`, named `ado`: the admin area warns about two (`azure_devops_twice`). |
| `atlassian` | `https://mcp.atlassian.com/v2/mcp` | `oauth` (OAuth 2.1; switchboard registers as a client) | `per-user` set by an admin: an API token of an Atlassian service account | Jira and Confluence. |
| `custom` | any Streamable HTTP URL | any kind | any kind | Everything else. |

To check during the build: the exact URLs, the auth each server accepts today (they move fast), and the tool names
for the tiers. The preset is the only place that knows them. The three presets are marked `preview` (in the file and
in the admin area) until their tool names are checked against the live servers; take the mark off a preset then.

**Setup steps.** Each preset has `setup`: the steps to prepare the other side (an OAuth app, a GitHub App, an Entra
app registration, an Atlassian service account), with links to the official docs. The admin area shows them next to
the fields, with your own address. The same steps are in [docs/presets](presets/), generated by
`bun scripts/preset-docs.ts` (a test fails when they are stale):

- [GitHub](presets/github.md)
- [Azure DevOps](presets/azure-devops.md)
- [Azure DevOps (sidecar)](presets/azure-devops-local.md)
- [Atlassian](presets/atlassian.md)

**Secret and key fields.** A `secret` field is a password input: the admin area stores the value as the managed
secret `<upstream>-<field key in kebab case>` and puts that name in the upstream (`clientSecretName`). A `key` field
takes a `.pem` file, pasted PEM, or the URL of a key already in switchboard's vault: the admin area imports the PEM as
the key `<upstream>-<field key in kebab case>` and puts its URL in the upstream (`keyUrl`). When an upstream is
edited, an empty input keeps the current secret or key.

**Custom servers.** Any server that speaks MCP over Streamable HTTP works with no preset. A server that speaks only
the old HTTP+SSE transport needs the SDK's SSE client as a fallback (a small change in `upstream.ts`). A stdio server
runs in the sandbox (sand's `command` entries), or behind the [MCP adapter](adapter.md): as a sidecar of switchboard
(`azure-devops-local`) or in an MCP host ([mcp-hosts.md](mcp-hosts.md)).

**OAuth with discovery.** Many hosted servers (Atlassian, and the MCP authorization spec in general) publish their
authorization server (RFC 9728, RFC 8414) and accept dynamic client registration (RFC 7591). An `oauth` entry can
then be `{ "kind": "oauth", "discover": true }`: switchboard finds the URLs and registers itself once, and keeps the
client ID in the database. The explicit fields stay for servers without discovery (GitHub).

## 5. Who sets what

| What | Who | Where |
| --- | --- | --- |
| Upstreams, credentials entries, rules, presets | an admin (`Switchboard.Admin`) | admin area and `/api/admin/*` (milestone 3); the seed file before that |
| A person's own `oauth` / `entra` / `per-user` connection | the person | explorer, `/api/me` |
| An agent identity's `per-user` token or `oauth` connection (a service account) | an admin (`Switchboard.Admin`; a sponsor cannot, see section 7) | admin area ("connect as agent:<name>"), `/api/admin/owners/<owner>/connections` |
| The agent identity's token for an `entra` upstream | the caller that holds the identity (sand's relay) | `x-switchboard-upstream-token` |
| GitHub App key | an admin (`Switchboard.Admin`) | `KeyStore`, through `/api/admin/keys` (the `.pem` is imported into switchboard's Key Vault); `keyUrl` |
| Admin-managed secret | an admin (`Switchboard.Admin`) | `SecretStore`, through `/api/admin/secrets`; values are never returned |
| Delete the connections of every owner for one upstream (the kill switch) | an admin (`Switchboard.Admin`) | admin area ("Delete all connections" on the upstream), `DELETE /api/admin/upstreams/<name>/connections`. Switchboard does not revoke the tokens at the upstream: do that at the upstream too |

## 6. What changes in the code

- `config.ts`: `credentials` (list with `owners`), the kinds `entra` and `github-app`, owner patterns in rule
  matches, `denyTools`, and named managed-secret references.
- `credentials.ts`: pick the entry for the owner; `AccessTokens` gets the new kinds (Entra OBO and connected
  refresh tokens; the caller's `x-switchboard-upstream-token` for agents, checked; GitHub App installation tokens
  with a cache).
- `oauth.ts`: Entra as a provider for the `entra` connect; discovery and dynamic registration (`discover`).
- `policy.ts`: patterns, `denyTools`, and the reason of a deny in `explainGrants`.
- `api.ts`, `web/`: connections show the kind for the person; the admin area (milestone 3) adds presets.
- `auth.ts`: an adapter for an agent identity's own app token on the direct interface (its object ID maps to
  `agent:<name>` through a list of agent identities that the deploy passes, the same JSON as Sand's identities).
- Sand: `tokenResources` on a gateway entry; the relay adds `x-switchboard-upstream-token` for an agent sandbox.
- Deploy: switchboard's own Key Vault; its identity has Key Vault Secrets Officer and Key Vault Crypto Officer on that vault only.

## 7. Open questions

1. **Agent identity tokens (decided: the caller sends them).** The alternative was that switchboard gets them
   itself, with its identity as a second federated credential on each blueprint and its own copy of the list of agent
   identities. It would save the extra header, but switchboard would hold a credential for every agent identity.
2. **Who may set an agent identity's service token:** admins only, or also the sponsor of the agent identity.
3. **A person in an agent sandbox:** the owner decides (the agent's connections), as sand 3.4 says. An agent
   sandbox never falls back to the person's account. Confirm this is the wanted rule.
