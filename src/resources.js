'use strict';
const cfg = require('./config');
const k8s = require('./k8s');
const yaml = require('yaml');
const { qty, fmtCpu, fmtBytes, podStatus, podReady, podRestarts, isHealthyPod, sanitizeObject } = require('./util');

// ---- Registry: the only resource types the console will touch --------------------------------
// Anything not listed here cannot be requested, which keeps the app from becoming a generic proxy.

const col = (key, label, type) => ({ key, label, type });
const NAME = col('name', 'Name');
const NS = col('namespace', 'Namespace');
const AGE = col('created', 'Age', 'age');

const imgs = (spec) => ((spec && spec.containers) || []).map((c) => c.image.split('/').pop()).join(', ');
const cond = (o, type) => ((o.status && o.status.conditions) || []).find((c) => c.type === type);

// Flux objects report health through a Ready condition, like `flux get` does.
function fluxStatus(o) {
  if (o.spec && o.spec.suspend) return 'Suspended';
  const r = cond(o, 'Ready');
  if (!r) return 'Pending';
  if (r.status === 'True') return 'Ready';
  if (r.status === 'Unknown') return 'Progressing';
  return r.reason || 'NotReady';
}
const fluxMessage = (o) => { const r = cond(o, 'Ready'); return r && r.status !== 'True' ? r.message || '' : ''; };
const fluxRevision = (o) => String((o.status && (o.status.lastAppliedRevision || (o.status.artifact && o.status.artifact.revision))) || '').replace(/^.*@sha1:/, '').slice(0, 40);
const ref = (r) => (r ? `${r.kind}/${r.namespace ? `${r.namespace}/` : ''}${r.name}` : '');

const REGISTRY = {
  pods: {
    kind: 'Pod', base: '/api/v1', namespaced: true,
    columns: [NAME, NS, col('ready', 'Ready'), col('status', 'Status', 'status'), col('restarts', 'Restarts'), col('cpu', 'CPU'), col('memory', 'Memory'), col('node', 'Node'), AGE],
    row: (o, ctx) => {
      const { ready, total } = podReady(o);
      const m = ctx.podMetrics && ctx.podMetrics.get(`${o.metadata.namespace}/${o.metadata.name}`);
      return { ready: `${ready}/${total}`, status: podStatus(o), restarts: podRestarts(o), node: o.spec.nodeName || '', cpu: m ? fmtCpu(m.cpu) : '', memory: m ? fmtBytes(m.mem) : '' };
    },
  },
  deployments: {
    kind: 'Deployment', base: '/apis/apps/v1', namespaced: true,
    columns: [NAME, NS, col('ready', 'Ready'), col('status', 'Status', 'status'), col('upToDate', 'Up-to-date'), col('images', 'Images'), AGE],
    row: (o) => {
      const want = o.spec.replicas ?? 1; const have = o.status.readyReplicas || 0;
      return { ready: `${have}/${want}`, status: want === 0 ? 'Scaled to 0' : have >= want ? 'Available' : 'Degraded', upToDate: o.status.updatedReplicas || 0, images: imgs(o.spec.template.spec) };
    },
  },
  statefulsets: {
    kind: 'StatefulSet', base: '/apis/apps/v1', namespaced: true,
    columns: [NAME, NS, col('ready', 'Ready'), col('status', 'Status', 'status'), col('images', 'Images'), AGE],
    row: (o) => {
      const want = o.spec.replicas ?? 1; const have = o.status.readyReplicas || 0;
      return { ready: `${have}/${want}`, status: want === 0 ? 'Scaled to 0' : have >= want ? 'Available' : 'Degraded', images: imgs(o.spec.template.spec) };
    },
  },
  daemonsets: {
    kind: 'DaemonSet', base: '/apis/apps/v1', namespaced: true,
    columns: [NAME, NS, col('desired', 'Desired'), col('ready', 'Ready'), col('status', 'Status', 'status'), col('images', 'Images'), AGE],
    row: (o) => {
      const want = o.status.desiredNumberScheduled || 0; const have = o.status.numberReady || 0;
      return { desired: want, ready: have, status: have >= want ? 'Available' : 'Degraded', images: imgs(o.spec.template.spec) };
    },
  },
  jobs: {
    kind: 'Job', base: '/apis/batch/v1', namespaced: true,
    columns: [NAME, NS, col('completions', 'Completions'), col('status', 'Status', 'status'), AGE],
    row: (o) => {
      const s = o.status || {};
      const status = cond(o, 'Failed') ? 'Failed' : cond(o, 'Complete') ? 'Completed' : s.active ? 'Running' : 'Pending';
      return { completions: `${s.succeeded || 0}/${o.spec.completions ?? 1}`, status };
    },
  },
  cronjobs: {
    kind: 'CronJob', base: '/apis/batch/v1', namespaced: true,
    columns: [NAME, NS, col('schedule', 'Schedule'), col('status', 'Status', 'status'), col('active', 'Active'), col('lastSchedule', 'Last run', 'age'), AGE],
    row: (o) => ({ schedule: o.spec.schedule, status: o.spec.suspend ? 'Suspended' : 'Active', active: (o.status.active || []).length, lastSchedule: o.status.lastScheduleTime || '' }),
  },
  services: {
    kind: 'Service', base: '/api/v1', namespaced: true,
    columns: [NAME, NS, col('type', 'Type'), col('clusterIP', 'Cluster IP'), col('external', 'External IP'), col('ports', 'Ports'), AGE],
    row: (o) => ({
      type: o.spec.type, clusterIP: o.spec.clusterIP || '',
      external: ((o.status.loadBalancer && o.status.loadBalancer.ingress) || []).map((i) => i.ip || i.hostname).join(', '),
      ports: (o.spec.ports || []).map((p) => `${p.port}/${p.protocol}`).join(', '),
    }),
  },
  ingresses: {
    kind: 'Ingress', base: '/apis/networking.k8s.io/v1', namespaced: true,
    columns: [NAME, NS, col('class', 'Class'), col('hosts', 'Hosts'), col('address', 'Address'), AGE],
    row: (o) => ({
      class: o.spec.ingressClassName || (o.metadata.annotations || {})['kubernetes.io/ingress.class'] || '',
      hosts: (o.spec.rules || []).map((r) => r.host || '*').join(', '),
      address: ((o.status.loadBalancer && o.status.loadBalancer.ingress) || []).map((i) => i.ip || i.hostname).join(', '),
    }),
  },
  configmaps: {
    kind: 'ConfigMap', base: '/api/v1', namespaced: true,
    columns: [NAME, NS, col('keys', 'Keys'), AGE],
    row: (o) => ({ keys: Object.keys(o.data || {}).length + Object.keys(o.binaryData || {}).length }),
  },
  secrets: {
    kind: 'Secret', base: '/api/v1', namespaced: true,
    columns: [NAME, NS, col('type', 'Type'), col('keys', 'Keys'), AGE],
    row: (o) => ({ type: o.type, keys: Object.keys(o.data || {}).length }),
  },
  persistentvolumeclaims: {
    kind: 'PersistentVolumeClaim', base: '/api/v1', namespaced: true,
    columns: [NAME, NS, col('status', 'Status', 'status'), col('volume', 'Volume'), col('capacity', 'Capacity'), col('storageClass', 'Class'), AGE],
    row: (o) => ({ status: o.status.phase, volume: o.spec.volumeName || '', capacity: (o.status.capacity || {}).storage || '', storageClass: o.spec.storageClassName || '' }),
  },
  persistentvolumes: {
    kind: 'PersistentVolume', base: '/api/v1', namespaced: false,
    columns: [NAME, col('capacity', 'Capacity'), col('status', 'Status', 'status'), col('claim', 'Claim'), col('storageClass', 'Class'), AGE],
    row: (o) => ({ capacity: (o.spec.capacity || {}).storage || '', status: o.status.phase, claim: o.spec.claimRef ? `${o.spec.claimRef.namespace}/${o.spec.claimRef.name}` : '', storageClass: o.spec.storageClassName || '' }),
  },
  namespaces: {
    kind: 'Namespace', base: '/api/v1', namespaced: false,
    columns: [NAME, col('status', 'Status', 'status'), AGE],
    row: (o) => ({ status: o.status.phase }),
  },
  nodes: {
    kind: 'Node', base: '/api/v1', namespaced: false,
    columns: [NAME, col('status', 'Status', 'status'), col('pool', 'Pool'), col('version', 'Version'), col('cpu', 'CPU use'), col('memory', 'Memory use'), col('pods', 'Pods'), col('os', 'OS image'), AGE],
    row: (o, ctx) => {
      const ready = cond(o, 'Ready');
      const m = ctx.nodeMetrics && ctx.nodeMetrics.get(o.metadata.name);
      const alloc = o.status.allocatable || {};
      const podCount = ctx.podsPerNode ? ctx.podsPerNode.get(o.metadata.name) || 0 : '';
      return {
        status: ready && ready.status === 'True' ? 'Ready' : 'NotReady',
        pool: (o.metadata.labels || {}).agentpool || '',
        version: o.status.nodeInfo.kubeletVersion,
        cpu: m ? `${fmtCpu(m.cpu)} / ${fmtCpu(qty(alloc.cpu))}` : '',
        memory: m ? `${fmtBytes(m.mem)} / ${fmtBytes(qty(alloc.memory))}` : '',
        pods: podCount === '' ? '' : `${podCount}/${alloc.pods || '?'}`,
        os: o.status.nodeInfo.osImage,
      };
    },
  },
  events: {
    kind: 'Event', base: '/api/v1', namespaced: true,
    columns: [col('type', 'Type', 'status'), col('reason', 'Reason'), col('object', 'Object'), NS, col('message', 'Message'), col('count', 'Count'), col('last', 'Last seen', 'age')],
    row: (o) => ({
      type: o.type, reason: o.reason, object: `${(o.involvedObject.kind || '').toLowerCase()}/${o.involvedObject.name}`,
      message: o.message, count: o.count || 1, last: o.lastTimestamp || o.eventTime || o.metadata.creationTimestamp,
    }),
    sortKey: (o) => o.lastTimestamp || o.eventTime || o.metadata.creationTimestamp,
  },

  // ---- GitOps (CRDs: `group` instead of `base`; the served version is discovered per cluster) ----
  kustomizations: {
    kind: 'Kustomization', group: 'kustomize.toolkit.fluxcd.io', namespaced: true, gitops: 'flux',
    columns: [NAME, NS, col('status', 'Status', 'status'), col('source', 'Source'), col('path', 'Path'), col('revision', 'Revision'), col('message', 'Message'), AGE],
    row: (o) => ({ status: fluxStatus(o), source: ref(o.spec.sourceRef), path: o.spec.path || '', revision: fluxRevision(o), message: fluxMessage(o) }),
  },
  helmreleases: {
    kind: 'HelmRelease', group: 'helm.toolkit.fluxcd.io', namespaced: true, gitops: 'flux',
    columns: [NAME, NS, col('status', 'Status', 'status'), col('chart', 'Chart'), col('version', 'Version'), col('source', 'Source'), col('message', 'Message'), AGE],
    row: (o) => {
      const c = (o.spec.chart && o.spec.chart.spec) || {};
      const last = ((o.status && o.status.history) || [])[0];
      return {
        status: fluxStatus(o), chart: c.chart || (o.spec.chartRef ? ref(o.spec.chartRef) : ''),
        version: (last && last.chartVersion) || (o.status && o.status.lastAttemptedRevision) || c.version || '',
        source: ref(c.sourceRef), message: fluxMessage(o),
      };
    },
  },
  gitrepositories: {
    kind: 'GitRepository', group: 'source.toolkit.fluxcd.io', namespaced: true, gitops: 'flux',
    columns: [NAME, NS, col('status', 'Status', 'status'), col('url', 'URL'), col('branch', 'Ref'), col('revision', 'Revision'), col('message', 'Message'), AGE],
    row: (o) => {
      const r = o.spec.ref || {};
      return { status: fluxStatus(o), url: o.spec.url, branch: r.branch || r.tag || r.semver || r.name || r.commit || '', revision: fluxRevision(o), message: fluxMessage(o) };
    },
  },
  helmrepositories: {
    kind: 'HelmRepository', group: 'source.toolkit.fluxcd.io', namespaced: true, gitops: 'flux',
    columns: [NAME, NS, col('status', 'Status', 'status'), col('url', 'URL'), col('type', 'Type'), col('message', 'Message'), AGE],
    row: (o) => ({ status: o.spec.type === 'oci' && !cond(o, 'Ready') ? 'Ready' : fluxStatus(o), url: o.spec.url, type: o.spec.type || 'default', message: fluxMessage(o) }),
  },
  applications: {
    kind: 'Application', group: 'argoproj.io', namespaced: true, gitops: 'argo',
    columns: [NAME, NS, col('sync', 'Sync', 'status'), col('health', 'Health', 'status'), col('project', 'Project'), col('source', 'Source'), col('revision', 'Revision'), col('destination', 'Destination'), AGE],
    row: (o) => {
      const s = o.status || {};
      const src = o.spec.source || (o.spec.sources || [])[0] || {};
      const dest = o.spec.destination || {};
      return {
        sync: (s.sync && s.sync.status) || 'Unknown', health: (s.health && s.health.status) || 'Unknown',
        project: o.spec.project || 'default',
        source: [src.repoURL, src.chart || src.path].filter(Boolean).join(' · '),
        revision: String((s.sync && s.sync.revision) || src.targetRevision || '').slice(0, 40),
        destination: [dest.name || dest.server, dest.namespace].filter(Boolean).join(' / '),
      };
    },
  },
};

// API versions served for CRD groups, per cluster: Flux moved HelmRelease from v2beta1 to v2, etc.
const groupVersions = new Map();

async function resolve(clusterId, kind) {
  const d = def(kind);
  if (d.base) return d;
  const key = `${clusterId}|${d.group}`;
  let base = groupVersions.get(key);
  if (!base) {
    try {
      const g = await k8s.get(clusterId, `/apis/${d.group}`);
      base = `/apis/${g.preferredVersion.groupVersion}`;
    } catch (e) {
      if (e.status !== 404) throw e;
      const tool = d.gitops === 'argo' ? 'Argo CD' : 'Flux';
      throw k8s.httpError(404, `${tool} is not installed on this cluster (API group ${d.group} not found).`);
    }
    groupVersions.set(key, base);
  }
  return { ...d, base };
}

const pathFor = (def, plural, ns, name) => {
  if (!def.namespaced || !ns) return `${def.base}/${plural}${name ? `/${name}` : ''}`;
  return `${def.base}/namespaces/${ns}/${plural}${name ? `/${name}` : ''}`;
};

function def(kind) {
  const d = REGISTRY[kind];
  if (!d) throw k8s.httpError(404, `Unknown resource type "${kind}".`);
  return d;
}

// ---- Namespace governance ------------------------------------------------------------------------

function assertNamespace(ns) {
  if (cfg.namespaceAllowlist.length && !cfg.namespaceAllowlist.includes(ns)) {
    throw k8s.httpError(403, `Namespace "${ns}" is outside this console's allowed namespaces.`);
  }
}

/** Fetch a list, fanning out across the allowlist when the caller asked for "all namespaces". */
async function fetchAcrossNamespaces(buildPath, namespaced, ns, query) {
  if (!namespaced) return (await buildPath('')).items || [];
  if (ns) { assertNamespace(ns); return (await buildPath(ns)).items || []; }
  if (cfg.namespaceAllowlist.length) {
    return (await Promise.all(cfg.namespaceAllowlist.map((n) => buildPath(n)))).flatMap((r) => r.items || []);
  }
  return (await buildPath('')).items || [];
}

async function listItems(clusterId, kind, ns, query) {
  const d = await resolve(clusterId, kind);
  let items = await fetchAcrossNamespaces((n) => k8s.get(clusterId, pathFor(d, kind, n), query), d.namespaced, ns);
  if (kind === 'namespaces' && cfg.namespaceAllowlist.length) {
    items = items.filter((i) => cfg.namespaceAllowlist.includes(i.metadata.name));
  }
  return items;
}

// ---- Metrics (best effort: metrics-server ships with AKS, but RBAC may not allow it) ---------

async function nodeMetrics(clusterId) {
  try {
    const r = await k8s.get(clusterId, '/apis/metrics.k8s.io/v1beta1/nodes');
    return new Map(r.items.map((i) => [i.metadata.name, { cpu: qty(i.usage.cpu), mem: qty(i.usage.memory) }]));
  } catch { return null; }
}

async function podMetrics(clusterId, ns) {
  try {
    const items = await fetchAcrossNamespaces(
      (n) => k8s.get(clusterId, n ? `/apis/metrics.k8s.io/v1beta1/namespaces/${n}/pods` : '/apis/metrics.k8s.io/v1beta1/pods'),
      true, ns,
    );
    return new Map(items.map((i) => [
      `${i.metadata.namespace}/${i.metadata.name}`,
      { cpu: i.containers.reduce((a, c) => a + qty(c.usage.cpu), 0), mem: i.containers.reduce((a, c) => a + qty(c.usage.memory), 0) },
    ]));
  } catch { return null; }
}

// ---- Public API ----------------------------------------------------------------------------------------

async function list(clusterId, kind, ns) {
  const d = def(kind);
  const ctx = {};
  const query = kind === 'events' ? { limit: 500 } : undefined;
  const tasks = [listItems(clusterId, kind, ns, query)];
  if (kind === 'pods') tasks.push(podMetrics(clusterId, ns));
  if (kind === 'nodes') tasks.push(nodeMetrics(clusterId), listItems(clusterId, 'pods', '').catch(() => null));
  const [items, a, b] = await Promise.all(tasks);

  if (kind === 'pods') ctx.podMetrics = a;
  if (kind === 'nodes') {
    ctx.nodeMetrics = a;
    if (b) {
      ctx.podsPerNode = new Map();
      for (const p of b) if (p.spec.nodeName && !['Succeeded', 'Failed'].includes(p.status.phase)) ctx.podsPerNode.set(p.spec.nodeName, (ctx.podsPerNode.get(p.spec.nodeName) || 0) + 1);
    }
  }

  if (d.sortKey) items.sort((x, y) => String(d.sortKey(y)).localeCompare(String(d.sortKey(x))));
  const rows = items.map((o) => ({
    name: o.metadata.name, namespace: o.metadata.namespace || '', created: o.metadata.creationTimestamp,
    ...d.row(o, ctx),
  }));
  const columns = d.columns.filter((c) => c.key !== 'namespace' || d.namespaced);
  return { kind, columns, rows, detailable: kind !== 'events', metricsAvailable: kind === 'pods' ? Boolean(ctx.podMetrics) : kind === 'nodes' ? Boolean(ctx.nodeMetrics) : undefined };
}

async function eventsFor(clusterId, kind, ns, name) {
  const d = def(kind);
  const query = { fieldSelector: `involvedObject.name=${name},involvedObject.kind=${d.kind}`, limit: 100 };
  const items = d.namespaced
    ? (await k8s.get(clusterId, `/api/v1/namespaces/${ns}/events`, query)).items
    : (await k8s.get(clusterId, '/api/v1/events', query)).items;
  const ts = (e) => e.lastTimestamp || e.eventTime || e.metadata.creationTimestamp;
  return items.sort((a, b) => String(ts(b)).localeCompare(String(ts(a)))).map((e) => ({
    type: e.type, reason: e.reason, message: e.message, count: e.count || 1, last: ts(e),
  }));
}

async function getObject(clusterId, kind, ns, name) {
  const d = await resolve(clusterId, kind);
  if (d.namespaced) assertNamespace(ns);
  return sanitizeObject(await k8s.get(clusterId, pathFor(d, kind, ns, name)));
}

async function detail(clusterId, kind, ns, name) {
  const object = await getObject(clusterId, kind, ns, name);
  const events = await eventsFor(clusterId, kind, ns, name).catch(() => []);
  const containers = kind === 'pods' ? (object.spec.containers || []).map((c) => c.name) : undefined;
  return { kind, object, yaml: yaml.stringify(object, { lineWidth: 0 }), events, containers };
}

async function overview(clusterId, ns) {
  const partial = [];
  const attempt = async (label, p) => { try { return await p; } catch (e) { partial.push(`${label}: ${e.message}`); return null; } };

  const [nodes, pods, deployments, events, namespaces, nm, pm] = await Promise.all([
    attempt('nodes', listItems(clusterId, 'nodes')),
    attempt('pods', listItems(clusterId, 'pods', ns)),
    attempt('deployments', listItems(clusterId, 'deployments', ns)),
    attempt('events', listItems(clusterId, 'events', ns, { fieldSelector: 'type=Warning', limit: 200 })),
    attempt('namespaces', listItems(clusterId, 'namespaces')),
    nodeMetrics(clusterId),
    podMetrics(clusterId, ns),
  ]);

  const out = { partial, nodes: null, pods: null, deployments: null, namespaces: namespaces ? namespaces.length : null, capacity: null, warnings: [] };

  if (nodes) {
    const ready = nodes.filter((n) => { const c = cond(n, 'Ready'); return c && c.status === 'True'; });
    out.nodes = { total: nodes.length, ready: ready.length, notReady: nodes.filter((n) => !ready.includes(n)).map((n) => n.metadata.name), versions: [...new Set(nodes.map((n) => n.status.nodeInfo.kubeletVersion))] };
    const sum = (f) => nodes.reduce((a, n) => a + f(n), 0);
    out.capacity = {
      cpuAllocatable: sum((n) => qty(n.status.allocatable.cpu)),
      memAllocatable: sum((n) => qty(n.status.allocatable.memory)),
      cpuUsage: nm ? [...nm.values()].reduce((a, v) => a + v.cpu, 0) : null,
      memUsage: nm ? [...nm.values()].reduce((a, v) => a + v.mem, 0) : null,
      cpuRequests: 0, memRequests: 0,
    };
    if (pods) {
      for (const p of pods) {
        if (['Succeeded', 'Failed'].includes(p.status.phase)) continue;
        for (const c of p.spec.containers) {
          out.capacity.cpuRequests += qty(c.resources && c.resources.requests && c.resources.requests.cpu);
          out.capacity.memRequests += qty(c.resources && c.resources.requests && c.resources.requests.memory);
        }
      }
    }
  }

  if (pods) {
    const counts = {};
    for (const p of pods) { const s = podStatus(p); counts[s] = (counts[s] || 0) + 1; }
    out.pods = {
      total: pods.length,
      healthy: pods.filter(isHealthyPod).length,
      statuses: counts,
      cells: pods.map((p) => ({ name: p.metadata.name, namespace: p.metadata.namespace, status: podStatus(p), ok: isHealthyPod(p) }))
        .sort((a, b) => Number(a.ok) - Number(b.ok) || a.namespace.localeCompare(b.namespace)),
      unhealthy: pods.filter((p) => !isHealthyPod(p)).slice(0, 30).map((p) => ({ name: p.metadata.name, namespace: p.metadata.namespace, status: podStatus(p), restarts: podRestarts(p) })),
      topCpu: pm ? [...pm.entries()].sort((a, b) => b[1].cpu - a[1].cpu).slice(0, 5).map(([k, v]) => ({ key: k, value: fmtCpu(v.cpu) })) : null,
      topMem: pm ? [...pm.entries()].sort((a, b) => b[1].mem - a[1].mem).slice(0, 5).map(([k, v]) => ({ key: k, value: fmtBytes(v.mem) })) : null,
    };
  }

  if (deployments) {
    const degraded = deployments.filter((d) => (d.spec.replicas ?? 1) > (d.status.readyReplicas || 0));
    out.deployments = { total: deployments.length, degraded: degraded.slice(0, 30).map((d) => ({ name: d.metadata.name, namespace: d.metadata.namespace, ready: `${d.status.readyReplicas || 0}/${d.spec.replicas ?? 1}` })) , degradedCount: degraded.length };
  }

  if (events) {
    const ts = (e) => e.lastTimestamp || e.eventTime || e.metadata.creationTimestamp;
    out.warnings = events.sort((a, b) => String(ts(b)).localeCompare(String(ts(a)))).slice(0, 25)
      .map((e) => ({ reason: e.reason, object: `${(e.involvedObject.kind || '').toLowerCase()}/${e.involvedObject.name}`, namespace: e.metadata.namespace, message: e.message, count: e.count || 1, last: ts(e) }));
  }
  return out;
}

/** Path of one object, with the CRD version resolved for this cluster. */
async function objectPath(clusterId, kind, ns, name) {
  return pathFor(await resolve(clusterId, kind), kind, ns, name);
}

module.exports = { REGISTRY, pathFor, objectPath, def, list, detail, overview, listItems, getObject, eventsFor, assertNamespace };
