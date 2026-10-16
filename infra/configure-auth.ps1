# Configures App Service Authentication (Easy Auth) on an existing aksmonitor web app so the
# signed-in user's token can be exchanged on-behalf-of them for ARM and AKS tokens.
# infra/main.bicep does the same for new deployments; use this for apps created by hand.
#   ./infra/configure-auth.ps1 -ResourceGroup rg-techops-aihub-uks -AppName app-aksmonitor-aihub-uks
param(
  [Parameter(Mandatory)] [string] $ResourceGroup,
  [Parameter(Mandatory)] [string] $AppName
)
$ErrorActionPreference = 'Stop'

$siteId = az webapp show -g $ResourceGroup -n $AppName --query id -o tsv
if (-not $siteId) { throw "Web app $AppName not found in $ResourceGroup." }
$url = "https://management.azure.com$siteId/config/authsettingsV2?api-version=2023-12-01"
$auth = az rest --method get --url $url | ConvertFrom-Json

$aad = $auth.properties.identityProviders.azureActiveDirectory
$clientId = $aad.registration.clientId
if (-not $clientId) { throw 'Microsoft Entra sign-in is not configured on this app. Add the identity provider first.' }
Write-Host "App registration: $clientId"

# 1. The app registration must expose the scope Easy Auth will ask for.
$scopes = az ad app show --id $clientId --query "api.oauth2PermissionScopes[].value" -o tsv
if ($scopes -notcontains 'user_impersonation') {
  Write-Warning "The app registration does not expose 'user_impersonation'. Run the 'Expose a user_impersonation scope' commands in README step 1 first."
}

# 2. Ask for a token whose audience is this app (offline_access lets /.auth/refresh renew it).
$loginParameters = @("scope=openid profile email offline_access api://$clientId/user_impersonation")
if ($aad.PSObject.Properties.Name -notcontains 'login') { $aad | Add-Member -NotePropertyName login -NotePropertyValue ([pscustomobject]@{}) }
$aad.login | Add-Member -NotePropertyName loginParameters -NotePropertyValue $loginParameters -Force

# 3. Accept both v1 (api://...) and v2 (client id) audiences.
if ($aad.PSObject.Properties.Name -notcontains 'validation') { $aad | Add-Member -NotePropertyName validation -NotePropertyValue ([pscustomobject]@{}) }
$aad.validation | Add-Member -NotePropertyName allowedAudiences -NotePropertyValue @("api://$clientId", $clientId) -Force

# 4. The token store injects X-MS-TOKEN-AAD-ACCESS-TOKEN; /healthz stays reachable for probes.
$auth.properties.login | Add-Member -NotePropertyName tokenStore -NotePropertyValue ([pscustomobject]@{ enabled = $true }) -Force
$gv = $auth.properties.globalValidation
$excluded = @($gv.excludedPaths) + '/healthz' | Where-Object { $_ } | Select-Object -Unique
$gv | Add-Member -NotePropertyName excludedPaths -NotePropertyValue @($excluded) -Force

$body = Join-Path ([IO.Path]::GetTempPath()) "authsettings-$AppName.json"
$auth | Select-Object properties | ConvertTo-Json -Depth 20 | Set-Content -Path $body -Encoding utf8
az rest --method put --url $url --body "@$body" --output none
Remove-Item $body

Write-Host 'Easy Auth updated. Sign out at /.auth/logout and sign in again to get a token for this app.'
