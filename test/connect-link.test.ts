import { describe, expect, test } from "bun:test";
import { MemoryAuditSink } from "../src/audit.ts";
import { Authenticators, DevAuth, type Caller } from "../src/auth.ts";
import { parseConfig } from "../src/config.ts";
import { MemoryCredentialStore } from "../src/credentials.ts";
import { connectLink, Gateway } from "../src/gateway.ts";
import { router } from "../src/server.ts";

// A credential_missing result comes before any request to the upstream: no server listens at this address.
const URL_OF_UPSTREAM = "http://127.0.0.1:9/mcp";
const APP = "https://switchboard.example.com";

const person: Caller = {
  owner: "user:user-1",
  userId: "user-1",
  interface: "sand",
  attributes: { interface: "sand", owner: "user:user-1" },
  profile: null,
  requestId: null,
};
const agent: Caller = { ...person, owner: "agent:builder", userId: "user-1", attributes: { interface: "sand", owner: "agent:builder" } };
const service: Caller = { ...agent, userId: null };

function gatewayWith(credentials: unknown[]) {
  const config = parseConfig({
    upstreams: [{ name: "gh", url: URL_OF_UPSTREAM, credentials }],
    rules: [{ upstreams: ["gh"] }],
  });
  const audit = new MemoryAuditSink();
  return { gateway: new Gateway({ config, credentials: new MemoryCredentialStore(), audit, env: {}, log: () => {} }), audit, config };
}

describe("the connect link of credential_missing", () => {
  test("a person gets the connections page of the web app", async () => {
    const { gateway, audit } = gatewayWith([{ kind: "per-user" }]);
    const result = await gateway.callTool(person, "gh__search", {}, { appUrl: APP });
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      code: "credential_missing",
      message: `No connection to gh for this person. Ask the person to connect gh at ${APP}/app/#/connections, then call again.`,
      upstream: "gh",
      connectUrl: `${APP}/app/#/connections`,
      connectBy: "user",
    });
    expect((result.content as { text: string }[])[0]!.text).toBe(result.structuredContent!.message as string);
    expect(audit.records.map((record) => record.outcome)).toEqual(["credential_missing"]);
  });

  test("an agent identity or a service owner gets the admin page: only an admin connects it", async () => {
    const { gateway } = gatewayWith([{ kind: "oauth", authorizationUrl: "https://idp.example.com/a", tokenUrl: "https://idp.example.com/t", clientId: "c" }]);
    for (const caller of [agent, service]) {
      const result = await gateway.callTool(caller, "gh__search", {}, { appUrl: `${APP}/` });
      expect(result.structuredContent).toMatchObject({
        code: "credential_missing",
        upstream: "gh",
        connectUrl: `${APP}/app/#/admin/agents/agent%3Abuilder`,
        connectBy: "admin",
      });
      expect(result.structuredContent!.message).toBe(
        `No connection to gh for agent:builder. Only an admin of switchboard can connect it, at ${APP}/app/#/admin/agents/agent%3Abuilder.`,
      );
    }
  });

  test("a credential that is not connected (static, no entry) or an agent's entra token gets no link", async () => {
    const staticGateway = gatewayWith([{ kind: "static", env: "GH_TOKEN" }]).gateway;
    const plain = await staticGateway.callTool(person, "gh__search", {}, { appUrl: APP });
    expect(plain.structuredContent).toEqual({ code: "credential_missing", message: "no credential for gh; connect it in switchboard first", upstream: "gh" });

    const { config } = gatewayWith([
      { owners: ["user:*"], kind: "per-user" },
      { owners: ["agent:*"], kind: "entra", resource: "api://ado" },
    ]);
    const upstream = config.upstreams[0]!;
    expect(connectLink(upstream, person, APP)).toEqual({ connectUrl: `${APP}/app/#/connections`, connectBy: "user" });
    expect(connectLink(upstream, agent, APP)).toBeNull();
    expect(connectLink(upstream, { ...person, owner: "team:x" }, APP)).toBeNull();
  });

  test("with no address, the result has no link", async () => {
    const { gateway } = gatewayWith([{ kind: "per-user" }]);
    const result = await gateway.callTool(person, "gh__search", {});
    expect(result.structuredContent).toEqual({ code: "credential_missing", message: "no credential for gh; connect it in switchboard first", upstream: "gh" });
  });

  test("the MCP endpoint gives the link from the public address, also through call_tool", async () => {
    const { gateway } = gatewayWith([{ kind: "per-user" }]);
    const handler = router({ auth: new Authenticators([new DevAuth()]), gateway, version: "0.0.0", publicUrl: APP });
    const call = async (params: unknown) => {
      const answer = await handler(
        new Request("http://10.0.0.5:8080/mcp", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream", "x-sand-user": "user-1", host: "other.example.com" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params }),
        }),
      );
      return ((await answer.json()) as { result: { structuredContent: Record<string, unknown> } }).result.structuredContent;
    };
    for (const params of [{ name: "gh__search", arguments: {} }, { name: "call_tool", arguments: { name: "gh__search" } }]) {
      expect(await call(params)).toMatchObject({ code: "credential_missing", connectUrl: `${APP}/app/#/connections`, connectBy: "user" });
    }
  });
});
