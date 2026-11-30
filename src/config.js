'use strict';

const bool = (v, d) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(v));
const list = (v) => (v || '').split(',').map((s) => s.trim()).filter(Boolean);
const num = (v, d) => (Number.isFinite(Number(v)) && v !== undefined && v !== '' ? Number(v) : d);

function json(v, fallback) {
  if (!v) return fallback;
  try {
    return JSON.parse(v);
  } catch {
    console.error('[config] Ignoring invalid JSON in environment variable');
    return fallback;
  }
}

const ai = (() => {
  if (process.env.AZURE_OPENAI_ENDPOINT && process.env.AZURE_OPENAI_DEPLOYMENT) {
    return {
      provider: 'azure-openai',
      endpoint: process.env.AZURE_OPENAI_ENDPOINT.replace(/\/+$/, ''),
      deployment: process.env.AZURE_OPENAI_DEPLOYMENT,
      apiKey: process.env.AZURE_OPENAI_API_KEY || '',
      apiVersion: process.env.AZURE_OPENAI_API_VERSION || '2024-10-21',
    };
  }
  if (process.env.ANTHROPIC_API_KEY) {
    return {
      provider: 'anthropic',
      apiKey: process.env.ANTHROPIC_API_KEY,
      model: process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5',
    };
  }
  return { provider: null };
})();

module.exports = {
  port: num(process.env.PORT || process.env.WEBSITES_PORT, 8080),
  isAppService: Boolean(process.env.WEBSITE_SITE_NAME),
  managedIdentityClientId: process.env.AZURE_CLIENT_ID || undefined,

  // Entra app registration behind Easy Auth. Used for the on-behalf-of exchange that turns the
  // signed-in user's token into ARM and AKS tokens. App Service sets WEBSITE_AUTH_CLIENT_ID itself.
  entra: {
    tenantId: process.env.ENTRA_TENANT_ID || '',
    clientId: process.env.ENTRA_CLIENT_ID || process.env.WEBSITE_AUTH_CLIENT_ID || '',
    clientSecret: process.env.MICROSOFT_PROVIDER_AUTHENTICATION_SECRET || '',
  },

  subscriptionIds: list(process.env.AZURE_SUBSCRIPTION_IDS),
  resourceGroups: list(process.env.AKS_RESOURCE_GROUPS).map((s) => s.toLowerCase()),
  staticClusters: json(process.env.CLUSTERS_JSON, []),
  // Subscriptions holding the container registries Defender scans. Empty = every subscription
  // the signed-in user can read.
  securitySubscriptionIds: list(process.env.SECURITY_SUBSCRIPTION_IDS),

  readOnly: bool(process.env.READ_ONLY, true),
  operatorGroups: list(process.env.OPERATOR_GROUP_IDS).map((s) => s.toLowerCase()),
  viewerGroups: list(process.env.VIEWER_GROUP_IDS).map((s) => s.toLowerCase()),
  allowAllAuthenticated: bool(process.env.ALLOW_ALL_AUTHENTICATED, false),
  devRole: process.env.DEV_ROLE === 'viewer' ? 'viewer' : 'operator',

  namespaceAllowlist: list(process.env.NAMESPACE_ALLOWLIST),
  logsEnabled: bool(process.env.LOGS_ENABLED, true),
  maxReplicas: num(process.env.MAX_REPLICAS, 50),

  ai,

  // True only when mock/run.js serves the console with fictional data. Never read from the environment.
  mock: false,
};
