# MCP hosts in sandboxes (decision record)

Status: **in use** (started 2026-12-03). This file is the record of the decision, the plan and what the tests found.

## Decision

Switchboard runs self-hosted MCP servers (for example the Azure DevOps server behind the [adapter](adapter.md)) in
**Azure Container Apps sandboxes, one sandbox for each identity** (owner of the call: `user:<oid>` or
`agent:<id>`). Switchboard reaches each sandbox over an **iroh tunnel**. The sandbox calls out; it has no ingress.
The bearer token of the caller goes with each request through the tunnel, as with the sidecar today.

The sidecar (`azureDevOpsSidecar`) stays as the simple option.

## Context

- The sidecar runs one stdio child for each credential in one container (a Linux user for each child). That
  boundary is good against mistakes, not against a malicious server, and the sidecar has a fixed size (6 children).
- An ACA sandbox is a microVM with its own kernel. It costs the same per second as the Consumption plan, it scales
  to zero (suspend), and it resumes in about 2 s. So one sandbox for each identity costs about the same as a shared
  app and gives a much stronger boundary.
- A sandbox has no simple private ingress. An outbound iroh connection avoids the question, and it is the transport
  that Sand already chose for its local agent.

## Spike results (2026-12-03, a spike sandbox group in Sand's resource group)

- The disk image builds from a Dockerfile directly: `aca sandboxgroup disk create --source <dir>` (27 s, no ACR).
  The image `CMD` runs when the sandbox starts.
- The sandbox group needs **no managed identity**. With one, any code in the sandbox can get a token for it
  (`IDENTITY_ENDPOINT`, `IDENTITY_HEADER`). Without one, the endpoint answers 401.
- The egress proxy of the sandbox reads TLS by default (issuer "ADC Egress Proxy Intermediate CA"), so iroh cannot
  reach its relays. Set `--traffic-inspection None` on the sandbox. UDP (QUIC) works.
- Size 250m / 512Mi is enough for the adapter and one Azure DevOps child.
- Auto-suspend works while the tunnel is open: the keepalives do not keep the sandbox running.
- Traffic on the tunnel does **not** wake a stopped sandbox: switchboard must call resume (about 1.7-2.3 s).
- Suspend mode `Disk` (no memory snapshot): the processes start again on resume, so no token is stored. Keep the iroh
  key on the sandbox disk, so the endpoint ID stays the same. First call after resume: 2.4 s (a new child); then
  0.4-0.9 s.

## Design

### Parts

1. **`mcp-tunnel`** (Rust, iroh 1.0, in `tunnel/`): one binary with two commands.
   - `mcp-tunnel host` runs in the sandbox, next to the adapter. It keeps its iroh secret key in
     `/var/lib/mcp-host/key` (made on the first start). It waits until the adapter answers (`GET /healthz`, at most
     120 s), then it connects to the gateway (`GATEWAY_ID`) and says hello
     with its name (`HOST_NAME`) and, the first time, the one-time join token (`JOIN_TOKEN`). Then it accepts a
     bidirectional stream for each request from the gateway and pipes it to `127.0.0.1:8090` (the adapter). It
     accepts streams only on its own connection to the gateway. It reconnects with a backoff when the connection
     drops (for example after a resume).
   - `mcp-tunnel gateway` runs next to switchboard (a sidecar container, or a process on the development computer).
     It has a stable iroh key. It accepts host connections; for each hello it asks switchboard
     (`POST http://127.0.0.1:<control>/internal/hosts/hello`) whether the host may connect. It serves HTTP on
     `127.0.0.1:8092`: `/h/<name>/<path>` goes to the host `<name>` over a new stream (HTTP/1.1, one request for each
     stream). When the host is not connected, it answers 503 with `x-mcp-host: offline` at once.
     `GET /hosts/<name>` tells whether a host is connected.
2. **Switchboard** (TypeScript):
   - An upstream can have `host: { kind: "sandbox", ... }`. The upstream URL then names the path in the sandbox, for
     example `http://mcp-host/mcp/<organization>`. Switchboard sends the request to the gateway as
     `/h/<host name>/mcp/<organization>`.
   - Host name: a hash of the upstream name and the owner. One sandbox for each owner and upstream.
   - Switchboard creates the sandbox on the first call of an owner (`@azure/containerapps-sandbox`, its own managed
     identity, role "Container Apps SandboxGroup Data Owner" on the sandbox group). It stores the sandbox ID, the
     host name, the hash of the join token and, after the first hello, the iroh endpoint ID of the host (pinned).
   - On 503 offline: resume the sandbox, wait until `GET /hosts/<name>` says connected (at most 30 s), and send the
     request again.
   - tools/list does not wait for a host: switchboard keeps the last tool list of each upstream with a host in the
     database (table `mcp_host_tools`, for a hash of the upstream's configuration) and answers from it at once. The
     real tools/list runs in the background; it resumes the caller's host and refreshes the stored list. A host runs
     the same server with the same arguments for every owner, so one list for each upstream is enough. With no
     stored list (the first use of the upstream, or a changed configuration) the listing waits for the host, at most
     10 s like any upstream (then the answer has no tools of that upstream, and the listing goes on).
   - The hello check: the host name is known; a known endpoint ID must match the pinned one; an unknown one needs
     the join token, which then is used up.
   - The internal control listener is on 127.0.0.1 only, apart from the public port.
3. **Sandbox settings**: disk image from the catalog item (Dockerfile), size 250m / 512Mi, egress default Allow with
   traffic inspection None (to be narrowed), auto-suspend `Disk` after 300 s, auto-delete after N days without use,
   no managed identity, env `GATEWAY_ID`, `HOST_NAME`, `JOIN_TOKEN`.

### Security notes

- iroh authenticates both ends by key. The host talks only to `GATEWAY_ID`. The gateway accepts a host only after
  switchboard's hello check.
- The join token is in the sandbox environment, so whoever can read the sandbox through the data-plane API can see
  it. It works one time, and switchboard pins the endpoint ID at that time.
- The host sees the bearer tokens of its owner only. Tokens stay in memory (suspend mode `Disk`).
- Open: narrow the egress (traffic inspection None turns off host rules on HTTPS); the iroh relays (a relay of your own in
  production); more than one switchboard replica (hosts connect to one gateway).

## Plan

- [x] Spike: ADO + adapter in a sandbox over `dumbpipe` (results above).
- [x] This record.
- [x] `tunnel/`: `mcp-tunnel host` and `mcp-tunnel gateway`; local test (two processes, fake adapter).
- [x] Sandbox image: ADO + adapter + `mcp-tunnel host` (`images/azure-devops-mcp-host/`).
- [x] Switchboard: `host` on the upstream, the store of hosts, create and resume, the hello check, the control
      listener; tests (`src/hosts.ts`, `test/hosts.test.ts`).
- [x] End to end from a local switchboard (dev mode) with a local gateway to a sandbox in the spike sandbox group.
- [x] Deploy: the gateway as a sidecar container, the role on the sandbox group, the Bicep (profile field
      `mcpHosts`, [deploy.md](deploy.md)).
- [x] POC test after a release (v0.9.0): `mcpHosts` in the POC profile, the disk image, a test upstream with `host`.
- [x] Move the `ado` upstream of the POC to a host (done 2026-12-04).
- [ ] Turn off the ADO sidecar in the POC profile (`azureDevOpsSidecar`) after some use; the sidecar is the rollback
      while it runs.

## Findings from the tests

- End to end (a local switchboard, a local gateway, a real sandbox, `idleSeconds` 60), for `ado__core_list_projects`:
  - First call: create, hello with the join token, pin, call: about 5 s in all.
  - Warm call: 0.4 to 1.3 s (with the Azure DevOps API).
  - The sandbox stops about 70 s after the last call. The QUIC keep-alive does not keep it running.
  - Call on a stopped sandbox: resume, the host connects with the pinned key from the disk (no token), call: about 3 s.
  - After a gateway restart the host connects again by itself.
- The sandbox API needs `deleteIntervalSeconds` (the service refuses `deleteIntervalInDays` alone with 400).
- A suspended sandbox does not close its connection. So the gateway has an idle timeout of 15 s (keep-alive 5 s), and
  a forward that fails on a closed connection gives 503 offline: switchboard resumes the sandbox and calls again.
- A disk image upload needs the role "Container Apps SandboxGroup Data Owner" on the sandbox group (else HTTP 403).
- The federated token of a release can expire during a long build (AADSTS700024). The job `release` signs in only
  after the job `image` built the images, and again before the platform dashboard.
- A new host could say hello before its adapter listened (`host stream failed`). Since 0.10.1 `mcp-tunnel host` says
  hello only after `GET /healthz` of the adapter answers 2xx (`MCP_HOST_READY_PATH`, `MCP_HOST_READY_TIMEOUT`), and
  switchboard sends a request once more after 1 s when a host that connected in the last 30 s answers 502
  `host stream failed`. A new disk image takes effect when the upstream's `host.diskImage` is set to its ID.
- A cold start could leave a harness with no gateway tools: tools/list waited for the resume of the caller's host.
  Since 0.10.2 the stored tool list of each host upstream (table `mcp_host_tools`) answers tools/list at once, the real
  tools/list runs in the background, and a listing waits at most 10 s for one upstream.
