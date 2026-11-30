'use strict';
/**
 * Run the console on your machine with fictional data. No Azure subscription, cluster or sign-in.
 *
 *   npm run mock                    # http://127.0.0.1:8765
 *   npm run mock -- --port 9000
 *
 * The app itself runs unchanged: routes, resource registry, overview, redaction, Defender digest
 * matching, audit log and UI. Only its edges are replaced: cluster discovery and Resource Graph
 * (fake Azure, below), the Kubernetes API server (kube.js) and the AI model (model.js). Every other
 * outbound fetch is blocked, so nothing leaves your machine even if real credentials are loaded.
 * Restart, scale, delete pod, Flux reconcile and Argo CD refresh and sync change the in-memory
 * clusters and are audited as usual. Everything resets when you stop the server.
 *
 * You are dev@localhost. DEV_ROLE, READ_ONLY, NAMESPACE_ALLOWLIST, LOGS_ENABLED and MAX_REPLICAS
 * from your environment are respected, so you can preview governance settings; by default you are
 * an operator with actions on. This folder is not part of the deployment package.
 */
const { parseArgs } = require('util');
const data = require('./data');
const { FakeCluster, digestOf } = require('./kube');
const model = require('./model');

const DEFAULT_PORT = 8765;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
const ANTHROPIC = 'https://api.anthropic.com/v1/messages';
const RANK = { Critical: 0, High: 1, Medium: 2, Low: 3 };

const fail = (status, message) => Object.assign(new Error(message), { status });
const wait = (ms) => (ms > 0 ? new Promise((resolve) => { setTimeout(resolve, ms); }) : Promise.resolve());

/** Azure Resource Graph, answering the three Defender queries src/security.js sends. */
function resourceGraph() {
  const byDigest = new Map(Object.entries(data.CVES).map(([image, rows]) => [digestOf(image), rows.map(([cve, severity, cvss, pkg, installed, fixed, title]) => ({ cve, title, severity, cvss, package: pkg, installed, fixed }))]));
  return (body) => {
    const q = String(body.query || '');
    let rows; let m;
    if (/\|\s*summarize /.test(q)) {
      const asked = JSON.parse((/digest in \(dynamic\((\[[^\]]*\])\)\)/.exec(q) || [])[1] || '[]');
      rows = asked.filter((d) => byDigest.has(d)).map((digest) => {
        const f = byDigest.get(digest);
        const count = (s) => f.filter((x) => x.severity === s).length;
        return { digest, critical: count('Critical'), high: count('High'), medium: count('Medium'), low: count('Low'), fixable: f.filter((x) => x.fixed).length };
      });
    } else if (/\|\s*take 1\s*\|\s*project digest/.test(q)) {
      rows = [...byDigest.keys()].slice(0, 1).map((digest) => ({ digest }));
    } else if ((m = /where digest == "(sha256:[a-f0-9]{64})"/.exec(q))) {
      rows = (byDigest.get(m[1]) || []).map((f) => ({ ...f, rank: RANK[f.severity] })).sort((a, b) => a.rank - b.rank || b.cvss - a.cvss);
    } else {
      throw fail(400, 'The mock Resource Graph only answers the Defender queries in src/security.js.');
    }
    return { totalRecords: rows.length, count: rows.length, data: rows, facets: [], resultTruncated: 'false' };
  };
}

/** Send AI requests to the fake model and refuse every other outbound request. */
function guardFetch(delay) {
  if (globalThis.fetch.mockGuard) return;
  const realFetch = globalThis.fetch;
  const guarded = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
    if (LOOPBACK.has(url.hostname)) return realFetch(input, init);
    if (url.href === ANTHROPIC) {
      await wait(delay);
      return new Response(JSON.stringify(model.respond(JSON.parse(init.body))), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    throw new TypeError(`fetch failed: the mock server makes no network calls (blocked ${url.origin})`);
  };
  guarded.mockGuard = true;
  globalThis.fetch = guarded;
}

/**
 * The console wired to fictional clusters. latency (ms) is added to each cluster call, and eight
 * times that to AI requests, so loading states show as they would against a real cluster. now is
 * the clock the fake clusters run on; the test passes one it can move forward.
 */
function build({ latency = 120, now = Date.now } = {}) {
  if (process.env.WEBSITE_SITE_NAME || process.env.WEBSITE_HOSTNAME) throw new Error('The mock runs only on your own machine, not on App Service.');
  // Set before src/config.js reads the environment. Local development mode: no Easy Auth.
  process.env.DEV_ROLE = process.env.DEV_ROLE || 'operator';
  process.env.READ_ONLY = process.env.READ_ONLY || 'false';

  const clusters = data.clusters.map((spec) => new FakeCluster(spec, now));
  const byId = new Map(clusters.map((c) => [c.id, c]));
  const cluster = (id) => {
    const c = byId.get(id);
    if (!c) throw fail(404, 'Cluster not found (or this identity cannot see it).');
    return c;
  };

  const cfg = require('../src/config');
  cfg.mock = true;
  cfg.ai = { provider: 'anthropic', apiKey: 'mock', model: 'mock-diagnosis' };

  // Replace the edges before src/app.js loads routes.js, because security.js and ai.js keep their
  // own references to these functions.
  const azure = require('../src/azure');
  const noToken = async () => { throw new Error('The mock server never requests Azure tokens.'); };
  const graph = resourceGraph();
  Object.assign(azure, {
    listClusters: async () => clusters.map((c) => c.summary()),
    findCluster: async (id) => cluster(id).summary(),
    getConnection: noToken,
    getAksToken: noToken,
    getToken: noToken,
    arm: async (path, { method = 'GET', body } = {}) => {
      await wait(latency * 4);
      if (method !== 'POST' || !path.startsWith('/providers/Microsoft.ResourceGraph/resources')) throw fail(501, `The mock server does not emulate Azure Resource Manager ${method} ${path.split('?')[0]}.`);
      return graph(body || {});
    },
  });

  const k8s = require('../src/k8s');
  Object.assign(k8s, {
    get: async (id, path, query) => { await wait(latency); return cluster(id).get(path, query); },
    text: async (id, path, query) => { await wait(latency); return cluster(id).logText(path, query); },
    stream: async (id, path, query) => { await wait(latency); return cluster(id).logStream(path, query); },
    patch: async (id, path, body) => { await wait(latency); return cluster(id).patch(path, body); },
    del: async (id, path) => { await wait(latency); return cluster(id).del(path); },
  });

  guardFetch(latency * 8);
  const { createApp } = require('../src/app');
  return { app: createApp(), cfg, clusters, model };
}

function main() {
  const { values } = parseArgs({ options: { port: { type: 'string' }, help: { type: 'boolean', short: 'h' } } });
  if (values.help) {
    console.log(`Usage: npm run mock [-- --port ${DEFAULT_PORT}]\nRuns the console with fictional clusters. Nothing connects to Azure, a cluster or an AI provider.`);
    return;
  }
  const port = Number(values.port || DEFAULT_PORT);
  let built;
  try {
    built = build();
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  built.app.listen(port, '127.0.0.1', () => {
    const { cfg } = built;
    console.log(`Mock console with fictional data: http://127.0.0.1:${port}  (Ctrl+C to stop)`);
    console.log(`You are dev@localhost, ${cfg.devRole}${cfg.readOnly ? ', read-only mode' : ', actions on'}. Clusters: ${built.clusters.map((c) => c.spec.name).join(', ')}.`);
    console.log('Audit entries are printed below as JSON, as on App Service.');
  });
}

if (require.main === module) main();

module.exports = { build };
