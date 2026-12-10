# The MCP adapter

Many MCP servers use only stdio: the client starts the server as a process and sends JSON-RPC on its stdin. Switchboard
calls upstreams over HTTP. The adapter (`src/adapter/`) is a small HTTP server that starts stdio MCP servers and gives
them a Streamable HTTP endpoint. It is the same for each server: a spec (JSON) tells it how to start the server.

The adapter has no dependencies. It runs with Node's type stripping (Node 22.18 or later) in the image of the server:

```sh
MCP_ADAPTER_SPEC_FILE=/etc/mcp-adapter/spec.json node /opt/mcp-adapter/main.ts
```

## One process for each credential

A stdio server gets its credential when it starts (an environment variable), and it keeps it. So the adapter starts one
process (a child) for each credential:

- The key of a child is the SHA-256 of the bearer token and the path parameters. Two requests use the same child only
  when they have the same token and the same parameters. Agents that use the same managed identity send the same token,
  so they share one child.
- A child with no request for `idleSeconds` stops. The next request starts a new one.
- When a token changes (a new token of the same subject: the `oid` or `sub` claim of a JWT), the adapter stops the
  child of the old token when it has no request. The adapter does not check the signature: the subject is used only to
  stop old children, never for access. The upstream checks the token.
- At `maxChildren` the adapter stops the child that was not used for the longest time and has no request. When all
  children have requests, the request gets the JSON-RPC error "try again later".
- When the adapter runs as root, child slot `n` runs as user `MCP_ADAPTER_UID_BASE + n` (default 20000). Each child
  gets a new, empty HOME folder (mode 700) and starts in it. Give the command and its files as absolute paths.
- A child gets only PATH, LANG, LC_ALL, TZ, NODE_EXTRA_CA_CERTS and SSL_CERT_FILE of the adapter's environment, plus the
  `env` of the spec. It never gets `MCP_ADAPTER_KEY`.

The adapter does not write a token to its log or to a file.

## The spec

```json
{
  "command": "node",
  "args": ["/opt/server/node_modules/@azure-devops/mcp/dist/index.js", "{{param.organization}}", "--authentication", "envvar"],
  "env": { "ADO_MCP_AUTH_TOKEN": "{{token}}" },
  "params": [{ "name": "organization", "pattern": "[A-Za-z0-9](?:[A-Za-z0-9-]{0,48}[A-Za-z0-9])?" }],
  "token": "required"
}
```

| Field | Default | Meaning |
| --- | --- | --- |
| `command` | | The program of the server. |
| `args` | `[]` | Its arguments. Templates: `{{param.<name>}}`. |
| `env` | `{}` | Its environment variables. Templates: `{{token}}`, `{{param.<name>}}`. |
| `params` | `[]` | The path parameters: `/mcp/<first>/<second>`. Each value must match the whole `pattern`. |
| `token` | `required` | `required`: each request must have `Authorization: Bearer <token>`. `none`: the adapter ignores the token. |
| `idleSeconds` | 600 | A child with no request for this time stops (10 to 86400). |
| `maxChildren` | 32 | The most children at one time (1 to 1000). |
| `startTimeoutSeconds` | 60 | The time for a child to answer `initialize`. |
| `requestTimeoutSeconds` | 120 | The time for a child to answer one request. |

The adapter refuses `{{token}}` in `args`: other users of the host can read the arguments of a process.

## Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `MCP_ADAPTER_SPEC` | | The spec as JSON. |
| `MCP_ADAPTER_SPEC_FILE` | `/etc/mcp-adapter/spec.json` | The spec file, when `MCP_ADAPTER_SPEC` is not set. |
| `MCP_HOST`, `MCP_PORT` | `127.0.0.1`, `8090` | The address of the HTTP server. |
| `MCP_ADAPTER_KEY` | | When set, each request must send it in the header `x-mcp-adapter-key`. Use it when the adapter is not on 127.0.0.1. |
| `MCP_ADAPTER_HOME` | `/tmp/mcp-adapter` | The folder of the HOME folders of the children. |
| `MCP_ADAPTER_UID_BASE` | `20000` | The user of child slot 0, when the adapter runs as root. |

## HTTP

- `POST /mcp/<params>`: stateless Streamable HTTP. The body is one JSON-RPC message or a batch; the answer is JSON
  (no event stream and no `Mcp-Session-Id`). A body of notifications only gets 202. The body can be 4 MB at most.
- `GET` and `DELETE` on `/mcp/...` get 405: there is no stream of server messages and no session.
- `GET /healthz`: `{"ok": true, "children": <number>}`.

The adapter sends `initialize` to a child one time, when the child starts, and gives that answer to each `initialize`
of a caller. It answers `ping` itself. It does not send the notifications of a caller to the child (also not
`notifications/cancelled`), and it drops the notifications of the child. When the child sends a request (sampling,
roots, elicitation), the adapter answers "method not found", because a stateless HTTP caller cannot answer it; `ping`
gets an empty answer.
