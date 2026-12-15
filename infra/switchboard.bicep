// switchboard in an existing Container Apps environment: one container that sleeps when there are no requests, an
// embedded SQLite file that Litestream keeps in Blob Storage, and switchboard's own Key Vault.
//
// scripts/deploy.ts deploys it; it makes the environment first. The release workflow compiles it and does not publish it
// (the deploy reads it from the tag). Sand deployed it bundled until Sand 0.19.0; Sand deploys no switchboard now (docs/deploy.md).
//
// Deploy it twice, as sand's infra/control.bicep: first with deployApp=false (the identity, the store, the vault, the
// roles), then with deployApp=true (the service). Azure needs some time before a new role works; the container app
// reads the secrets of the Key Vault when it starts.
//
// The Key Vault is switchboard's own, in every deploy mode: no other service shares it. The module creates it (Azure
// RBAC, soft delete, purge protection), or, with createVault=false, uses an existing switchboard vault of this
// resource group. The identity gets "Key Vault Secrets Officer" and "Key Vault Crypto Officer" on the vault. The names
// in the vault (src/keyvault.ts):
// - seal-key: the seal key of stored credentials. The caller writes it once, between the two steps, and never again.
// - static-<env in lower case, "_" as "-">: each static upstream secret. The operator writes it before the second step.
// - managed-<name>: the secrets and keys that admins put in the admin area (switchboard writes them).
// - any other key: a GitHub App key that an operator imported (keyUrl in the configuration).
//
// No secret value is a parameter.
//
// With azureDevOpsSidecar, the container app also runs the Azure DevOps MCP server as a sidecar (the preset
// azure-devops-local): the image azure-devops-mcp of the same release, on 127.0.0.1:8090 only. It has no credential
// and no organization: switchboard sends the Azure DevOps token of the caller with each request, and the upstream URL
// names the organization (http://127.0.0.1:8090/mcp/<organization>). The image is the original @azure-devops/mcp
// behind the MCP adapter (docs/adapter.md): one server process for each token, at most 6, about 120 MB each.
//
// With mcpHostsGroup, the module makes the MCP hosts part (docs/mcp-hosts.md): the sandbox group (no managed
// identity), the role "Container Apps SandboxGroup Data Owner" of the identity on it, and, in the container app, the
// tunnel gateway as a sidecar (the image mcp-tunnel of the same release, `mcp-tunnel gateway`, HTTP on 127.0.0.1:8092
// only). Two more secrets must be in the vault before the second step (the caller writes each once, never again):
// - mcp-tunnel-key: the iroh secret key of the gateway (hex of 32 bytes). Its endpoint ID is the GATEWAY_ID of every
//   sandbox; a new key cuts off every existing sandbox.
// - mcp-control-token: the bearer token of the hello check (the gateway calls switchboard on 127.0.0.1:8093).
// The disk image of the hosts is data in the sandbox group, not an Azure resource: the caller makes it.
//
// With storeUrl, switchboard runs on a sqliteless database (Hrana, platform ADR 0017) instead of the SQLite file: the
// app gets SWITCHBOARD_DB_URL and SWITCHBOARD_DB_TOKEN (the vault secret db-token, which the caller writes before the
// second step) and none of the file store: no SWITCHBOARD_DB, no replica or Litestream variables, no disk. The module
// then makes no storage account, container or role on one; an existing account is not changed and not deleted (a
// rollback to the file store uses it again). Empty (the default): the file store, as before.

@description('The region of the new resources.')
param location string = resourceGroup().location

@description('The start of each resource name.')
@minLength(3)
@maxLength(32)
param prefix string = 'switchboard'

@description('The name of the container app.')
param appName string = prefix

@description('The resource ID of the Container Apps environment.')
param environmentId string

@description('The image with the registry and the tag, such as "ghcr.io/nquandt/switchboard:v0.1.0" (GitHub Container Registry, public: no pull role). Needed when deployApp is true.')
param image string = ''

@description('The tag of the image, reported by GET /healthz. Empty: the part of the image after the last ":".')
param imageTag string = ''

@description('False: make only the identity, the store and the roles. True: also the container app.')
param deployApp bool = true

@description('The name of switchboard\'s Key Vault, in this resource group. Empty: "<prefix, at most 13 characters>kv<8 characters of a hash>".')
@maxLength(24)
param vaultName string = ''

@description('True: create the vault, or update it to the settings of this module. False: the vault exists; only the roles are set.')
param createVault bool = true

@description('The name of the storage account of the SQLite replica, in this resource group. Empty: "<prefix, at most 9 characters>st<hash>". Give the name of an existing account to keep its data (for example after a resource move).')
@maxLength(24)
param storageName string = ''

@description('The sqliteless database, optional: an HTTPS URL that ends with "/", such as https://<host>/switchboard/. Set: the vault must have the secret db-token (scripts/deploy.ts writes it). Empty: the SQLite file with Litestream in Blob Storage.')
param storeUrl string = ''

@description('The Entra tenant of the tokens.')
param tenantId string = tenant().tenantId

@description('The client ID of the switchboard API app registration. Tokens have the audience api://<this>.')
param entraApiClientId string

@description('The client ID of Sand\'s managed identity: turns the sand interface on. Empty: off.')
param sandAppId string = ''

@description('The client ID of the app registration that the web app (the explorer at /app/) signs in with. It needs the SPA redirect URI https://<switchboard>/app/. Empty: the API app registration itself.')
param webClientId string = ''

@description('The public address of switchboard (SWITCHBOARD_PUBLIC_URL), an https origin such as https://switchboard.example.com: a custom domain. Empty: https://<appName>.<default domain of the environment>, the address of the app itself. The OAuth redirect URI and the sign-in metadata use it, never the Host headers of a request.')
param publicUrl string = ''

@description('The configuration seed (JSON), used on the first start only. Checked by the deploy script.')
param seedConfig string

@description('Environment variables of static upstream credentials. Each is the vault secret static-<env in lower case, "_" as "-">.')
param staticSecrets array = []

@description('The agent identities switchboard knows: JSON [{ "name", "clientId" }], the format of Sand\'s SAND_IDENTITIES. Empty: none (no agent sign-in on the direct interface).')
param identities string = ''

@description('The resource IDs of more user-assigned managed identities for the container app: the identities of managed-identity credentials (for example the Azure DevOps identity of agent identities).')
param upstreamIdentityIds array = []

@description('The time between two syncs of the SQLite file to Blob Storage.')
param syncInterval string = '1s'

@description('0: the service sleeps when there are no requests. 1: one copy always runs.')
@allowed([0, 1])
param minReplicas int = 0

@description('Days of the audit log to keep.')
@minValue(1)
param auditDays int = 90

param cpu string = '0.25'
param memory string = '0.5Gi'

@description('Run the Azure DevOps MCP sidecar (the preset azure-devops-local). The upstream URL names the organization.')
param azureDevOpsSidecar bool = false

@description('The image of the Azure DevOps MCP sidecar. Empty: azure-devops-mcp with the tag of image.')
param azureDevOpsMcpImage string = ''

@description('The port of the sidecar on 127.0.0.1. The upstream URL is http://127.0.0.1:<port>/mcp/<organization>.')
param azureDevOpsMcpPort int = 8090

@description('The sandbox group of the MCP hosts, in this resource group. Empty: no MCP hosts (no group, no gateway).')
param mcpHostsGroup string = ''

@description('The image of the tunnel gateway. Empty: mcp-tunnel with the tag of image.')
param mcpTunnelImage string = ''

@description('The platform dashboard (platform ADR 0009), optional: the endpoint IDs that may ask for the status, separated by commas. Set: the vault must have the secret platform-status-key (scripts/deploy.ts writes it). Empty: no status endpoint.')
param platformDashboardIds string = ''

// The environment of the app (perhaps in another resource group): its default domain makes the app's own address.
resource containerEnv 'Microsoft.App/managedEnvironments@2024-03-01' existing = {
  name: last(split(environmentId, '/'))
  scope: resourceGroup(split(environmentId, '/')[2], split(environmentId, '/')[4])
}
// The app's FQDN is <appName>.<default domain>, the same as the app's ingress.fqdn output.
var publicAddress = empty(publicUrl) ? 'https://${appName}.${containerEnv.properties.defaultDomain}' : publicUrl

var unique = uniqueString(resourceGroup().id, prefix)
var vault = empty(vaultName) ? '${take(replace(prefix, '-', ''), 13)}kv${take(unique, 8)}' : vaultName
var vaultUri = 'https://${vault}${environment().suffixes.keyvaultDns}/'
var storageAccountName = empty(storageName) ? '${take(replace(prefix, '-', ''), 9)}st${unique}' : storageName
var replicaContainer = 'sqlite'
var replicaPath = 'switchboard'
// The local SQLite file: on an EmptyDir disk that only this replica has (SQLite locks are not reliable on a share).
var dataPath = '/data'
var sealSecret = 'seal-key'
var sqliteless = !empty(storeUrl)
var dbTokenSecret = 'db-token'
var storeSecrets = sqliteless ? [{ name: dbTokenSecret, keyVaultUrl: '${vaultUri}secrets/${dbTokenSecret}', identity: identity.id }] : []
// The store: the sqliteless database, or the local file with its replica in Blob Storage (the handoff, src/handoff).
var storeEnv = sqliteless ? [
  { name: 'SWITCHBOARD_DB_URL', value: storeUrl }
  { name: 'SWITCHBOARD_DB_TOKEN', secretRef: dbTokenSecret }
] : [
  { name: 'SWITCHBOARD_REPLICA_ACCOUNT', value: storageAccountName }
  { name: 'SWITCHBOARD_REPLICA_CONTAINER', value: replicaContainer }
  { name: 'SWITCHBOARD_REPLICA_PATH', value: replicaPath }
  { name: 'SWITCHBOARD_REPLICA_SYNC_INTERVAL', value: syncInterval }
  // The read extension of Litestream reads this value when it loads.
  { name: 'LITESTREAM_REPLICA_URL', value: 'abs://${storageAccountName}@${replicaContainer}/${replicaPath}' }
]
// The status endpoint for the platform dashboard (platform ADR 0009): on with the dashboard IDs; its key is in the vault.
var platformStatus = !empty(platformDashboardIds)
var platformSecrets = platformStatus ? [{ name: 'platform-status-key', keyVaultUrl: '${vaultUri}secrets/platform-status-key', identity: identity.id }] : []
var platformEnv = platformStatus ? [
  { name: 'PLATFORM_STATUS_KEY', secretRef: 'platform-status-key' }
  { name: 'PLATFORM_DASHBOARD_IDS', value: platformDashboardIds }
] : []
var staticSecretNames = [for env in staticSecrets: 'static-${replace(toLower(env), '_', '-')}']
var staticSecretRefs = [for (env, i) in staticSecrets: { name: staticSecretNames[i], keyVaultUrl: '${vaultUri}secrets/${staticSecretNames[i]}', identity: identity.id }]
var staticSecretEnv = [for (env, i) in staticSecrets: { name: env, secretRef: staticSecretNames[i] }]
var tag = empty(imageTag) ? last(split(image, ':')) : imageTag
var adoMcpImage = empty(azureDevOpsMcpImage) ? replace(image, '/switchboard:', '/azure-devops-mcp:') : azureDevOpsMcpImage
// The sidecar: the Azure DevOps MCP server over HTTP, reachable only inside the replica (127.0.0.1).
var adoMcpContainers = !azureDevOpsSidecar ? [] : [
  {
    name: 'azure-devops-mcp'
    image: adoMcpImage
    resources: { cpu: json('0.5'), memory: '1Gi' }
    env: [
      { name: 'MCP_HOST', value: '127.0.0.1' }
      { name: 'MCP_PORT', value: string(azureDevOpsMcpPort) }
    ]
  }
]
var mcpHosts = !empty(mcpHostsGroup)
var mcpTunnelImageRef = empty(mcpTunnelImage) ? replace(image, '/switchboard:', '/mcp-tunnel:') : mcpTunnelImage
var mcpGatewayPort = 8092
var mcpControlPort = 8093
var mcpSecrets = !mcpHosts ? [] : [
  { name: 'mcp-tunnel-key', keyVaultUrl: '${vaultUri}secrets/mcp-tunnel-key', identity: identity.id }
  { name: 'mcp-control-token', keyVaultUrl: '${vaultUri}secrets/mcp-control-token', identity: identity.id }
]
// Switchboard: the gateway address and the control listener of the hello check (127.0.0.1 only).
var mcpHostsEnv = !mcpHosts ? [] : [
  { name: 'SWITCHBOARD_MCP_GATEWAY', value: 'http://127.0.0.1:${mcpGatewayPort}' }
  { name: 'SWITCHBOARD_CONTROL_PORT', value: string(mcpControlPort) }
  { name: 'SWITCHBOARD_CONTROL_TOKEN', secretRef: 'mcp-control-token' }
]
// The sidecar: `mcp-tunnel gateway` with its stable key. Hosts dial it over iroh (outbound from the sandbox).
var mcpTunnelContainers = !mcpHosts ? [] : [
  {
    name: 'mcp-tunnel'
    image: mcpTunnelImageRef
    args: ['gateway']
    resources: { cpu: json('0.25'), memory: '0.5Gi' }
    env: [
      { name: 'MCP_TUNNEL_SECRET', secretRef: 'mcp-tunnel-key' }
      { name: 'MCP_TUNNEL_LISTEN', value: '127.0.0.1:${mcpGatewayPort}' }
      { name: 'MCP_TUNNEL_CONTROL_URL', value: 'http://127.0.0.1:${mcpControlPort}/internal/hosts/hello' }
      { name: 'MCP_TUNNEL_CONTROL_TOKEN', secretRef: 'mcp-control-token' }
    ]
  }
]
var roleBlobDataContributor = 'ba92f5b4-2d11-453d-a403-e96b0029c9fe'
var roleSecretsOfficer = 'b86a8fe4-44ce-4948-aee5-eccb2c155cd7'
var roleCryptoOfficer = '14b46e9e-c2b7-41b4-b07b-48a6ebf60603'
var roleSandboxGroupDataOwner = 'c24cf47c-5077-412d-a19c-45202126392c'

resource identity 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = {
  name: '${prefix}-id'
  location: location
}

resource storage 'Microsoft.Storage/storageAccounts@2023-05-01' = if (!sqliteless) {
  name: storageAccountName
  location: location
  sku: { name: 'Standard_LRS' }
  kind: 'StorageV2'
  properties: {
    allowSharedKeyAccess: false
    allowBlobPublicAccess: false
    minimumTlsVersion: 'TLS1_2'
    supportsHttpsTrafficOnly: true
  }
}

resource blobService 'Microsoft.Storage/storageAccounts/blobServices@2023-05-01' = if (!sqliteless) {
  parent: storage
  name: 'default'
}

resource replica 'Microsoft.Storage/storageAccounts/blobServices/containers@2023-05-01' = if (!sqliteless) {
  parent: blobService
  name: replicaContainer
}

resource replicaWrite 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (!sqliteless) {
  name: guid(resourceId('Microsoft.Storage/storageAccounts', storageAccountName), identity.id, roleBlobDataContributor)
  scope: storage
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleBlobDataContributor)
    principalId: identity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource vaultCreate 'Microsoft.KeyVault/vaults@2023-07-01' = if (createVault) {
  name: vault
  location: location
  properties: {
    tenantId: tenantId
    sku: { family: 'A', name: 'standard' }
    enableRbacAuthorization: true
    accessPolicies: []
    enableSoftDelete: true
    softDeleteRetentionInDays: 90
    enablePurgeProtection: true
  }
}

resource keyVault 'Microsoft.KeyVault/vaults@2023-07-01' existing = {
  name: vault
}

resource vaultSecretsOfficer 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(keyVault.id, identity.id, roleSecretsOfficer)
  scope: keyVault
  dependsOn: [vaultCreate]
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleSecretsOfficer)
    principalId: identity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource vaultCryptoOfficer 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(keyVault.id, identity.id, roleCryptoOfficer)
  scope: keyVault
  dependsOn: [vaultCreate]
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleCryptoOfficer)
    principalId: identity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

// The sandbox group of the MCP hosts. No managed identity: code in a sandbox must not get a token.
#disable-next-line BCP081
resource sandboxGroup 'Microsoft.App/sandboxGroups@2026-07-01' = if (mcpHosts) {
  name: mcpHosts ? mcpHostsGroup : 'none'
  location: location
  properties: {}
}

// Switchboard makes, resumes and reads the sandboxes of the hosts (the data plane of the group).
resource sandboxGroupDataOwner 'Microsoft.Authorization/roleAssignments@2022-04-01' = if (mcpHosts) {
  name: guid(resourceGroup().id, mcpHostsGroup, identity.id, roleSandboxGroupDataOwner)
  scope: sandboxGroup
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleSandboxGroupDataOwner)
    principalId: identity.properties.principalId
    principalType: 'ServicePrincipal'
  }
}

resource app 'Microsoft.App/containerApps@2024-03-01' = if (deployApp) {
  name: appName
  location: location
  identity: { type: 'UserAssigned', userAssignedIdentities: union({ '${identity.id}': {} }, toObject(upstreamIdentityIds, id => string(id), id => {})) }
  properties: {
    managedEnvironmentId: environmentId
    configuration: {
      activeRevisionsMode: 'Single'
      ingress: { external: true, targetPort: 8080, transport: 'auto', allowInsecure: false }
      secrets: concat(
        [{ name: 'seal-key', keyVaultUrl: '${vaultUri}secrets/${sealSecret}', identity: identity.id }],
        staticSecretRefs,
        mcpSecrets,
        platformSecrets,
        storeSecrets
      )
    }
    template: {
      containers: concat([
        {
          name: 'switchboard'
          image: image
          resources: { cpu: json(cpu), memory: memory }
          env: concat(
            [
              { name: 'SWITCHBOARD_TENANT_ID', value: tenantId }
              { name: 'SWITCHBOARD_AUDIENCE', value: 'api://${entraApiClientId}' }
              { name: 'SWITCHBOARD_PUBLIC_URL', value: publicAddress }
            ],
            empty(sandAppId) ? [] : [{ name: 'SWITCHBOARD_SAND_APP_ID', value: sandAppId }],
            empty(webClientId) ? [] : [{ name: 'SWITCHBOARD_WEB_CLIENT_ID', value: webClientId }],
            [{ name: 'SWITCHBOARD_SECRETS_VAULT', value: vaultUri }],
            empty(identities) ? [] : [{ name: 'SWITCHBOARD_IDENTITIES', value: identities }],
            sqliteless ? [] : [{ name: 'SWITCHBOARD_DB', value: '${dataPath}/switchboard.db' }],
            [
              { name: 'SWITCHBOARD_CONFIG_JSON', value: seedConfig }
              { name: 'SWITCHBOARD_AUDIT_DAYS', value: string(auditDays) }
              { name: 'SWITCHBOARD_SEAL_KEY', secretRef: 'seal-key' }
            ],
            staticSecretEnv,
            storeEnv,
            [
              // The Azure SDK and Litestream use this value to select the identity.
              { name: 'AZURE_CLIENT_ID', value: identity.properties.clientId }
              { name: 'SWITCHBOARD_IMAGE_TAG', value: tag }
            ],
            mcpHostsEnv,
            platformEnv
          )
          volumeMounts: sqliteless ? [] : [{ volumeName: 'data', mountPath: dataPath }]
          probes: [
            // Ready: reads work. A new revision gets traffic before it is the writer, and holds the writes.
            { type: 'Startup', httpGet: { path: '/ready', port: 8080 }, periodSeconds: 3, failureThreshold: 40 }
            { type: 'Liveness', tcpSocket: { port: 8080 }, periodSeconds: 30 }
            { type: 'Readiness', httpGet: { path: '/ready', port: 8080 }, periodSeconds: 5 }
          ]
        }
      ], adoMcpContainers, mcpTunnelContainers)
      volumes: sqliteless ? [] : [{ name: 'data', storageType: 'EmptyDir' }]
      // Time for the last sync to Blob Storage and for the release of the lease.
      terminationGracePeriodSeconds: 30
      // One replica at most. During a deploy two revisions run together: the blob lease selects the writer.
      scale: {
        minReplicas: minReplicas
        maxReplicas: 1
        rules: [{ name: 'http', http: { metadata: { concurrentRequests: '50' } } }]
      }
    }
  }
  dependsOn: [replicaWrite, vaultCreate, vaultSecretsOfficer, vaultCryptoOfficer, sandboxGroupDataOwner]
}

output identityId string = identity.id
output identityPrincipalId string = identity.properties.principalId
output identityClientId string = identity.properties.clientId
output storageName string = sqliteless ? '' : storageAccountName
output vaultName string = vault
output vaultUri string = vaultUri
output fqdn string = deployApp ? app!.properties.configuration.ingress.fqdn : ''
output url string = deployApp ? 'https://${app!.properties.configuration.ingress.fqdn}' : ''
output publicUrl string = deployApp ? publicAddress : ''
output sandboxGroupName string = mcpHostsGroup
output mcpUrl string = deployApp ? 'https://${app!.properties.configuration.ingress.fqdn}/mcp' : ''
