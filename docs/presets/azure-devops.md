# Azure DevOps (remote)

<!-- Generated from presets/azure-devops.json by scripts/preset-docs.ts. Do not edit. -->

Azure DevOps' remote MCP server at https://mcp.dev.azure.com/<organization>. People connect once with switchboard's Entra app; switchboard then uses on-behalf-of tokens for the Azure DevOps MCP application (2a72489c-aab2-4b65-b93a-a91edccf33b8). Agent identities share a managed identity of switchboard: Azure DevOps cannot add an agent identity as a user, and the rules of each agent identity limit what it can do. The server accepts the app-only token of that managed identity (checked 2026-12-03), but Microsoft does not document app-only tokens for the remote server: the docs describe delegated scopes only. Preview: the tool names for the tiers are not yet checked against the live server; a tool it does not name falls back to its annotations. Have one Azure DevOps upstream: this preset or azure-devops-local (the server as a sidecar, with only user_impersonation), not both.

This preset is a preview.

Server docs: https://learn.microsoft.com/azure/devops/mcp-server/remote-mcp-server

In the admin area: **Upstreams > Add > Azure DevOps (remote)**. The admin area shows these steps with your own address.

## Fields

| Field | Key | Type | Required | Default |
| --- | --- | --- | --- | --- |
| Name of the upstream | `name` | text | yes | `ado` |
| Organization | `organization` | text | yes |  |
| Managed identity for agent identities (client ID) | `agentManagedIdentity` | text | no |  |

## Setup

Below, `https://<switchboard>` is the address of your switchboard.

### 1. Before you start

The Azure DevOps organization must be connected to Microsoft Entra ID. Have only one Azure DevOps upstream: if the sidecar (preset **Azure DevOps (sidecar)**) is there, remove it first. The server URL is `https://mcp.dev.azure.com/<organization>`.

[Microsoft docs: remote MCP server](https://learn.microsoft.com/en-us/azure/devops/mcp-server/remote-mcp-server)

### 2. People: switchboard's app registration

People connect with switchboard's own API app registration (the app of `SWITCHBOARD_AUDIENCE`). In the Entra admin center, open **App registrations** and that app.

1. **Authentication > Add a platform > Web**. Redirect URI: `https://<switchboard>/connect/callback`
2. **API permissions > Add a permission > APIs my organization uses > Azure DevOps MCP**. Add only the delegated tool scopes you need, for example `repos.write`, `wit.write` and `pipelines.read`. A write scope includes read, and any read scope also gives the core tools (`core_list_projects`). Do not add the legacy scope `Ado.Mcp.Tools`: it grants every tool and overrides the other scopes. If the app has it, remove it and grant admin consent again. Switchboard asks for `.default`, so the token gets the consented scopes.
3. **Grant admin consent** for the tenant.

If **Azure DevOps MCP** is not in the list, an admin creates its service principal once: `az ad sp create --id 2a72489c-aab2-4b65-b93a-a91edccf33b8`.

Delegated **Azure DevOps > user_impersonation** alone is not enough for the remote server (not checked).

[Redirect URIs](https://learn.microsoft.com/en-us/entra/identity-platform/how-to-add-redirect-uri), [admin consent](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/grant-admin-consent), [troubleshooting](https://learn.microsoft.com/en-us/azure/devops/mcp-server/remote-mcp-server-troubleshooting)

### 3. Organization

Type the organization name: the part after `https://dev.azure.com/`. The tools take the project as an argument, so the upstream needs no project.

### 4. Agent identities

Azure DevOps cannot add an Entra agent identity as a user of an organization (`VS403283: Could not add user`). So agent identities share one user-assigned managed identity of switchboard, and the rules of each agent identity limit the tools and the arguments (for example `project`).

1. Create a user-assigned managed identity, for example `switchboard-ado-id`, in switchboard's own resource group: `az identity create -g rg-switchboard -n switchboard-ado-id`.
2. Assign it to switchboard's container app: deploy with `--upstream-identities <its resource ID>` (parameter `upstreamIdentityIds`).
3. In Azure DevOps, **Organization settings > Users > Add users**: the managed identity, access level Basic.
4. In each project: a group with the permissions the agents need (for example Read and Contribute to pull requests on the repositories), with the managed identity in it. Give it no more: that access is the outer limit for every agent identity. Also give the group "View project-level information" in the security of the project: a new group does not have it, and without it Azure DevOps hides the project (`TF401019`).
5. Type its client ID in **Managed identity for agent identities**.

Azure DevOps shows the managed identity as the author of a pull request or a comment; switchboard's audit records the agent identity. Sand's Git proxy uses a different managed identity for clone and push (sand's docs/azure-devops-design.md, section 6).

[Microsoft docs: service principals and managed identities in Azure DevOps](https://learn.microsoft.com/en-us/azure/devops/integrate/get-started/authentication/service-principal-managed-identity)
