'use strict';
const https = require('https');
const { getConnection, getAksToken } = require('./azure');

const agents = new Map();

function agentFor(clusterId, conn) {
  let a = agents.get(clusterId);
  // Connections are cached per user, so compare CA contents rather than Buffer identity.
  if (!a || !(a.ca === conn.ca || (a.ca && conn.ca && a.ca.equals(conn.ca)))) {
    a = new https.Agent({ ca: conn.ca, keepAlive: true, maxSockets: 32 });
    a.ca = conn.ca;
    agents.set(clusterId, a);
  }
  return a;
}

function httpError(status, message) {
  const e = new Error(message);
  // An upstream 401 must not look like "your browser session expired" to the SPA.
  e.status = status === 401 ? 502 : status;
  return e;
}

function describeFailure(status, body) {
  let msg = body;
  try { msg = JSON.parse(body).message || body; } catch { /* plain text */ }
  if (status === 403) return `Forbidden by the cluster (Kubernetes RBAC): ${msg}`;
  if (status === 401) return `The cluster rejected this app's identity. Is it AAD-integrated and was the role assigned? ${msg}`;
  return String(msg).slice(0, 500);
}

/**
 * Low level call. Resolves with the parsed JSON (or text for non-JSON responses).
 * With { stream: true } it resolves with the raw IncomingMessage so callers can pipe it.
 */
async function call(clusterId, { method = 'GET', path, query, body, contentType, stream = false, timeout = 25_000 }) {
  const conn = await getConnection(clusterId);
  const token = await getAksToken();
  const url = new URL(conn.server + path);
  if (query) for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== '') url.searchParams.set(k, v);

  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = https.request(
      url,
      {
        method,
        agent: agentFor(clusterId, conn),
        timeout: stream ? 0 : timeout,
        headers: {
          authorization: `Bearer ${token}`,
          accept: 'application/json, text/plain, */*',
          ...(payload ? { 'content-type': contentType || 'application/json', 'content-length': Buffer.byteLength(payload) } : {}),
        },
      },
      (res) => {
        if (stream && res.statusCode < 400) return resolve(res);
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode >= 400) return reject(httpError(res.statusCode, describeFailure(res.statusCode, text)));
          if ((res.headers['content-type'] || '').includes('json')) {
            try { return resolve(JSON.parse(text)); } catch (e) { return reject(e); }
          }
          return resolve(text);
        });
      },
    );
    req.on('timeout', () => req.destroy(httpError(504, 'The cluster API server did not respond in time. For private clusters, check VNet integration and DNS.')));
    req.on('error', (e) => reject(e.status ? e : httpError(502, `Could not reach the cluster API server: ${e.message}`)));
    if (payload) req.write(payload);
    req.end();
  });
}

module.exports = {
  get: (id, path, query) => call(id, { path, query }),
  text: (id, path, query) => call(id, { path, query }),
  stream: (id, path, query) => call(id, { path, query, stream: true }),
  patch: (id, path, body, contentType = 'application/merge-patch+json') => call(id, { method: 'PATCH', path, body, contentType }),
  del: (id, path) => call(id, { method: 'DELETE', path }),
  httpError,
};
