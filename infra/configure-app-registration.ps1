# Prepares the Entra app registration behind aksmonitor's Easy Auth for the on-behalf-of flow:
#   - Application ID URI api://<client-id> with a delegated "user_impersonation" scope
#   - delegated permissions: Azure Service Management (user_impersonation) and
#     Azure Kubernetes Service AAD Server (user.read), keeping any existing permissions
#   - admin consent (needs Cloud Application Administrator or Global Administrator)
# Safe to re-run. Afterwards run infra/configure-auth.ps1.
#   ./infra/configure-app-registration.ps1 -ClientId c9f96ca3-dd44-4998-aca2-6433da62dc82
param(
  [Parameter(Mandatory)] [string] $ClientId,
  [switch] $SkipConsent
)
$ErrorActionPreference = 'Stop'

$ARM = '797f4846-ba00-4fd7-ba43-dac1f8f63013' # Azure Service Management
$AKS = '6dae42f8-4368-4678-94ff-3960e28e3630' # Azure Kubernetes Service AAD Server

$app = az ad app show --id $ClientId | ConvertFrom-Json
Write-Host "App registration: $($app.displayName) ($ClientId)"

function Get-ScopeId([string] $resourceAppId, [string] $value) {
  $id = az ad sp show --id $resourceAppId --query "oauth2PermissionScopes[?value=='$value'].id | [0]" -o tsv
  if (-not $id) { throw "Scope '$value' not found on service principal $resourceAppId." }
  return $id
}

# 1. Expose api://<client-id>/user_impersonation (reuse the scope id if it already exists).
$scopes = @($app.api.oauth2PermissionScopes)
$own = $scopes | Where-Object { $_.value -eq 'user_impersonation' }
if (-not $own) {
  $own = [pscustomobject]@{
    id = [guid]::NewGuid().ToString(); value = 'user_impersonation'; type = 'User'; isEnabled = $true
    adminConsentDisplayName = 'Use aksmonitor'; adminConsentDescription = 'Use aksmonitor as the signed-in user'
    userConsentDisplayName = 'Use aksmonitor'; userConsentDescription = 'Use aksmonitor as you'
  }
  $scopes += $own
}
$identifierUris = @($app.identifierUris) + "api://$ClientId" | Where-Object { $_ } | Select-Object -Unique

# 2. Delegated permissions, merged into what is already there.
$wanted = @{
  $ClientId = $own.id
  $ARM      = Get-ScopeId $ARM 'user_impersonation'
  $AKS      = Get-ScopeId $AKS 'user.read'
}
$rra = @($app.requiredResourceAccess | Where-Object { $_ })
foreach ($resource in $wanted.Keys) {
  $entry = $rra | Where-Object { $_.resourceAppId -eq $resource }
  if (-not $entry) {
    $entry = [pscustomobject]@{ resourceAppId = $resource; resourceAccess = @() }
    $rra += $entry
  }
  if (-not ($entry.resourceAccess | Where-Object { $_.id -eq $wanted[$resource] })) {
    $entry.resourceAccess = @($entry.resourceAccess) + [pscustomobject]@{ id = $wanted[$resource]; type = 'Scope' }
  }
}

# The scope must exist before requiredResourceAccess can point at it, so patch in two steps.
$url = "https://graph.microsoft.com/v1.0/applications/$($app.id)"
$body = Join-Path ([IO.Path]::GetTempPath()) "app-$ClientId.json"
@{ identifierUris = @($identifierUris); api = @{ oauth2PermissionScopes = @($scopes) } } |
  ConvertTo-Json -Depth 10 | Set-Content -Path $body -Encoding utf8
az rest --method patch --url $url --headers 'Content-Type=application/json' --body "@$body" --output none
@{ requiredResourceAccess = @($rra) } | ConvertTo-Json -Depth 10 | Set-Content -Path $body -Encoding utf8
az rest --method patch --url $url --headers 'Content-Type=application/json' --body "@$body" --output none
Remove-Item $body
Write-Host "Exposed api://$ClientId/user_impersonation and added ARM + AKS delegated permissions."

# 3. Admin consent so users are not prompted (and so tenants that block user consent work).
if (-not $SkipConsent) {
  Start-Sleep -Seconds 10 # Entra needs a moment before consent sees the new permissions
  az ad app permission admin-consent --id $ClientId
  Write-Host 'Admin consent granted.'
}
Write-Host 'Next: ./infra/configure-auth.ps1 -ResourceGroup <rg> -AppName <web-app>'
