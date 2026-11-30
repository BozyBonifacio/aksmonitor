'use strict';
// mock/run.js must keep working as the app changes: it is how people try the console without Azure.
// The fake clusters run on a clock this test moves forward, so nothing here sleeps.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');

let clock = Date.now();
let mock;
let server;
let base;
let ids;

async function call(path, body) {
  const res = await fetch(base + path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : undefined);
  return { status: res.status, body: (res.headers.get('content-type') || '').includes('json') ? await res.json() : await res.text() };
}
async function get(path) {
  const res = await call(path);
  assert.equal(res.status, 200, `${path}: ${JSON.stringify(res.body)}`);
  return res.body;
}
const rows = async (cluster, kind, ns) => (await get(`/clusters/${ids[cluster]}/resources/${kind}${ns ? `?namespace=${ns}` : ''}`)).rows;
const act = (cluster, action, body) => call(`/clusters/${ids[cluster]}/actions/${action}`, { reason: 'mock test', ...body });

before(async () => {
  Object.assign(process.env, { DEV_ROLE: 'operator', READ_ONLY: 'false', LOGS_ENABLED: 'true' });
  delete process.env.NAMESPACE_ALLOWLIST;
  // Audit entries go to stdout as on App Service; keep them out of the test report.
  const log = console.log;
  console.log = (...args) => { if (!String(args[0]).startsWith('{"type":"audit"')) log(...args); };
  mock = require('../mock/run').build({ latency: 0, now: () => clock });
  server = mock.app.listen(0, '127.0.0.1');
  await new Promise((resolve) => { server.once('listening', resolve); });
  base = `http://127.0.0.1:${server.address().port}/api`;
  ids = Object.fromEntries((await get('/clusters')).map((c) => [c.name.replace('aks-demo-', ''), c.id]));
});

after(() => server.close());

test('serves fictional clusters through the real app', async () => {
  const me = await get('/me');
  assert.equal(me.mock, true);
  assert.equal(me.canAct, true);
  assert.deepEqual(Object.keys(ids), ['dev', 'stg', 'sandbox']);

  const o = await get(`/clusters/${ids.dev}/overview`);
  assert.deepEqual(o.partial, []);
  assert.deepEqual([o.nodes.ready, o.nodes.total], [4, 5]);
  assert.deepEqual(o.deployments.degraded.map((d) => d.name).sort(), ['catalog-search', 'payments-api']);
  for (const status of ['CrashLoopBackOff', 'ImagePullBackOff', 'Pending', 'Error', 'Completed']) assert.ok(o.pods.statuses[status], status);
  assert.ok(o.capacity.cpuUsage > 0 && o.pods.topCpu.length);
  for (const reason of ['BackOff', 'FailedScheduling', 'OOMKilling', 'HealthCheckFailed', 'BackoffLimitExceeded']) assert.ok(o.warnings.some((w) => w.reason === reason), reason);
});

test('every page has data on the cluster that runs its tool', async () => {
  for (const kind of ['nodes', 'pods', 'deployments', 'statefulsets', 'daemonsets', 'jobs', 'cronjobs', 'services', 'ingresses', 'configmaps', 'secrets',
    'persistentvolumeclaims', 'persistentvolumes', 'namespaces', 'events', 'kustomizations', 'helmreleases', 'gitrepositories', 'helmrepositories']) {
    assert.ok((await rows('dev', kind)).length, kind);
  }
  assert.ok((await rows('stg', 'applications')).some((a) => a.sync === 'OutOfSync'));
  assert.match((await call(`/clusters/${ids.dev}/resources/applications`)).body.error, /Argo CD is not installed/);
  assert.match((await call(`/clusters/${ids.stg}/resources/kustomizations`)).body.error, /Flux is not installed/);
});

test('the cluster refuses what its RBAC does not allow, and a stopped cluster does not answer', async () => {
  const secrets = await call(`/clusters/${ids.stg}/resources/secrets`);
  assert.equal(secrets.status, 403);
  assert.match(secrets.body.error, /Forbidden by the cluster \(Kubernetes RBAC\)/);
  const pod = (await rows('stg', 'pods', 'payments'))[0].name;
  assert.equal((await act('stg', 'delete-pod', { kind: 'pods', namespace: 'payments', name: pod })).status, 403);
  assert.ok((await get('/audit')).rows.some((r) => r.action === 'delete-pod' && r.outcome === 'failed'));
  assert.match((await get(`/clusters/${ids.sandbox}/overview`)).partial.join(' '), /Could not reach the cluster API server/);
});

test('details, logs and the AI snapshot keep credentials out', async () => {
  const pod = (await rows('dev', 'pods', 'payments')).find((p) => p.status === 'CrashLoopBackOff').name;
  const detail = await get(`/clusters/${ids.dev}/resources/pods/${pod}?namespace=payments`);
  assert.ok(!detail.yaml.includes('demo-not-a-real-token'));
  const secret = await get(`/clusters/${ids.dev}/resources/secrets/payments-db-credentials?namespace=payments`);
  assert.match(secret.object.data.password, /^<redacted \d+ bytes>$/);

  assert.match((await call(`/clusters/${ids.dev}/namespaces/payments/pods/${pod}/log?tail=50`)).body, /password authentication failed/);
  const pulling = (await rows('dev', 'pods', 'catalog')).find((p) => p.status === 'ImagePullBackOff').name;
  assert.match((await call(`/clusters/${ids.dev}/namespaces/catalog/pods/${pulling}/log`)).body.error, /is waiting to start/);

  const ai = await call(`/clusters/${ids.dev}/diagnose`, { kind: 'pods', namespace: 'payments', name: pod });
  assert.equal(ai.status, 200);
  assert.match(ai.body.answer, /password authentication failed/);
  const sent = mock.model.prompts.at(-1);
  assert.ok(sent.includes('password=<redacted>'));
  assert.ok(!sent.includes('not-a-real-password') && !sent.includes('demo-not-a-real-token'));
});

test('Defender findings are matched to running images by digest', async () => {
  const report = await get(`/clusters/${ids.dev}/security`);
  assert.ok(report.summary.defenderData && report.summary.critical > 0);
  const statuses = new Set(report.rows.map((r) => r.status));
  for (const status of ['Critical', 'No findings', 'Not scanned', 'Unknown digest']) assert.ok(statuses.has(status), status);
  const cves = await get(`/clusters/${ids.dev}/security/images/${report.rows[0].digest}`);
  assert.equal(cves.findings[0].severity, 'Critical');
  assert.ok(cves.pods.length);
});

test('actions change the clusters over time and are audited', async () => {
  assert.equal((await act('dev', 'scale', { kind: 'deployments', namespace: 'checkout', name: 'checkout-api', replicas: 3 })).status, 200);
  const checkoutApi = async () => (await rows('dev', 'deployments', 'checkout')).find((d) => d.name === 'checkout-api').ready;
  assert.equal(await checkoutApi(), '2/3');
  clock += 10_000;
  assert.equal(await checkoutApi(), '3/3');

  const worker = (await rows('dev', 'pods', 'payments')).find((p) => p.name.startsWith('payments-worker')).name;
  assert.equal((await act('dev', 'delete-pod', { kind: 'pods', namespace: 'payments', name: worker })).status, 200);
  assert.equal((await rows('dev', 'pods', 'payments')).find((p) => p.name === worker).status, 'Terminating');
  clock += 10_000;
  const workers = (await rows('dev', 'pods', 'payments')).filter((p) => p.name.startsWith('payments-worker'));
  assert.equal(workers.length, 2);
  assert.ok(workers.every((p) => p.name !== worker && p.status === 'Running'));

  // A restart does not fix a wrong password: the new pods crash-loop too.
  await act('dev', 'restart', { kind: 'deployments', namespace: 'payments', name: 'payments-api' });
  clock += 30_000;
  assert.ok((await rows('dev', 'pods', 'payments')).filter((p) => p.name.startsWith('payments-api')).every((p) => p.status === 'CrashLoopBackOff'));

  await act('dev', 'reconcile', { kind: 'kustomizations', namespace: 'flux-system', name: 'apps-catalog' });
  assert.equal((await rows('dev', 'kustomizations')).find((k) => k.name === 'apps-catalog').status, 'Progressing');

  await act('stg', 'sync', { kind: 'applications', namespace: 'argocd', name: 'checkout' });
  clock += 6_000;
  assert.equal((await rows('stg', 'applications')).find((a) => a.name === 'checkout').sync, 'Synced');
  clock += 60_000;
  const web = (await rows('stg', 'pods', 'checkout')).filter((p) => p.name.startsWith('checkout-web'));
  assert.equal(web.length, 3);
  assert.ok(web.every((p) => p.status === 'Running'));

  const audit = (await get('/audit')).rows.map((r) => `${r.action}:${r.outcome}`);
  for (const entry of ['scale:success', 'delete-pod:success', 'restart:success', 'flux-reconcile:success', 'argo-sync:success']) assert.ok(audit.includes(entry), entry);
});

test('makes no outbound requests and refuses to run on App Service', async () => {
  await assert.rejects(fetch('https://example.com'), /no network calls/);
  process.env.WEBSITE_SITE_NAME = 'app-example';
  try {
    assert.throws(() => require('../mock/run').build(), /not on App Service/);
  } finally {
    delete process.env.WEBSITE_SITE_NAME;
  }
});
