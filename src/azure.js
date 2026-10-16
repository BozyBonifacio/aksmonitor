'use strict';
const { AsyncLocalStorage } = require('async_hooks');
const { DefaultAzureCredential, OnBehalfOfCredential } = require('@azure/identity');
const YAML = require('yaml');
const cfg = require('./config');

// Entra ID application ID of the AKS "server" app; tokens for it are accepted by every
// AAD-integrated AKS API server.
const AKS_SCOPE = '6dae42f8-4368-4678-94ff-3960e28e3630/.default';
const ARM_SCOPE = 'https://management.azure.com/.default';
const ARM_API = '2024-05-01';

// On App Service this is the managed identity (used only for app-level services such as Azure
// OpenAI). Locally it is your `az login` session, which also stands in for the signed-in user.
const credential = new DefaultAzureCredential({ managedIdentityClientId: cfg.managedIdentityClientId });
const tokens = new Map();

async function cachedToken(key, fetchToken) {
  const hit = tokens.get(key);
  if (hit && hit.exp - Date.now() > 120_000) return hit.token;
  const t = await fetchToken();
  for (const [k, v] of tokens) if (v.exp <= Date.now()) tokens.delete(k);
  tokens.set(key, { token: t.token, exp: t.expiresOnTimestamp });
  return t.token;
}

/** Token for the app's own identity. */
const getToken = (scope) => cachedToken(`app|${scope}`, () => credential.getToken(scope));

// ---- Signed-in user ------------------------------------------------------------------------
// ARM and AKS calls run as the user who made the request, so their own Azure and Kubernetes
// RBAC decides what they can see and do. auth.js stores { key, assertion } for each request.

const currentUser = new AsyncLocalStorage();
const runAsUser = (user, fn) => currentUser.run(user, fn);
const userKey = () => (currentUser.getStore() || {}).key || 'local';

// Token failures concern the user, not one cluster, so discovery surfaces them instead of skipping.
const tokenError = (message, status) => Object.assign(new Error(message), { status, tokenError: true });

function oboError(err) {
  const msg = String(err.message || err);
  // AADSTS500133: the Easy Auth token expired. 401 makes the SPA refresh the session.
  if (/AADSTS500133|AADSTS50173|AADSTS700082/.test(msg)) return tokenError('Your sign-in expired. Refreshing your session…', 401);
  if (/AADSTS65001/.test(msg)) return tokenError('The aksmonitor app registration has not been granted consent for Azure Resource Manager / AKS. Ask an admin to grant admin consent (see README).', 502);
  return tokenError(`Could not get a token for your account: ${msg.split('\n')[0].slice(0, 300)}`, 502);
}

// Easy Auth already validated the token; we only read its audience for a clearer error.
function audience(jwt) {
  try {
    return JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8')).aud;
  } catch {
    return null;
  }
}

async function getUserToken(scope) {
  const user = currentUser.getStore();
  if (!user || !user.assertion) {
    if (cfg.isAppService) throw tokenError('No signed-in user token. Enable the Easy Auth token store (see README).', 401);
    return cachedToken(`local|${scope}`, async () => {
      try {
        return await credential.getToken(scope);
      } catch (err) {
        console.error('[azure] Local credential failed:', err.message);
        throw tokenError('Could not get a token from your local Azure sign-in. Run "az login" and try again.', 502);
      }
    });
  }
  return cachedToken(`${user.key}|${scope}`, async () => {
    const { tenantId, clientId, clientSecret } = cfg.entra;
    // Without a login scope, Easy Auth hands over a Microsoft Graph token, which can't be
    // exchanged (AADSTS50013). Say so plainly instead of surfacing the raw Entra error.
    const aud = audience(user.assertion);
    if (aud && clientId && aud !== clientId && aud !== `api://${clientId}`) {
      throw tokenError(`Your sign-in token is for ${aud}, not this app. Easy Auth must request the scope api://${clientId}/user_impersonation (see infra/configure-auth.ps1), then sign out and in again.`, 502);
    }
    try {
      const obo = new OnBehalfOfCredential({ tenantId: tenantId || user.tenantId, clientId, clientSecret, userAssertionToken: user.assertion });
      return await obo.getToken(scope);
    } catch (err) {
      throw oboError(err);
    }
  });
}

async function arm(pathOrUrl, { method = 'GET', body } = {}) {
  const url = pathOrUrl.startsWith('http') ? pathOrUrl : `https://management.azure.com${pathOrUrl}`;
  const res = await fetch(url, {
    method,
    headers: { authorization: `Bearer ${await getUserToken(ARM_SCOPE)}`, 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!res.ok) {
    const body = (await res.text()).slice(0, 400);
    const err = new Error(`Azure Resource Manager ${method} ${pathOrUrl.split('?')[0]} failed (${res.status}): ${body}`);
    err.status = res.status === 401 ? 502 : res.status;
    throw err;
  }
  return res.json();
}

async function armList(path) {
  const out = [];
  let next = path;
  while (next) {
    const page = await arm(next);
    out.push(...(page.value || []));
    next = page.nextLink;
  }
  return out;
}

const encodeId = (resourceId) => Buffer.from(resourceId.toLowerCase()).toString('base64url');
const decodeId = (id) => Buffer.from(id, 'base64url').toString('utf8');

// ---- Cluster discovery ---------------------------------------------------------------------

// Per user: each person only sees the clusters their own Azure RBAC allows.
const clusterCache = new Map();

async function subscriptions() {
  if (cfg.subscriptionIds.length) return cfg.subscriptionIds;
  const subs = await armList('/subscriptions?api-version=2022-12-01');
  return subs.filter((s) => s.state === 'Enabled').map((s) => s.subscriptionId);
}

async function discoverClusters() {
  const found = [];
  const suffix = `providers/Microsoft.ContainerService/managedClusters?api-version=${ARM_API}`;
  for (const sub of await subscriptions()) {
    // With AKS_RESOURCE_GROUPS set we list per resource group, so Reader on those groups is enough
    // (no subscription-wide Reader needed).
    const scopes = cfg.resourceGroups.length
      ? cfg.resourceGroups.map((rg) => `/subscriptions/${sub}/resourceGroups/${rg}/${suffix}`)
      : [`/subscriptions/${sub}/${suffix}`];
    for (const scope of scopes) {
      let items = [];
      try {
        items = await armList(scope);
      } catch (err) {
        if (err.tokenError) throw err;
        // A resource group that lives in another subscription simply 404s; keep going. With a
        // single subscription a 404 usually means a misspelt group, so say so.
        if (err.status === 404) {
          if (cfg.subscriptionIds.length === 1) console.warn(`[azure] Resource group not found: ${scope.split('/providers')[0]}`);
        } else console.error(`[azure] Could not list clusters (${scope.split('/providers')[0]}): ${err.message}`);
        continue;
      }
      for (const c of items) {
        const p = c.properties || {};
        found.push({
          id: encodeId(c.id),
          source: 'arm',
          resourceId: c.id,
          name: c.name,
          resourceGroup: c.id.split('/')[4],
          subscriptionId: sub,
          location: c.location,
          kubernetesVersion: p.currentKubernetesVersion || p.kubernetesVersion,
          powerState: p.powerState && p.powerState.code,
          provisioningState: p.provisioningState,
          aadEnabled: Boolean(p.aadProfile && p.aadProfile.managed),
          azureRbac: Boolean(p.aadProfile && p.aadProfile.enableAzureRBAC),
          localAccountsDisabled: Boolean(p.disableLocalAccounts),
          privateCluster: Boolean(p.apiServerAccessProfile && p.apiServerAccessProfile.enablePrivateCluster),
          nodePools: (p.agentPoolProfiles || []).map((a) => ({ name: a.name, count: a.count, vmSize: a.vmSize, mode: a.mode })),
        });
      }
    }
  }
  return found;
}

function staticClusters() {
  return (cfg.staticClusters || [])
    .filter((c) => c && c.name && c.server)
    .map((c) => ({ id: encodeId(`static:${c.name}`), source: 'static', name: c.name, server: c.server, caData: c.caData, location: c.location || '' }));
}

async function listClusters({ force = false } = {}) {
  const key = userKey();
  const hit = clusterCache.get(key);
  if (!force && hit && Date.now() - hit.at < 60_000) return hit.list;
  const list = [...(await discoverClusters()), ...staticClusters()].sort((a, b) => a.name.localeCompare(b.name));
  clusterCache.set(key, { at: Date.now(), list });
  return list;
}

async function findCluster(id) {
  const list = await listClusters();
  let c = list.find((x) => x.id === id);
  if (!c) c = (await listClusters({ force: true })).find((x) => x.id === id);
  if (!c) {
    const err = new Error('Cluster not found (or this identity cannot see it).');
    err.status = 404;
    throw err;
  }
  return c;
}

// ---- API server connection (endpoint + CA) -------------------------------------------------

const connCache = new Map();

async function getConnection(id) {
  const cacheKey = `${userKey()}|${id}`;
  const hit = connCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 30 * 60_000) return hit.conn;

  const cluster = await findCluster(id);
  let conn;
  if (cluster.source === 'static') {
    conn = { server: cluster.server.replace(/\/+$/, ''), ca: cluster.caData ? Buffer.from(cluster.caData, 'base64') : undefined };
  } else {
    // Needs "Azure Kubernetes Service Cluster User Role" on the cluster. We only use the
    // kubeconfig for the endpoint and CA bundle; authentication is the signed-in user's token.
    const creds = await arm(`${cluster.resourceId}/listClusterUserCredential?api-version=${ARM_API}`, { method: 'POST' });
    const kc = YAML.parse(Buffer.from(creds.kubeconfigs[0].value, 'base64').toString('utf8'));
    const c = kc.clusters[0].cluster;
    conn = {
      server: c.server.replace(/\/+$/, ''),
      ca: c['certificate-authority-data'] ? Buffer.from(c['certificate-authority-data'], 'base64') : undefined,
    };
  }
  connCache.set(cacheKey, { at: Date.now(), conn });
  return conn;
}

const getAksToken = () => getUserToken(AKS_SCOPE);

module.exports = { listClusters, findCluster, getConnection, getAksToken, getToken, runAsUser, arm, userKey };
