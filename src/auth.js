'use strict';
const cfg = require('./config');
const { runAsUser } = require('./azure');

/**
 * Identity comes from App Service Authentication ("Easy Auth"), which injects the signed-in
 * user in X-MS-CLIENT-PRINCIPAL. Easy Auth strips these headers from inbound requests, so they
 * can be trusted as long as authentication is enabled on the site.
 */
function parsePrincipal(req) {
  const b64 = req.get('x-ms-client-principal');
  if (!b64) return null;
  try {
    const p = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
    const claims = p.claims || [];
    const first = (t) => (claims.find((c) => c.typ === t) || {}).val;
    return {
      name: req.get('x-ms-client-principal-name') || first('preferred_username') || first('name') || 'unknown',
      id: req.get('x-ms-client-principal-id') || first('http://schemas.microsoft.com/identity/claims/objectidentifier'),
      tenantId: first('http://schemas.microsoft.com/identity/claims/tenantid') || first('tid'),
      groups: claims.filter((c) => c.typ === 'groups').map((c) => String(c.val).toLowerCase()),
    };
  } catch {
    return null;
  }
}

const inAny = (have, want) => want.some((g) => have.includes(g));

function authenticate(req, res, next) {
  let user = parsePrincipal(req);

  if (!user) {
    if (cfg.isAppService) {
      return res.status(401).json({ error: 'Not authenticated. Turn on App Service Authentication (Entra ID) for this site.' });
    }
    user = { name: 'dev@localhost', id: 'dev', groups: [], role: cfg.devRole };
  }

  if (!user.role) {
    if (inAny(user.groups, cfg.operatorGroups)) user.role = 'operator';
    else if (inAny(user.groups, cfg.viewerGroups)) user.role = 'viewer';
    else if (cfg.allowAllAuthenticated) user.role = 'viewer';
    else {
      return res.status(403).json({
        error: 'You are not in a group that can use this console. Ask an admin to add you to the viewer or operator group.',
      });
    }
  }

  req.user = user;
  // Easy Auth's token store injects the user's access token (audience: this app). azure.js
  // exchanges it on-behalf-of the user for ARM and AKS tokens. Locally there is none and
  // azure.js falls back to your `az login` session.
  const assertion = req.get('x-ms-token-aad-access-token');
  return runAsUser({ key: user.id, tenantId: user.tenantId, assertion }, next);
}

/** Actions need: operator role AND the app not being in READ_ONLY mode. */
function requireOperator(req, res, next) {
  if (cfg.readOnly) return res.status(403).json({ error: 'This console is running in read-only mode (READ_ONLY=true).' });
  if (req.user.role !== 'operator') return res.status(403).json({ error: 'Only operators can run actions.' });
  return next();
}

module.exports = { authenticate, requireOperator };
