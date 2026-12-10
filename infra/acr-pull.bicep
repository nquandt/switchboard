// AcrPull for an identity on a registry, in the resource group of the registry (switchboard.bicep uses it; a role
// assignment can only be made in the scope of its deployment).

param registryName string
param principalId string

var roleAcrPull = '7f951dda-4ed3-4680-a7ca-43fe172d538d'

resource registry 'Microsoft.ContainerRegistry/registries@2023-07-01' existing = {
  name: registryName
}

resource registryPull 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(registry.id, principalId, roleAcrPull)
  scope: registry
  properties: {
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', roleAcrPull)
    principalId: principalId
    principalType: 'ServicePrincipal'
  }
}
