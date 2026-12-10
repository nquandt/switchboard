# Atlassian (Jira and Confluence)

<!-- Generated from presets/atlassian.json by scripts/preset-docs.ts. Do not edit. -->

Atlassian's remote MCP server (Rovo) at https://mcp.atlassian.com/v2/mcp. People sign in with OAuth; switchboard finds the authorization server and registers itself as a client (not checked). An agent identity uses an API key of an Atlassian service account that an admin sets. Preview: the tool names for the tiers come from the open-source server and are not yet checked against the live server; a tool it does not name falls back to its annotations.

This preset is a preview.

Server docs: https://support.atlassian.com/atlassian-rovo-mcp-server/

In the admin area: **Upstreams > Add > Atlassian (Jira and Confluence)**. The admin area shows these steps with your own address.

## Fields

| Field | Key | Type | Required | Default |
| --- | --- | --- | --- | --- |
| Name of the upstream | `name` | text | yes | `atlassian` |
| Server URL | `url` | text | yes | `https://mcp.atlassian.com/v2/mcp` |
| Authorization scheme of the service account token | `agentScheme` | text | no | `Bearer` |

## Setup

Below, `https://<switchboard>` is the address of your switchboard.

### 1. People: sign in

People sign in to Atlassian with OAuth. Switchboard reads the server's metadata, finds the authorization server, and registers itself as a client, so no Atlassian app is needed (not checked). The redirect URI is `https://<switchboard>/connect/callback`.

[Atlassian docs: getting started](https://support.atlassian.com/atlassian-rovo-mcp-server/docs/getting-started-with-the-atlassian-remote-mcp-server/)

### 2. People: your own OAuth 2.0 (3LO) app, if needed

Only when registration does not work. The server accepts a token of your own app (not checked).

1. In the [developer console](https://developer.atlassian.com/console/myapps/), choose **Create > OAuth 2.0 integration**.
2. Under **Authorization**, set the callback URL to `https://<switchboard>/connect/callback`
3. Under **Permissions**, add the Jira and Confluence scopes the tools need, such as `read:jira-work`, `write:jira-work`, `read:confluence-content.all` and `write:confluence-content`. Add `offline_access` for a refresh token.
4. In the upstream's JSON, replace `discover` with `authorizationUrl`, `tokenUrl`, `clientId` and `clientSecretName`.

[OAuth 2.0 (3LO) apps](https://developer.atlassian.com/cloud/jira/platform/oauth-2-3lo-apps/), [Jira scopes](https://developer.atlassian.com/cloud/jira/platform/scopes-for-oauth-2-3LO-and-forge-apps/)

### 3. Agent identities: a service account API key

1. An organization admin allows API token authentication for the Rovo MCP server.
2. In **admin.atlassian.com**, create a service account. Give it access to Jira and Confluence.
3. Create an API key for it, with the scopes the tools need, and `read:me` and `read:account`.
4. In switchboard's **Agents** section, set the key as the credential of each agent identity. The scheme is `Bearer`.

[Authentication](https://support.atlassian.com/atlassian-rovo-mcp-server/docs/authentication-and-authorization/), [API token](https://support.atlassian.com/atlassian-rovo-mcp-server/docs/configuring-authentication-via-api-token/), [service account tokens](https://support.atlassian.com/user-management/docs/manage-api-tokens-for-service-accounts/)
