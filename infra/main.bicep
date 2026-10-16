// Deploys aksmonitor to Azure App Service (Linux, Node 22) with a system-assigned managed identity,
// optional Microsoft Entra sign-in (Easy Auth), optional VNet integration and optional log shipping.
targetScope = 'resourceGroup'

@description('Globally unique web app name. The site will be https://<name>.azurewebsites.net')
param appName string

param location string = resourceGroup().location

@allowed(['B1', 'B2', 'B3', 'S1', 'S2', 'P0v3', 'P1v3'])
@description('App Service plan size. B1 is enough for a small team.')
param skuName string = 'B1'

@description('Comma separated subscription IDs that contain the AKS clusters to manage.')
param aksSubscriptionIds string

@description('Optional comma separated resource groups to limit discovery to (lets you grant Reader at resource-group scope only).')
param aksResourceGroups string = ''

@description('Keep true until you have reviewed the Kubernetes RBAC granted to the app identity.')
param readOnly bool = true

@description('Entra group object IDs allowed to run actions and read the audit log.')
param operatorGroupIds string = ''

@description('Entra group object IDs allowed to view clusters.')
param viewerGroupIds string = ''

@description('Give every signed-in user the viewer role. Only safe with "Assignment required" on the enterprise app, which limits who can sign in.')
param allowAllAuthenticated bool = false

@description('Client ID of the Entra app registration used for sign-in. Leave empty to configure Authentication yourself (required before real use).')
param entraClientId string = ''

@secure()
@description('Client secret of the Entra app registration.')
param entraClientSecret string = ''

@description('Tenant ID for sign-in. Defaults to the deployment tenant.')
param entraTenantId string = ''

@description('Optional subnet resource ID for regional VNet integration (required to reach private AKS API servers). The subnet must be delegated to Microsoft.Web/serverFarms.')
param vnetIntegrationSubnetId string = ''

@description('Optional Azure OpenAI endpoint, e.g. https://my-aoai.openai.azure.com. Grant the app identity "Cognitive Services OpenAI User".')
param azureOpenAiEndpoint string = ''
param azureOpenAiDeployment string = ''

@description('Optional Log Analytics workspace resource ID for console, HTTP and audit logs.')
param logAnalyticsWorkspaceId string = ''

var tenantId = empty(entraTenantId) ? tenant().tenantId : entraTenantId

var baseSettings = [
  { name: 'SCM_DO_BUILD_DURING_DEPLOYMENT', value: 'true' }
  { name: 'AZURE_SUBSCRIPTION_IDS', value: aksSubscriptionIds }
  { name: 'AKS_RESOURCE_GROUPS', value: aksResourceGroups }
  { name: 'READ_ONLY', value: string(readOnly) }
  { name: 'OPERATOR_GROUP_IDS', value: operatorGroupIds }
  { name: 'VIEWER_GROUP_IDS', value: viewerGroupIds }
  { name: 'ALLOW_ALL_AUTHENTICATED', value: string(allowAllAuthenticated) }
  // Used for the on-behalf-of exchange: cluster calls run as the signed-in user.
  { name: 'ENTRA_TENANT_ID', value: tenantId }
  { name: 'ENTRA_CLIENT_ID', value: entraClientId }
]
var secretSettings = empty(entraClientSecret) ? [] : [
  { name: 'MICROSOFT_PROVIDER_AUTHENTICATION_SECRET', value: entraClientSecret }
]
var aiSettings = (empty(azureOpenAiEndpoint) || empty(azureOpenAiDeployment)) ? [] : [
  { name: 'AZURE_OPENAI_ENDPOINT', value: azureOpenAiEndpoint }
  { name: 'AZURE_OPENAI_DEPLOYMENT', value: azureOpenAiDeployment }
]

resource plan 'Microsoft.Web/serverfarms@2023-12-01' = {
  name: '${appName}-plan'
  location: location
  kind: 'linux'
  sku: { name: skuName }
  properties: { reserved: true }
}

resource app 'Microsoft.Web/sites@2023-12-01' = {
  name: appName
  location: location
  kind: 'app,linux'
  identity: { type: 'SystemAssigned' }
  properties: {
    serverFarmId: plan.id
    httpsOnly: true
    clientAffinityEnabled: false
    virtualNetworkSubnetId: empty(vnetIntegrationSubnetId) ? null : vnetIntegrationSubnetId
    vnetRouteAllEnabled: !empty(vnetIntegrationSubnetId)
    siteConfig: {
      linuxFxVersion: 'NODE|22-lts'
      alwaysOn: true
      http20Enabled: true
      minTlsVersion: '1.2'
      ftpsState: 'Disabled'
      healthCheckPath: '/healthz'
      appSettings: concat(baseSettings, secretSettings, aiSettings)
    }
  }
}

// Microsoft Entra sign-in. Every request except the health probe must be authenticated.
resource auth 'Microsoft.Web/sites/config@2023-12-01' = if (!empty(entraClientId)) {
  parent: app
  name: 'authsettingsV2'
  properties: {
    platform: { enabled: true, runtimeVersion: '~1' }
    globalValidation: {
      requireAuthentication: true
      unauthenticatedClientAction: 'RedirectToLoginPage'
      redirectToProvider: 'azureactivedirectory'
      excludedPaths: ['/healthz']
    }
    identityProviders: {
      azureActiveDirectory: {
        enabled: true
        registration: {
          openIdIssuer: '${environment().authentication.loginEndpoint}${tenantId}/v2.0'
          clientId: entraClientId
          clientSecretSettingName: 'MICROSOFT_PROVIDER_AUTHENTICATION_SECRET'
        }
        // Ask for a token whose audience is this app, so the app can exchange it on-behalf-of the
        // user for Azure Resource Manager and AKS tokens. offline_access lets /.auth/refresh renew it.
        login: { loginParameters: ['scope=openid profile email offline_access api://${entraClientId}/user_impersonation'] }
        validation: { allowedAudiences: ['api://${entraClientId}', entraClientId] }
      }
    }
    // The token store is what injects X-MS-TOKEN-AAD-ACCESS-TOKEN into each request.
    login: { tokenStore: { enabled: true } }
  }
}

resource diag 'Microsoft.Insights/diagnosticSettings@2021-05-01-preview' = if (!empty(logAnalyticsWorkspaceId)) {
  name: 'to-log-analytics'
  scope: app
  properties: {
    workspaceId: logAnalyticsWorkspaceId
    logs: [
      { category: 'AppServiceConsoleLogs', enabled: true }
      { category: 'AppServiceHTTPLogs', enabled: true }
      { category: 'AppServiceAuditLogs', enabled: true }
    ]
  }
}

output hostName string = app.properties.defaultHostName
// The managed identity is only used for app-level services (Azure OpenAI). Cluster access uses the signed-in user.
output principalId string = app.identity.principalId
output authConfigured bool = !empty(entraClientId)
