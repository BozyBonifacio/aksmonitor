'use strict';
const express = require('express');
const cfg = require('./config');
const audit = require('./audit');
const azure = require('./azure');
const k8s = require('./k8s');
const resources = require('./resources');
const ai = require('./ai');
const security = require('./security');
const { requireOperator } = require('./auth');

const router = express.Router();
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
const clamp = (n, lo, hi, d) => { const v = parseInt(n, 10); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : d; };
const NAME_RE = /^[a-z0-9]([-a-z0-9.]*[a-z0-9])?$/;
const validName = (s) => typeof s === 'string' && s.length <= 253 && NAME_RE.test(s);
const bad = (msg, status = 400) => { const e = new Error(msg); e.status = status; return e; };

// ---- Session / capabilities ----------------------------------------------------------------------

router.get('/me', (req, res) => {
  res.json({
    name: req.user.name,
    role: req.user.role,
    canAct: !cfg.readOnly && req.user.role === 'operator',
    readOnly: cfg.readOnly,
    // Easy Auth's sign-out endpoint only exists on App Service.
    canSignOut: cfg.isAppService,
    canSeeAudit: req.user.role === 'operator',
    features: { ai: cfg.ai.provider, logs: cfg.logsEnabled },
    namespaceAllowlist: cfg.namespaceAllowlist,
    mock: cfg.mock,
  });
});

router.get('/clusters', wrap(async (req, res) => {
  const list = await azure.listClusters({ force: req.query.refresh === '1' });
  res.json(list.map(({ caData, server, ...c }) => c));
}));

// ---- Read APIs ---------------------------------------------------------------------------------------

router.get('/clusters/:c/overview', wrap(async (req, res) => {
  res.json(await resources.overview(req.params.c, req.query.namespace || ''));
}));

router.get('/clusters/:c/resources/:kind', wrap(async (req, res) => {
  res.json(await resources.list(req.params.c, req.params.kind, req.query.namespace || ''));
}));

router.get('/clusters/:c/resources/:kind/:name', wrap(async (req, res) => {
  const { c, kind, name } = req.params;
  const ns = req.query.namespace || '';
  const out = await resources.detail(c, kind, ns, name);
  audit.record(req, 'view', { cluster: c, kind, namespace: ns, name });
  res.json(out);
}));

// Plain-text log stream (works for both snapshots and follow mode).
router.get('/clusters/:c/namespaces/:ns/pods/:name/log', wrap(async (req, res) => {
  if (!cfg.logsEnabled) throw bad('Log access is disabled on this deployment.', 403);
  const { c, ns, name } = req.params;
  resources.assertNamespace(ns);
  const follow = req.query.follow === 'true';
  const query = {
    container: req.query.container,
    tailLines: clamp(req.query.tail, 1, 5000, 500),
    timestamps: 'true',
    previous: req.query.previous === 'true' ? 'true' : undefined,
    follow: follow ? 'true' : undefined,
  };
  audit.record(req, follow ? 'logs-follow' : 'logs', { cluster: c, namespace: ns, name, container: query.container });

  const upstream = await k8s.stream(c, `/api/v1/namespaces/${ns}/pods/${name}/log`, query);
  res.set({ 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', 'x-accel-buffering': 'no' });
  res.flushHeaders();
  upstream.pipe(res);
  req.on('close', () => upstream.destroy());
  upstream.on('error', () => res.end());
}));

// ---- AI diagnosis (read-only, server-gathered context, rate limited per user) ------------------------

const aiHits = new Map();
router.post('/clusters/:c/diagnose', wrap(async (req, res) => {
  if (!cfg.ai.provider) throw bad('AI diagnosis is not configured on this deployment.', 501);
  const now = Date.now();
  const recent = (aiHits.get(req.user.name) || []).filter((t) => now - t < 60_000);
  if (recent.length >= 6) throw bad('Too many AI requests. Try again in a minute.', 429);
  aiHits.set(req.user.name, [...recent, now]);

  const { kind, namespace = '', name } = req.body || {};
  if (!['pods', 'deployments', 'statefulsets', 'daemonsets', 'jobs', 'nodes'].includes(kind) || !validName(name)) throw bad('Unsupported resource for diagnosis.');
  audit.record(req, 'ai-diagnose', { cluster: req.params.c, kind, namespace, name, provider: cfg.ai.provider });
  res.json(await ai.diagnose(req.params.c, kind, namespace, name));
}));

// ---- Actions (operator + READ_ONLY=false + a recorded reason) ----------------------------------------

function actionInput(req, kinds) {
  const { kind, namespace, name, reason } = req.body || {};
  if (!kinds.includes(kind)) throw bad(`kind must be one of: ${kinds.join(', ')}`);
  if (!validName(namespace) || !validName(name)) throw bad('A valid namespace and name are required.');
  if (typeof reason !== 'string' || reason.trim().length < 3) throw bad('A reason is required; it is written to the audit log.');
  resources.assertNamespace(namespace);
  return { kind, namespace, name, reason: reason.trim().slice(0, 300) };
}

async function audited(req, action, details, fn) {
  try {
    const result = await fn();
    audit.record(req, action, { ...details, outcome: 'success' });
    return result;
  } catch (e) {
    audit.record(req, action, { ...details, outcome: 'failed', error: e.message });
    throw e;
  }
}

router.post('/clusters/:c/actions/restart', requireOperator, wrap(async (req, res) => {
  const a = actionInput(req, ['deployments', 'statefulsets', 'daemonsets']);
  const path = resources.pathFor(resources.def(a.kind), a.kind, a.namespace, a.name);
  await audited(req, 'restart', { cluster: req.params.c, ...a }, () => k8s.patch(
    req.params.c, path,
    { spec: { template: { metadata: { annotations: { 'kubectl.kubernetes.io/restartedAt': new Date().toISOString() } } } } },
    'application/strategic-merge-patch+json',
  ));
  res.json({ ok: true });
}));

router.post('/clusters/:c/actions/scale', requireOperator, wrap(async (req, res) => {
  const a = actionInput(req, ['deployments', 'statefulsets']);
  const replicas = Number((req.body || {}).replicas);
  if (!Number.isInteger(replicas) || replicas < 0 || replicas > cfg.maxReplicas) throw bad(`replicas must be a whole number from 0 to ${cfg.maxReplicas}.`);
  const path = `${resources.pathFor(resources.def(a.kind), a.kind, a.namespace, a.name)}/scale`;
  await audited(req, 'scale', { cluster: req.params.c, ...a, replicas }, () => k8s.patch(req.params.c, path, { spec: { replicas } }));
  res.json({ ok: true });
}));

router.post('/clusters/:c/actions/delete-pod', requireOperator, wrap(async (req, res) => {
  const a = actionInput(req, ['pods']);
  const path = resources.pathFor(resources.def('pods'), 'pods', a.namespace, a.name);
  await audited(req, 'delete-pod', { cluster: req.params.c, ...a }, () => k8s.del(req.params.c, path));
  res.json({ ok: true });
}));

// GitOps: ask the controller to act now. Both only set the annotation/operation the CLIs set
// (`flux reconcile`, `argocd app get --refresh`, `argocd app sync`); the controller does the work.
const FLUX_KINDS = ['kustomizations', 'helmreleases', 'gitrepositories', 'helmrepositories'];

router.post('/clusters/:c/actions/reconcile', requireOperator, wrap(async (req, res) => {
  const a = actionInput(req, [...FLUX_KINDS, 'applications']);
  const path = await resources.objectPath(req.params.c, a.kind, a.namespace, a.name);
  const patch = a.kind === 'applications'
    ? { metadata: { annotations: { 'argocd.argoproj.io/refresh': 'normal' } } }
    : { metadata: { annotations: { 'reconcile.fluxcd.io/requestedAt': new Date().toISOString() } } };
  await audited(req, a.kind === 'applications' ? 'argo-refresh' : 'flux-reconcile', { cluster: req.params.c, ...a }, () => k8s.patch(req.params.c, path, patch));
  res.json({ ok: true });
}));

router.post('/clusters/:c/actions/sync', requireOperator, wrap(async (req, res) => {
  const a = actionInput(req, ['applications']);
  const path = await resources.objectPath(req.params.c, a.kind, a.namespace, a.name);
  // Prune stays off: a console sync never deletes resources that left Git.
  const operation = { initiatedBy: { username: req.user.name }, sync: { syncStrategy: { hook: {} } } };
  await audited(req, 'argo-sync', { cluster: req.params.c, ...a }, () => k8s.patch(req.params.c, path, { operation }));
  res.json({ ok: true });
}));

// ---- Security (Defender for Containers findings for the images running in the cluster) ---------------

router.get('/clusters/:c/security', wrap(async (req, res) => {
  const ns = req.query.namespace || '';
  audit.record(req, 'security-report', { cluster: req.params.c, namespace: ns });
  res.json(await security.report(req.params.c, ns, { force: req.query.refresh === '1' }));
}));

router.get('/clusters/:c/security/images/:digest', wrap(async (req, res) => {
  const { digest } = req.params;
  if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw bad('Invalid image digest.');
  res.json(await security.findings(req.params.c, digest));
}));

// ---- Audit ---------------------------------------------------------------------------------------------------

router.get('/audit', (req, res, next) => {
  if (req.user.role !== 'operator') return next(bad('Only operators can read the audit log.', 403));
  return res.json({
    columns: [
      { key: 'time', label: 'When', type: 'age' }, { key: 'user', label: 'Who' }, { key: 'action', label: 'Action' },
      { key: 'target', label: 'Target' }, { key: 'outcome', label: 'Outcome', type: 'status' }, { key: 'reason', label: 'Reason' },
    ],
    rows: audit.recent(300).map((e) => ({
      name: e.time, time: e.time, user: e.user, action: e.action,
      target: [e.kind, e.namespace && `${e.namespace}/`, e.name].filter(Boolean).join(' ').replace('/ ', '/'),
      outcome: e.outcome || 'ok', reason: e.reason || '',
    })),
    detailable: false,
  });
});

module.exports = router;
