---
version: unreleased
from: 0.14.1
deploy: same-flags
database: none
rollback: check
---

# Upgrade to the next version

## Before the deploy

- The image is built with Bun 1.4.5 (`oven/bun:1.4.5-slim`). If you run switchboard with no image (`bun
  src/main.ts`), run `mise install` in the checkout first.
- Look at the stored configuration (`GET /api/admin/config`, or "Edit" of each upstream in the admin area). If a
  credential `header` of an upstream starts with `x-switchboard-` (any case), change it to a different header and
  save, while 0.14.1 runs. The new version refuses this header: switchboard keeps the prefix for its caller facts. A
  stored configuration with this header does not load, and switchboard does not start. A seed configuration
  (`SWITCHBOARD_CONFIG_JSON` or the file) with this header is also refused.

## The deploy

The usual command.

Each base image (`FROM`) of the Dockerfiles now has its tag and its digest (`node:24-alpine@sha256:…`). A build uses
the same base images until a change in this repository. If you build the images yourself, nothing changes for you; a
new base image comes with a new digest from Dependabot.

## After the deploy

Nothing is required. An admin may do these:

- Give a rule an end: the field `expires` (an ISO 8601 date and time with a time zone, such as
  `2027-03-31T18:00:00Z`). From that time the rule grants nothing. A call that only that rule opened is denied with
  the reason `grant_expired`. See [rules.md](../rules.md).
- Remove the rules that ended. The checks of the rule editor warn about each one (`rule_expired`).
- Send the caller facts to an upstream that needs them: the field `callerHeaders` of the upstream (`true`, or a list
  of `owner`, `user`, `interface`, `profile`). The upstream then gets the headers `x-switchboard-owner`,
  `x-switchboard-user`, `x-switchboard-interface` and `x-switchboard-profile`. Not set: no upstream gets a new
  header. Set it only for an upstream that accepts these headers only from switchboard (docs/mcp-credentials.md,
  "Caller facts").
- Use the kill switch of an upstream when its connections must stop at once: the admin button "Delete all
  connections", or `DELETE /api/admin/upstreams/<name>/connections`. It deletes the stored connection of every owner
  for that upstream, and the connects that started and did not come back. The answer is `{ "upstream", "deleted" }`.
  Switchboard does not revoke the tokens at the upstream: do that at the upstream if necessary.

A tool, a monitor or a query that reads the audit, or the results of tool calls, must accept these changes:

- The new audit records `admin.credential.connect` (an admin started the OAuth connect of an agent or a service
  owner) and `admin.credential.delete_all` (the kill switch: the upstream and the number of connections it deleted,
  never a value).
- A `credential_missing` tool result now has the field `upstream`. When the credential is one that is connected
  (`per-user`, `oauth`, and `entra` for a person), it also has `connectUrl` and `connectBy`. `connectBy` is `user`
  (the person connects it at `<switchboard>/app/#/connections`) or `admin` (an agent identity or a service owner: an
  admin connects it at `<switchboard>/app/#/admin/agents/<owner>`). The message names that page. The base of the link
  is `SWITCHBOARD_PUBLIC_URL`.
- A call that only an ended rule allowed (a higher tier, a tool, or arguments of that rule) is denied with the reason
  `grant_expired` ("your access to <tool> has ended"). Before, the reason was the refusal of the rules that remain,
  such as a tier or a tool that no rule allows.
- A stored credential that does not open (sealed with another `SWITCHBOARD_SEAL_KEY`, or changed) now gives the tool
  result `credential_missing` ("connect it again") and an audit record with the outcome `credential_missing`.
  Before, the call failed with a JSON-RPC error and no audit record. After a change of the seal key, expect these
  results until each owner connects again.

## Checks

- `GET /v1/version` gives the new version.
- In the admin area, "Rules": the configuration loads with no error.
- In the admin area, an upstream with stored connections shows the button "Delete all connections". Do not use it
  for the check.

## Rollback

A deploy of 0.14.1 is possible. Before it, do these steps:

- Remove `expires` from each rule, or remove each rule that has it. 0.14.1 does not know `expires`: it drops the
  field when it reads the configuration, and the rule then grants again with no end. A save of the configuration in
  0.14.1 also removes the field from the new version.
- 0.14.1 does not know `callerHeaders` either: it drops the field, and the upstream gets no caller facts. If an
  upstream needs the caller facts, remove the upstream or its rules first.
