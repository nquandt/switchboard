# Switchboard design

Switchboard is an organization's central MCP server. Every agent and every engineer's harness connects to one MCP
endpoint. Behind it, switchboard joins the tools of many upstream MCP servers, keeps their credentials, applies one
policy and audits every call. It behaves the same on every interface.

It is a separate service. Sand, Orchestra and harnesses call it over HTTP; it imports no code of any of them.

## Goals

1. **Credentials stay out of the agent's reach** (Sand requirement MCP-3). The caller sends no token for an upstream.
   Switchboard adds the credential of the person on the way out.
2. **One endpoint for many servers.** Tools are named `<upstream>__<tool>` (for example `github__create_issue`).
   The `__` separator keeps names inside the `[A-Za-z0-9_-]{1,64}` rule that some clients have.
3. **The same on every interface.** The same endpoint, the same tools, the same policy and the same audit for an
   agent in sand, and an engineer's Claude Code or Cursor. Only the token check is per interface.
4. **One policy.** Rules match caller attributes and open upstreams up to a tier.
5. **Audit.** One record for each call, with the same shape on every interface. Never the arguments, the result or
   a credential.

## Interfaces

```text
agent in sand ──> sand relay ──┐  (Sand's app token + x-sand-* headers)
engineer's harness ────────────┴──> POST /mcp ──> adapter ──> Caller ──> gateway ──> upstream MCP servers
                                   (a person's token)                     policy, credentials, audit
```

Every interface calls `POST /mcp` (or `POST /mcp/<profile>`). Switchboard reads the token's claims and picks the
adapter; the adapter verifies the token and builds the `Caller`:

| Field | Meaning |
| --- | --- |
| `owner` | Whose connections the call uses: an opaque principal `<kind>:<id>`. A person is `user:<object ID>` on every interface; a sand call has the sandbox owner from `x-sand-principal` (`agent:<identity>` for an agent sandbox). Switchboard never reads the kind: stored credentials, upstream sessions and the `owner` attribute use the whole string. |
| `userId` | The Entra object ID of the person behind the call, for the audit and the history. Null for an agent sandbox that no person started. |
| `interface` | `sand` or `direct`. |
| `attributes` | Facts the policy can match, set only by the adapter after its token check: `interface`, `owner`; for sand `sand.sandbox`, `sand.session` and `label.<key>` for each session label; `via: web` for a call from the explorer. |
| `profile` | From `/mcp/<profile>`. The caller picks it, so it can only narrow (see Policy). |

Everything after the adapter (`gateway.ts`, `policy.ts`, `upstream.ts`, `credentials.ts`, `audit.ts`) does not know
which interface called. A new interface is one new adapter in `auth.ts`.

### Sand

Sand already has a service relay (sand `docs/service-callers.md`, "Relay"). A sandbox calls
`<control>/relay/<name>/mcp`; Sand forwards the call to `<relay.url>/mcp` with a token of its own managed identity
and the headers `x-sand-principal` (the sandbox owner, sand `docs/mcp-design.md` 3.4), `x-sand-user` (the person who
started it, absent for an agent with no person), `x-sand-sandbox`, `x-sand-session`, `x-sand-labels`,
`x-sand-profile` (the profile that Sand fixed for the session, when it has one) and `x-sand-request-id`. A Sand that
sends no `x-sand-principal` gives the owner `user:<x-sand-user>`. With `x-sand-profile` and no profile in the path,
the header is the caller's profile; with another profile in the path (`/mcp/<profile>`) the request is refused with
403 and `reason: "profile_mismatch"`, and the audit has a `request.denied` record; a value that is not a profile name
is 401. Only the sand adapter reads it. With
`"mcp": true`, Sand writes that URL into the harness settings of the sandbox. No token goes into the sandbox.

Since Sand 0.19.0, switchboard is a gateway of Sand (`SAND_GATEWAYS`, from the `gateway` object of Sand's deploy
profile): `{ "url": "https://<switchboard>", "auth": { "kind": "entra", "audience": "api://<switchboard API app>" } }`,
so the relay calls `https://<switchboard>/mcp`, the same endpoint as every other interface. (Before, it was a relay
entry in `SAND_SERVICES`.) The sand adapter accepts an app token of
Sand's managed identity (tenant, `azp`, `idtyp=app`) with the app role `Switchboard.Relay`, and only then trusts the
`x-sand-*` headers. No sand plugin is needed.

**Gateway, not a service relay.** A plain service relay opens only for the service that made the sandbox (`via`). A
gateway (before Sand 0.19.0: a *platform relay*, `"platform": true`, Sand 0.11.0) opens for every sandbox with
the credentials outside, whoever made the sandbox, and Sand writes it into the harness settings of every such sandbox. A sandbox with no
chat session gets no `x-sand-session` and empty labels.

### Direct (an engineer's own harness)

An engineer adds one remote MCP server:

```sh
claude mcp add --transport http switchboard https://<switchboard>/mcp
```

or `{ "mcpServers": { "switchboard": { "type": "http", "url": "https://<switchboard>/mcp" } } }` in a harness that
reads JSON. The first call gets 401 with
`WWW-Authenticate: Bearer resource_metadata="https://<switchboard>/.well-known/oauth-protected-resource"`. That
document (RFC 9728) names the Entra tenant and the scope `api://<switchboard API app>/Switchboard.Use`, so a harness
that follows MCP authorization can sign the person in by itself. The direct adapter accepts a delegated Entra token
for switchboard with that scope and takes the person from `oid`.

Entra has no dynamic client registration, which MCP sign-in often uses. Switchboard will publish one public client
ID for harnesses that accept a fixed client ID. For a harness that does not, a small CLI is the fallback:
`switchboard login` (device code, once) and `switchboard connect`, a local stdio MCP server that forwards to
`/mcp` with the person's token. Every harness can start a stdio server. (Next, below.)

The direct interface gives the engineer the same tools and the same upstream credentials as an agent. The only
difference is where switchboard's own token lives: on the engineer's computer, as for any personal sign-in. It opens
only what the policy gives that person.

### Orchestra (later)

Orchestra becomes an upstream of switchboard. Its tools show up as `orchestra__*` next to GitHub and others, and a
sandbox needs one MCP server instead of two. Switchboard then passes the caller facts on to Orchestra with its own
token and `x-switchboard-*` headers (`callerHeaders` on the upstream), the same pattern as Sand's relay.

Orchestra does not call switchboard. Its lead sessions are Sand sessions, so they come through Sand's relay like any
other agent. There is no `service:` owner kind and no third adapter (platform `docs/adr/0005-one-bot-for-each-team.md`).
A service that needs another service calls it directly, with its own managed identity.

## Policy

A rule is `{ match, upstreams, maxTier }`. A caller gets the union of the rules whose `match` attributes it has
(exact match; `{}` matches everyone). No rule: no tools. For example:

```json
{ "match": {}, "upstreams": ["docs"], "maxTier": "read" }
{ "match": { "interface": "direct" }, "upstreams": ["github"], "maxTier": "read" }
{ "match": { "interface": "sand", "label.orchestra.kind": "lead" }, "upstreams": ["orchestra", "github"], "maxTier": "write" }
```

A profile (`/mcp/<profile>`, defined under `profiles`) then narrows the grants to some upstreams or a lower tier. The
caller picks the profile, so a profile never adds anything, and an unknown profile grants nothing.

The tier of a tool:

| Source | Tier |
| --- | --- |
| `tiers` in the upstream configuration | as configured |
| `annotations.readOnlyHint: true` | `read` |
| `annotations.destructiveHint: false` | `write` |
| anything else | `destructive` (the MCP default for `destructiveHint` is true) |

A tool is visible and callable when its tier is at most the grant of its upstream. An upstream can also list its
allowed tools (`tools`).

A rule can also have `denyTools` (tools it does not open) and `arguments`: argument filters that allow or block values
of one argument of some tools, such as the GitHub owners and repositories of an agent identity. Both limit that rule
only, since a caller gets the union of its rules. A call passes when one rule that opens the tool at its tier passes
all of its own filters (`src/policy.ts`, `argumentDenial`). A value that the filter cannot check (an object) is refused.
A tool with filters has "Limits for you" in its description, with the allow lists. [docs/rules.md](rules.md) has the
whole reference, made from the schema.

## Credentials

| Kind | Source |
| --- | --- |
| `none` | no credential |
| `static` | one secret for everyone, from an environment variable or the managed secret store |
| `per-user` | a secret the owner sets (an API key, a personal access token), from the credential store, by owner and upstream |
| `oauth` | the owner's OAuth account of the upstream: connected once in the browser, tokens refreshed by switchboard |

An upstream with no credential for the owner is left out of `tools/list`, and a call gets the tool error
`credential_missing`. A team agent sandbox (`agent:<identity>`) uses the connections of the agent, not of the person
who started it, so a shared agent works the same for everyone. A person manages `user:<their ID>` through
`/api/me`; the connections of other owners are set by an admin (milestone 3).

**OAuth connect** (`src/oauth.ts`). Switchboard is the OAuth client of the upstream, with the authorization code flow
and PKCE. The explorer asks `POST /api/me/connections/<upstream>/connect` for the authorization URL; switchboard
keeps a single-use state (10 minutes) that names the owner, and binds it to the browser: the answer sets a random
nonce in an HttpOnly, SameSite=Lax cookie (`__Host-` and Secure over HTTPS, one for each state), and the state keeps
only its SHA-256 hash. The upstream redirects to `<switchboard>/connect/callback`; the callback has no sign-in (the
web app signs in with a bearer token, which a redirect does not carry), so it refuses a state whose cookie is missing
or wrong before it trades the code. Then switchboard trades the code for tokens and stores them sealed. The redirect
URI comes from `SWITCHBOARD_PUBLIC_URL`, never from the request's headers; a discovered client (`discover: true`)
registers again only when its stored redirect URI is not that one. Each call gets the
access token; one that ends within a minute is refreshed first (one refresh at a time per owner and upstream), and
a refresh the upstream refuses removes the connection. An admin can delete the connections of every owner for one
upstream at once (the kill switch, below); a refresh that runs at that time does not store its new tokens. The configuration names the URLs, the client ID and the scopes.
A confidential client can name its secret in `SecretStore` with `clientSecretName`, or keep using `clientSecretEnv` for
an environment variable:

```json
{ "name": "github", "url": "https://api.githubcopilot.com/mcp/",
  "credential": { "kind": "oauth", "authorizationUrl": "https://github.com/login/oauth/authorize",
    "tokenUrl": "https://github.com/login/oauth/access_token", "clientId": "<OAuth app client ID>",
    "clientSecretName": "github-oauth-secret", "scopes": ["repo", "read:org"] } }
```

The upstream's OAuth app must allow the redirect URI `https://<switchboard>/connect/callback`.

Per-user credentials are stored in SQLite, sealed with AES-256-GCM. The key (`SWITCHBOARD_SEAL_KEY`) is not in the
database; in Azure it is a Key Vault secret reference of the container app, so the Blob Storage replica holds no
usable secret. The associated data is the person and the upstream, so a sealed value cannot be moved to another row.
A person sets, lists and removes their credentials with `/api/me/connections`; the secret is never returned. A
change drops the cached tool list and the upstream session of that person.

## Protocol

Both edges use the official MCP TypeScript SDK (`@modelcontextprotocol/sdk`). Switchboard is a proxy: it must speak
MCP correctly toward every harness and toward every upstream it does not control, and the spec changes several
times a year. The SDK carries the protocol (version negotiation, transports, sessions, types); switchboard owns only
the adapters, the policy, the credentials, the audit and the routing. A spec change is then an SDK upgrade that the
tests check, not a rewrite. The tests run the gateway against an upstream built with the same SDK, and an SDK
client against the gateway.

The endpoint (the same for every interface) is the SDK's `Server` with the Web Standard Streamable HTTP transport in
stateless mode: JSON answers, no MCP session, one server object for each request. Any replica, also one that just
woke up, can serve any request. A gateway error is a tool result with
`isError: true` and `structuredContent: { code, message }`; codes are `unknown_tool`, `denied`,
`credential_missing`, `upstream_error` and `invalid_arguments`.

A `denied` error says why, so that the agent can stop, change its plan or ask the person, and does not try the same
work with another tool. `structuredContent` has `reason`, `tool` and `tier`; the message says the same in words and
ends with that hint. The reasons are `no_rule` (no rule opens the upstream for the caller), `grant_expired` (a rule
opened the upstream, the tool, its tier or the arguments, but its `expires` time is past), `profile_narrowed` (the
profile leaves out the upstream or caps the tier), `tool_not_listed` (the upstream's `tools` leave it out),
`tool_denied` (`denyTools` of every rule that opens the upstream), `tier_too_high`, and for the argument filters
`argument_missing`, `argument_not_allowed` and `argument_denied` (with `argument`). The message names no rule and
no other caller. The audit record keeps the reason and, for `tool_denied`, the rules in `detail`; a person's history
shows only the reason.

A `credential_missing` error has `upstream`, and tells where the connection is made, so that the agent can give the
link to the person (`src/gateway.ts` `connectLink`). The link starts with the public address (`SWITCHBOARD_PUBLIC_URL`;
in the development mode, the address of the request):

- The owner is the person of the call (`user:<their ID>`) and the credential is `per-user`, `oauth` or `entra`:
  `connectBy: "user"` and `connectUrl: <switchboard>/app/#/connections`. The message tells the agent to ask the
  person to connect the upstream there and then call again.
- The owner is an agent identity or a service owner and the credential is `per-user` or `oauth`: `connectBy: "admin"`
  and `connectUrl: <switchboard>/app/#/admin/agents/<owner>`. Only an admin can connect it; the message says so.
- Any other credential (`static`, `github-app`, `managed-identity`, an agent's `entra` token, no entry for the
  owner): no link. A connection does not fix it; the message keeps its reason.

Sand's relay sends the tool result to the agent as it is: the agent gets the same text and `structuredContent`.

**Toolbox** (`src/toolbox.ts`, as the toolbox of Azure AI Foundry with tool search). `tools/list` does not give every
tool, because many upstreams fill the context of the model. It gives:

- the tools that the `load` patterns of the address name: `POST /mcp?load=github__get_me,github__*pull_request*`. A
  pattern is a full tool name, and `*` matches any text. The patterns are comma separated, and `load` can repeat.
  Sand writes them from the `tools` of the MCP entry (a catalog entry, a profile, or the repository file).
- `tool_search(query, limit)`: finds the allowed tools by name (a word counts 3) and description (a word counts 1).
  The result has the name, the description, the input schema and the tier of each tool, as text and as
  `structuredContent.tools`. The limit is 1 to 50 (default 10).
- `call_tool(name, arguments)`: calls a tool that `tool_search` found.

With no `load`, the list has only the two meta-tools. A `tools/call` of an allowed tool works also when the tool is
not in the list, for a harness that knows the name. There is no setting that loads all tools; `load=*` does that, and
we do not recommend it. The rules decide first: a pattern never gives a tool that the rules refuse, and every call,
also through `call_tool`, has the same rules and audit. Tiers in the toolbox come later.

Toward the upstream, switchboard is the SDK's `Client` with the Streamable HTTP client transport. It accepts JSON or
SSE answers, keeps one connected client (one MCP session) for each person and upstream, opens a new one when the
person's credential changes, and opens a new one once when the upstream drops the session. The tool list of
each person and upstream is cached for 60 seconds. An upstream with `callerHeaders` gets the caller facts as
`x-switchboard-*` headers (the owner, the person, the interface, the profile), with one session and one cached tool
list for each owner and set of facts ([mcp-credentials.md](mcp-credentials.md), "Caller facts"). The upstream must
trust these headers only from switchboard. A listing waits at most 10 s for one upstream: a slower upstream is
left out of that answer (and logged), and its listing goes on and fills the cache. An upstream with an MCP host keeps
its last tool list in the database and answers tools/list from it at once, while the caller's host resumes in the
background ([mcp-hosts.md](mcp-hosts.md)).

## Stack

Bun and TypeScript, zod and jose, like Sand and Orchestra, and the official MCP SDK (see Protocol). The SDK version is
pinned by `bun.lock`; Dependabot proposes upgrades, and CI runs the end-to-end tests on each one. The web app is React and Vite, served by the service under `/app/`.

**Hosting: scale to zero, no database server.** The same pattern as Orchestra's default deploy:

- Azure Container Apps, consumption plan, `minReplicas: 0`, `maxReplicas: 1`. The service sleeps with no requests.
- One embedded SQLite file (`bun:sqlite`) on the container's own disk (EmptyDir), kept in Blob Storage by
  Litestream. A woken replica restores the file before it serves; a deploy hands the single writer role from the
  old revision to the new one with a blob lease (copy `@orchestra/handoff`, as Orchestra copied it from Sand). A
  crash loses at most the last sync interval (default 1 s).
- The SQLite file holds the configuration (upstreams, rules, profiles, tier overrides, with a change log), the
  per-user credentials, the audit (with a retention period), the OAuth connect states and the MCP hosts.
  - Per-user credentials and local managed secrets are encrypted in SQLite with AES-256-GCM. The key (`SWITCHBOARD_SEAL_KEY`)
    is not in the database; in Azure it is a Key Vault secret reference of the container app.
  - Switchboard always has its own Key Vault. It holds the seal key, the static
    secrets of the deploy, and the secrets and keys that admins manage (GitHub App keys). The identity has Key Vault
    Secrets Officer and Key Vault Crypto Officer on that vault only. Names: docs/deploy.md.
  - Locally, with no vault, admin-managed secrets are sealed in SQLite, and there are no managed keys.
  - Static upstream secrets can use environment variables from Key Vault or names in the managed secret store.

**The second store: sqliteless.** With `SWITCHBOARD_DB_URL` and `SWITCHBOARD_DB_TOKEN`, switchboard keeps the same
tables in a sqliteless database over Hrana (platform ADR 0017; `src/db-libsql.ts`, `@libsql/client/web`). Then
there is no file, no Litestream and no writer handoff: the database service keeps the data, and the deploy gives the
app no disk. The URL together with `SWITCHBOARD_DB` or `SWITCHBOARD_REPLICA_ACCOUNT` is refused at the start. Both
stores have one async interface (`src/db.ts`, `Db`: `all`, `get`, `run`, `batch`): no interactive transaction, so a
change is one statement (an upsert, `INSERT ... SELECT ... WHERE`, `DELETE ... RETURNING`) or one batch, one round
trip to a remote database. The migrations run at the start in one batch, as for the file. A database that is not
there for a moment (a restart of sqliteless, a reset connection, a 502/503/504 of its gateway) is an
`UnavailableError`: the request gets 503 with `Retry-After`. The writes of one process go one at a time (a lock in
the process); the store still assumes one replica (`maxReplicas: 1`), as the file store.

Costs at rest are storage and Key Vault operations only. The price of scale to zero is a cold start: the first call
after a sleep waits for the container and the restore of the SQLite file (seconds). Sand's relay waits up to 60 s,
and harnesses retry MCP connections, so this is acceptable for now; `minReplicas: 1` removes it later.

## Web app (explorer and admin)

One web app, served by switchboard under `/app/` (as Orchestra serves `orchestra-web`), with the same Entra sign-in
as the direct interface. Two areas:

**Explorer (every person).**

- The tools this person can use, by upstream: description, input and output schema, tier, and the rule that opens
  each one ("why can I see this").
- Try a tool: a form from its input schema, and the result. A call from the explorer is the person's own direct
  caller with `via: web`, through the same gateway path as any other call, so it sees what the person's harness
  sees, with the same credentials and the same audit (`/api/me/tools/call`). A
  write or destructive tool asks for a confirmation first.
- Connections: connect, reconnect and disconnect the person's own upstream accounts (the OAuth connect flow of
  `per-user` credentials needs a page anyway).
- Setup: the address and the snippet for Claude Code, Cursor and other harnesses, with the profiles the person can
  use.
- The person's own call history.

**Admin (app role `Switchboard.Admin`).**

- Upstreams: add, edit and disable; test the connection; see the tool list and health of each.
- The kill switch of an upstream (`DELETE /api/admin/upstreams/<name>/connections`, the button "Delete all
  connections" on the upstream): it deletes the stored connection of every owner for that upstream (tokens, API keys,
  OAuth tokens) and the connects that started and did not come back. Each owner must connect again. Use it when an
  upstream or its OAuth app is compromised. Switchboard does not call the upstream to revoke the tokens: revoke them
  at the upstream too (for example, revoke the OAuth app's tokens or rotate its client secret). A connect whose code
  exchange runs at that moment can still store its tokens; do the kill switch again after you change the OAuth app.
  It also works for an upstream that is no longer in the configuration (connections that stayed after its removal).
- Rules and profiles, with a simulator: pick a person and attributes (or a sand session) and see the tools they get,
  or test one call with its arguments (`POST /api/admin/simulate/call`). The rule editor is a form (JSON is the second
  way) with templates and the help of each field from the schema (`GET /api/admin/schema`). Each change is checked
  (`POST /api/admin/config/check`, `src/lint.ts`): warnings of meaning, such as a pattern that matches no tool, and a
  preview of what changes for the known callers before the save. `parseConfig` also refuses argument-filter bypasses.
- Tool tiers: the tier of each tool and its source (configuration or annotations), and overrides.
- Audit: search by person, interface, upstream, tool and outcome. The admin writes of credentials and configuration
  are in the same audit, with the admin as `owner`, the kind as `upstream` and the target as `tool`, and never a
  value. The events:

  | Event | `upstream` | `tool` | `attributes` |
  | --- | --- | --- | --- |
  | `tool.call` | the upstream | the tool | the caller attributes |
  | `request.denied` (a request refused after the token check, before any tool; `outcome` `denied`, `detail.reason` such as `profile_mismatch` with `sandProfile`) | empty | empty | the caller attributes |
  | `admin.secret.put`, `admin.secret.delete` | `secrets` | the secret name | |
  | `admin.key.put`, `admin.key.delete` | `keys` | the key name | `thumbprint` (put) |
  | `admin.credential.put`, `admin.credential.delete` | `credentials` | the agent or service owner | `target` (the owner), `upstream` |
  | `admin.credential.connect` (the start of a sign-in for the owner; only the admin's browser can finish it) | `credentials` | the agent or service owner | `target` (the owner), `upstream` |
  | `admin.credential.delete_all` (the kill switch: every connection of the upstream is deleted) | `credentials` | the upstream | `upstream`, `count` (the number of connections deleted) |
  | `admin.config.save` | `config` | the new version id | `version`, `basedOn` (when given), `change` (`config`, `upstream.put`, `upstream.delete`), `target` (the upstream of an upstream change) |

  A failure of the audit does not fail the admin request; it is logged.
- Managed secrets: set and rotate in the admin area. Values are never returned.
- The history of configuration changes, with who changed what.

**What it needs in the service.** The configuration moves from the JSON file to the database (the file stays as the
seed and for development), each change is recorded, and the service reloads it without a restart. An admin API under
`/api/admin/*` and a person API under `/api/me/*` (tools with their reason, connections, history). A policy
"explain" function that returns the rule behind each grant, used by both areas.

**Stack.** React, Vite and Tailwind, the same as sand-web and orchestra-web, in `web/`; the sign-in is the
authorization code flow with PKCE and no MSAL, as Orchestra's. `GET /api/config` gives the public sign-in settings. A generic MCP inspector also works against `/mcp`
with a person's token, since the endpoint is standard MCP, but it cannot show the policy, the connections or the
audit.

## Next

Done in milestone 1: the SQLite store (configuration versions, sealed per-user credentials, audit with retention),
the person API `/api/me/connections`, Sand's platform relay (Sand 0.11.0), and the image and deploy
(docs/deploy.md).

Done in milestone 2: owners (`x-sand-principal`), OAuth connect, the person API (tools with their reason, a tool
call, the history) and the explorer web app (`web/`, under `/app/`, signed in with Entra like Orchestra's web app).

Done in milestone 3 (docs/mcp-credentials.md): credentials by owner, the `entra` and `github-app` kinds, OAuth
discovery with client registration, agent identities (their own sign-in, read-mostly rules with `denyTools`), presets
for GitHub, Azure DevOps and Atlassian, the admin API (configuration versions served with no restart, the simulator,
the audit search, the credentials of agent identities) and the admin area of the web app.

1. **Direct sign-in:** the public client ID for harnesses, and the `switchboard login` / `switchboard connect` CLI.
2. **Write receipts:** idempotency for write and destructive tools with a client ID, like Orchestra's receipts.
3. **Approval for destructive tools:** hold the call and ask the person (through Sand's session requests on the sand
   interface, by an MCP elicitation on the direct one).
4. **Resources and prompts** of upstreams, if a harness needs them.
