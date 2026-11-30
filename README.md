# aksmonitor

*The  AKS console.*

aksmonitor is a browser-based console for Azure Kubernetes Service that runs on **Azure App Service (Node.js 22)**. It replaces the day-to-day jobs of Headlamp and Lens: see what is running, find what is broken, read logs, and (optionally) take a few safe actions. It adds the governance idea Lens is now promoting for AI agents: every user and every AI request has an identity, a policy, and an audit trail.

No build step, no database, three runtime dependencies (`express`, `@azure/identity`, `yaml`).

## Try it with mock data

No Azure subscription, cluster or sign-in is needed. Node.js 20+:

    npm install
    npm run mock

Open http://127.0.0.1:8765. The console runs against three fictional clusters:

* **aks-demo-dev** (Flux): a deployment crash-looping after a database password rotation, a rollout stuck on an image tag that was never pushed, a pod too large to schedule, a node that stopped reporting, a container that keeps being OOM-killed, a failing CronJob, and Flux objects that fail.
* **aks-demo-stg** (Argo CD, private): mostly healthy, with one app out of sync and one degraded. Its Kubernetes RBAC refuses Secrets and pod deletes, so you can see how the console reports a refusal.
* **aks-demo-sandbox**: stopped, so its API server does not answer.

Only the edges are fake: the Kubernetes API server, cluster discovery, Resource Graph (Defender findings) and the AI model. Everything else runs the production code: resource tables, overview, redaction, logs, image digest matching and the audit log. Actions work and change the in-memory clusters over the next few seconds: pods start, crash and terminate, and an Argo CD sync rolls out the new image. Everything resets when you stop the server. `--port` changes the port.

You are `dev@localhost`, an operator with actions on. The mock respects `DEV_ROLE`, `READ_ONLY`, `NAMESPACE_ALLOWLIST`, `LOGS_ENABLED` and `MAX_REPLICAS` from your environment, so you can preview governance settings, for example `$env:DEV_ROLE='viewer'; npm run mock` in PowerShell. It blocks every outbound request, so it never contacts Azure, a cluster or an AI provider, even with credentials loaded. The `mock/` folder is not part of the deployment package.

## What you get

| Area | What it does |
| --- | --- |
| Clusters | Finds every AKS cluster in the subscriptions or resource groups you configure. Switch with a dropdown. |
| Overview | Nodes ready, pod health, degraded deployments, warning events, CPU and memory (usage, requests, allocatable), and a one-square-per-pod field you can click into. |
| Resources | Nodes, pods, deployments, statefulsets, daemonsets, jobs, cronjobs, services, ingresses, configmaps, secrets, volume claims, volumes, namespaces, events. Sort, filter, auto-refresh. |
| Detail drawer | YAML (noise and secrets removed), events, live or snapshot logs with container, previous-run and follow options. |
| Actions | Rolling restart, scale, delete pod. Off by default; operators only; a reason is required and recorded. |
| AI diagnosis | Optional. Collects status, events and logs, scrubs credentials, and asks Azure OpenAI or Anthropic what is wrong. Read-only: the model has no tools and cannot run anything. |
| Audit log | Every view of a resource, log read, AI request and action. Visible to operators in the UI and written as JSON to the App Service log stream. |

**GitOps:** Flux Kustomizations, HelmReleases, Git and Helm repositories, and Argo CD Applications, with their ready/sync/health state and failure message. Operators can trigger a Flux reconcile or an Argo CD refresh or sync (prune off). Each one needs a reason and is audited. The API version is discovered per cluster, and the pages say so plainly when Flux or Argo CD is not installed.

**Vulnerabilities:** findings from Microsoft Defender for Containers (Azure Resource Graph, queried as the signed-in user) matched to the pods running each image by manifest digest. Shows critical/high/medium/low and fixable counts per running image and a CVE list per image. Needs Defender for Containers on the subscriptions holding your registries, and Reader or Security Reader there. Only Azure Container Registry images are scanned; others show as "Not scanned".

**Hotbar:** pin clusters and resources (star next to the cluster picker, Pin in the details panel) and jump anywhere with Ctrl+K / Cmd+K. Pins are kept in the browser.

**Not included** (use `kubectl`, Headlamp or Lens for these): exec terminal, port-forward, Helm, CRD browsing, editing YAML in place, and push-based live updates (the UI polls).

## How it works

```
Browser ──Entra sign-in (Easy Auth)──▶ App Service (this app)
                                          │  signed-in user (on-behalf-of token exchange)
                                          ├─▶ ARM: list clusters, get API server address + CA
                                          └─▶ AKS API server, using an Entra token for the user
```

* Users sign in to App Service with Microsoft Entra ID. Their group membership decides viewer or operator.
* The app talks to Azure and to every cluster **as the signed-in user**. Easy Auth's token store hands the app the user's access token, which it exchanges on-behalf-of the user for ARM and AKS tokens. The user's own Azure and Kubernetes RBAC is the hard ceiling: if they cannot `delete pods` with kubectl, they cannot do it through the console either, whatever the UI says.
* The web app's managed identity is only used for Azure OpenAI (AI diagnosis).
* Only a fixed list of resource types can be requested. It is not a generic Kubernetes proxy.

## Deploy

You need: an AKS cluster with **Microsoft Entra ID integration** enabled, Azure CLI, and rights to create an app registration.

### 1. Entra app registration and groups

```bash
APP_NAME=<globally-unique-name>
APP_ID=$(az ad app create --display-name "aksmonitor" --sign-in-audience AzureADMyOrg \
  --web-redirect-uris "https://$APP_NAME.azurewebsites.net/.auth/login/aad/callback" \
  --enable-id-token-issuance true --query appId -o tsv)
az ad sp create --id $APP_ID
az ad app update --id $APP_ID --set groupMembershipClaims=SecurityGroup   # emit group IDs in the token
SECRET=$(az ad app credential reset --id $APP_ID --display-name console --query password -o tsv)

# Expose a "user_impersonation" scope so Easy Auth can get a token for this app.
SCOPE_ID=$(python3 -c 'import uuid; print(uuid.uuid4())')
az ad app update --id $APP_ID --identifier-uris api://$APP_ID --set api="{\"oauth2PermissionScopes\":[{\"id\":\"$SCOPE_ID\",\"value\":\"user_impersonation\",\"type\":\"User\",\"isEnabled\":true,\"adminConsentDisplayName\":\"Use aksmonitor\",\"adminConsentDescription\":\"Use aksmonitor as the signed-in user\",\"userConsentDisplayName\":\"Use aksmonitor\",\"userConsentDescription\":\"Use aksmonitor as you\"}]}"

# Delegated permissions the app needs to act on-behalf-of the user, then admin consent.
ARM=797f4846-ba00-4fd7-ba43-dac1f8f63013   # Azure Service Management
AKS=6dae42f8-4368-4678-94ff-3960e28e3630   # Azure Kubernetes Service AAD Server
scope() { az ad sp show --id $1 --query "oauth2PermissionScopes[?value=='$2'].id" -o tsv; }
az ad app permission add --id $APP_ID --api $APP_ID --api-permissions $SCOPE_ID=Scope
az ad app permission add --id $APP_ID --api $ARM --api-permissions $(scope $ARM user_impersonation)=Scope
az ad app permission add --id $APP_ID --api $AKS --api-permissions $(scope $AKS user.read)=Scope
az ad app permission admin-consent --id $APP_ID
```

From PowerShell, or for an existing registration, `./infra/configure-app-registration.ps1 -ClientId <client-id>` does the scope, permissions and consent steps above in one go (safe to re-run). For a web app not deployed with `infra/main.bicep`, follow it with `./infra/configure-auth.ps1`.

Create two Entra security groups (for example `aksmonitor-viewers`, `aksmonitor-operators`) and note their object IDs. If your users belong to hundreds of groups, Entra omits the groups claim; use `groupMembershipClaims=ApplicationGroup` and assign the two groups to the enterprise application instead.

### 2. Create the web app

```bash
az group create -n rg-aksmonitor -l <region>
az deployment group create -g rg-aksmonitor -f infra/main.bicep -p \
  appName=$APP_NAME aksSubscriptionIds=<subscription-id> \
  viewerGroupIds=<viewer-group-id> operatorGroupIds=<operator-group-id> \
  entraClientId=$APP_ID entraClientSecret=$SECRET
```

Optional parameters: `aksResourceGroups`, `vnetIntegrationSubnetId`, `azureOpenAiEndpoint` + `azureOpenAiDeployment`, `logAnalyticsWorkspaceId`, `skuName`, `allowAllAuthenticated`.

### 3. Let your users see the cluster (Azure side)

Run this once per group (viewers and operators):

```bash
./infra/grant-access.sh <group-object-id> <aks-name> <aks-resource-group>
```

This grants Reader on the cluster's resource group and "Azure Kubernetes Service Cluster User Role" on the cluster. Users who already have these roles (for example through `kubectl` access) need nothing extra.

### 4. Let your users see workloads (Kubernetes side)

Put the viewer group's object ID into `infra/k8s-rbac-read.yaml` (replace `GROUP_OBJECT_ID`) and apply it:

```bash
az aks get-credentials -n <aks-name> -g <aks-resource-group>
kubectl apply -f infra/k8s-rbac-read.yaml
```

That role can read workloads, logs, events and metrics, and **cannot read Secret contents**. To enable actions later, apply `infra/k8s-rbac-actions.yaml` bound to the operator group and set `READ_ONLY=false`. If you use Azure RBAC for Kubernetes instead of YAML, "Azure Kubernetes Service RBAC Reader" is the equivalent read role (it also hides Secrets).

### 5. Deploy the code

```bash
zip -r aksmonitor.zip . -x "node_modules/*" ".git/*" "mock/*"
az webapp deploy -g rg-aksmonitor -n $APP_NAME --src-path aksmonitor.zip --type zip
```

App Service runs `npm install` and `npm start`. Pushes to `main` deploy to `app-aksmonitor-aihub-uks` through `.github/workflows/main_app-aksmonitor-aihub-uks.yml` (self-hosted VNet runner, runner managed identity). `azure-pipelines.yml` is an alternative for Azure DevOps.

Open `https://<app>.azurewebsites.net` and sign in.

## Configuration

| Setting | Default | Purpose |
| --- | --- | --- |
| `AZURE_SUBSCRIPTION_IDS` | all readable | Subscriptions to scan for clusters. |
| `AKS_RESOURCE_GROUPS` | all | Limit discovery to these groups; lets you grant Reader per group instead of per subscription. |
| `CLUSTERS_JSON` | none | Extra clusters ARM can't list: `[{"name":"x","server":"https://...","caData":"<base64 CA>"}]`. |
| `SECURITY_SUBSCRIPTION_IDS` | all readable | Subscriptions holding the container registries Defender scans (limits the Resource Graph query). |
| `READ_ONLY` | `true` | Master switch for all actions. |
| `OPERATOR_GROUP_IDS` / `VIEWER_GROUP_IDS` | empty | Entra group object IDs. With neither set, **everyone is denied** (fail closed). `ALLOW_ALL_AUTHENTICATED=true` lets any signed-in user view. |
| `NAMESPACE_ALLOWLIST` | all | Comma separated namespaces the console may show. |
| `LOGS_ENABLED` | `true` | Turn log access off entirely. |
| `MAX_REPLICAS` | `50` | Upper bound for the scale action. |
| `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_DEPLOYMENT`, `AZURE_OPENAI_API_KEY` | none | AI diagnosis via Azure OpenAI. Without a key it uses the managed identity (grant "Cognitive Services OpenAI User"). |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_MODEL` | none, `claude-sonnet-5-5` | AI diagnosis via Anthropic instead. |

## Private clusters

App Service must be able to reach the API server. Use regional VNet integration (`vnetIntegrationSubnetId`) into a subnet that can route to the cluster, and make sure the private DNS zone for the cluster is linked to that VNet. The app shows a clear error when the API server does not answer.

## Local development

```bash
az login
cp .env.example .env     # then export the variables, or run: set -a; . ./.env; set +a
npm install
npm start                # http://localhost:8080
npm test
```

Locally there is no Easy Auth, so you act as `dev@localhost` with the role in `DEV_ROLE`, and Azure and cluster calls use your `az login` session. `npm run local` loads `.env` for you. On App Service a request without an authenticated identity is rejected.

## Troubleshooting

| Symptom | Likely cause |
| --- | --- |
| "No clusters found" | Missing Reader on the subscription or resource group, or wrong `AZURE_SUBSCRIPTION_IDS`. |
| "The cluster rejected this app's identity" | Cluster is not Entra-integrated, or the user has no Kubernetes RBAC (step 4). |
| "No signed-in user token" | The Easy Auth token store is off, or the login scope `api://<client-id>/user_impersonation` is missing. Redeploy `infra/main.bicep`. |
| "Your sign-in token is for …, not this app" or AADSTS50013 | Easy Auth is handing over a Microsoft Graph token. For an app not deployed with `infra/main.bicep`, run `infra/configure-auth.ps1`, then sign out at `/.auth/logout` and back in. |
| "…has not been granted consent…" | Admin consent for the ARM and AKS delegated permissions is missing (step 1). |
| Some overview panels say data could not be read | The Kubernetes role lacks a resource (for example metrics). The rest of the page still works. |
| "Forbidden by the cluster (Kubernetes RBAC)" on Secrets | Working as designed. |
| Logs stop after a few minutes in Follow mode | Azure closes idle HTTP connections after about 4 minutes. Select Load logs to resume. |
| 403 "You are not in a group…" | The user is not in a viewer or operator group, or the app registration does not emit the groups claim. |
