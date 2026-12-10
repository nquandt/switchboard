# GitHub

<!-- Generated from presets/github.json by scripts/preset-docs.ts. Do not edit. -->

GitHub's remote MCP server at https://api.githubcopilot.com/mcp/. People connect their GitHub account through an OAuth app of yours (the server does not support dynamic client registration). Agent identities use installation tokens of a GitHub App of yours; the remote server accepts them (not checked). Preview: the tool names for the tiers are not yet checked against the live server; a tool it does not name falls back to its annotations.

This preset is a preview.

Server docs: https://github.com/github/github-mcp-server

In the admin area: **Upstreams > Add > GitHub**. The admin area shows these steps with your own address.

## Fields

| Field | Key | Type | Required | Default |
| --- | --- | --- | --- | --- |
| Name of the upstream | `name` | text | yes | `github` |
| Server URL | `url` | text | yes | `https://api.githubcopilot.com/mcp/` |
| OAuth app client ID (people) | `oauthClientId` | text | no |  |
| OAuth app client secret (people) | `oauthClientSecret` | secret (stored in switchboard's secret store) | when `oauthClientId` is set |  |
| GitHub App ID (agent identities) | `appId` | text | no |  |
| GitHub App private key | `appKey` | private key (.pem, imported into switchboard's Key Vault) | when `appId` is set |  |
| Installation ID of the app in your organization | `installationId` | whole number | when `appId` is set |  |

## Setup

Below, `https://<switchboard>` is the address of your switchboard.

### 1. People: create an OAuth app

In GitHub, open **Settings > Developer settings > OAuth apps > New OAuth App**. For an organization, use the organization's settings.

- Application name: any, such as `Switchboard`.
- Homepage URL: `https://<switchboard>`
- Authorization callback URL: `https://<switchboard>/connect/callback`
- Enable Device Flow: off.

Register the app. Copy the **Client ID** into the client ID field.

[GitHub docs: creating an OAuth app](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app)

### 2. People: client secret

On the app's page, choose **Generate a new client secret** (not checked). GitHub shows it once. Paste it into the client secret field. Switchboard keeps it in its secret store and never shows it again.

### 3. People: scopes

Switchboard asks for two scopes when a person connects:

- `repo`: read and write the repositories the person can reach. The repository, issue, pull request and Actions tools need it.
- `read:org`: read the person's organizations and teams. `get_teams` and `get_team_members` need it.

A person never gets more than their own GitHub access. The rules of switchboard narrow it further.

[GitHub docs: scopes for OAuth apps](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/scopes-for-oauth-apps)

### 4. Agent identities: create a GitHub App

In the organization that owns the repositories, open **Settings > Developer settings > GitHub Apps > New GitHub App**.

- GitHub App name: any, such as `Switchboard agents`.
- Homepage URL: `https://<switchboard>`
- Callback URL: none.
- Webhook: clear **Active**.

[GitHub docs: registering a GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app)

### 5. Agent identities: permissions

Give the app these repository permissions. Switchboard asks for the same ones when it makes a token.

| Permission | Access | Tools (tier) |
| --- | --- | --- |
| Metadata | Read | every tool (GitHub requires it) |
| Contents | Read | `get_file_contents`, `list_commits`, `list_branches`, `search_code`, releases and tags (read) |
| Issues | Read and write | `issue_read`, `list_issues` (read); `add_issue_comment` (write) |
| Pull requests | Read and write | `pull_request_read`, `list_pull_requests` (read); `create_pull_request`, review comments (write) |
| Actions | Read | `actions_get`, `actions_list`, `get_job_logs` (read) |

The suggested rules give agents no destructive tools, such as `push_files` or `merge_pull_request`. Those need Contents write, so the app does not need it. This mapping of tools to permissions comes from the tool names (not checked).

[GitHub docs: permissions for GitHub Apps](https://docs.github.com/en/rest/authentication/permissions-required-for-github-apps)

### 6. Agent identities: install the app

On the app's page, choose **Install App**. Pick your organization. Choose the repositories the agents may use.

[GitHub docs: installing your own GitHub App](https://docs.github.com/en/apps/using-github-apps/installing-your-own-github-app)

### 7. Agent identities: App ID and installation ID

The **App ID** is on the app's **General** page. Copy it into the App ID field.

The installation ID is the number at the end of the installation's settings URL, `https://github.com/organizations/<org>/settings/installations/<id>` (not checked). The API gives it too: `GET /orgs/<org>/installation`.

[GitHub docs: authenticating as an installation](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation)

### 8. Agent identities: private key

On the app's **General** page, under **Private keys**, generate a private key. The browser downloads a `.pem` file.

Upload it in the private key field. Switchboard imports it into its Key Vault as a key that can only sign. It keeps no copy, and Key Vault never gives it back. Then delete the `.pem` file.

[GitHub docs: managing private keys](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/managing-private-keys-for-github-apps)
