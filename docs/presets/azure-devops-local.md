# Azure DevOps (sidecar)

<!-- Generated from presets/azure-devops-local.json by scripts/preset-docs.ts. Do not edit. -->

The Azure DevOps MCP server (microsoft/azure-devops-mcp) as a sidecar of switchboard's container app, at http://127.0.0.1:8090/mcp/<organization>. Use it when the tenant cannot enable the remote server's enterprise app: it needs only the delegated permission Azure DevOps user_impersonation. Switchboard sends a token for Azure DevOps (499b84ac-1321-427f-aa17-267ca6975798) with each request: on-behalf-of tokens for people, the token of a managed identity for agent identities. The image is the original server behind switchboard's MCP adapter (one server process for each token), released with switchboard. Have one Azure DevOps upstream: this preset or azure-devops, not both. Without the remote server's tool scopes, people have their full Azure DevOps rights: only the rules limit the tools.

This preset is a preview.

Server docs: https://github.com/microsoft/azure-devops-mcp

In the admin area: **Upstreams > Add > Azure DevOps (sidecar)**. The admin area shows these steps with your own address.

## Fields

| Field | Key | Type | Required | Default |
| --- | --- | --- | --- | --- |
| Name of the upstream | `name` | text | yes | `ado` |
| Organization | `organization` | text | yes |  |
| Managed identity for agent identities (client ID) | `agentManagedIdentity` | text | no |  |

## Setup

Below, `https://<switchboard>` is the address of your switchboard.

### 1. Before you start

The Azure DevOps organization must be connected to Microsoft Entra ID. Have only one Azure DevOps upstream: if the remote server (preset **Azure DevOps**) is there, remove it first. Give this upstream the name `ado`, so the tools are `ado__<tool>` with either server.

[The server](https://github.com/microsoft/azure-devops-mcp), [the MCP adapter](https://github.com/nquandt/switchboard/blob/main/docs/adapter.md)

### 2. The sidecar

Deploy switchboard with the sidecar on (parameter `azureDevOpsSidecar` of infra/switchboard.bicep, `azureDevOpsSidecar` in the deploy profile, or `switchboard.azureDevOpsSidecar` in Sand's profile). The deploy adds the container `azure-devops-mcp` with the image `azure-devops-mcp:<switchboard release>` from the same registry. It listens on 127.0.0.1:8090 only: nothing outside the container app can call it. It keeps a token only in memory, in the server process of that token, which stops after 5 minutes with no request. The sidecar has no organization of its own: the upstream URL names it, `http://127.0.0.1:8090/mcp/<organization>`.

### 3. Organization

Type the organization name: the part after `https://dev.azure.com/`. The upstream URL is `http://127.0.0.1:8090/mcp/<organization>`. The tools take the project as an argument, so the upstream needs no project.

### 4. People: switchboard's app registration

People connect with switchboard's own API app registration (the app of `SWITCHBOARD_AUDIENCE`). In the Entra admin center, open **App registrations** and that app.

1. **API permissions > Add a permission > APIs my organization uses > Azure DevOps**. Add the delegated permission `user_impersonation`.
2. **Grant admin consent** for the tenant.

The permission has no tool scopes: a person has all of their own Azure DevOps rights through it. Limit the tools with the rules. Remove the permissions of **Azure DevOps MCP** (2a72489c-aab2-4b65-b93a-a91edccf33b8) if the remote server is not used.

[Admin consent](https://learn.microsoft.com/en-us/entra/identity/enterprise-apps/grant-admin-consent)

### 5. Agent identities

Azure DevOps cannot add an Entra agent identity as a user of an organization (`VS403283: Could not add user`). So agent identities share one user-assigned managed identity of switchboard, and the rules of each agent identity limit the tools and the arguments (for example `project`).

1. Create a user-assigned managed identity, for example `switchboard-ado-id`, in switchboard's own resource group: `az identity create -g rg-switchboard -n switchboard-ado-id`.
2. Assign it to switchboard's container app: deploy with `--upstream-identities <its resource ID>` (parameter `upstreamIdentityIds`).
3. In Azure DevOps, **Organization settings > Users > Add users**: the managed identity, access level Basic.
4. In each project: a group with the permissions the agents need (for example Read and Contribute to pull requests on the repositories), with the managed identity in it. Give it no more: that access is the outer limit for every agent identity. Also give the group "View project-level information" in the security of the project: a new group does not have it, and without it Azure DevOps hides the project (`TF401019`).
5. Type its client ID in **Managed identity for agent identities**.

Azure DevOps shows the managed identity as the author of a pull request or a comment; switchboard's audit records the agent identity. Sand's Git proxy uses a different managed identity for clone and push (sand's docs/azure-devops-design.md, section 6).

[Microsoft docs: service principals and managed identities in Azure DevOps](https://learn.microsoft.com/en-us/azure/devops/integrate/get-started/authentication/service-principal-managed-identity)
