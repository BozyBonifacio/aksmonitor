'use strict';
// Fake Kubernetes API server for the mock console (see run.js). It answers the requests the real
// app makes (lists, single objects, logs, metrics, API group discovery, merge patches and pod
// deletes) from an in-memory copy of a fictional cluster described in data.js. State is worked out
// from the clock, so new pods start, crash loops back off and Argo CD syncs finish without timers,
// and a test can move time forward instead of waiting.

const crypto = require('crypto');
const { Readable } = require('stream');
const { qty } = require('../src/util');
const { SUBSCRIPTION, GITOPS_REPO, SIZES, LOGS } = require('./data');

// plural -> [group, version, kind, namespaced]: the resource types the console can request.
const API = {
  pods: ['', 'v1', 'Pod', true], services: ['', 'v1', 'Service', true], configmaps: ['', 'v1', 'ConfigMap', true],
  secrets: ['', 'v1', 'Secret', true], persistentvolumeclaims: ['', 'v1', 'PersistentVolumeClaim', true], events: ['', 'v1', 'Event', true],
  nodes: ['', 'v1', 'Node', false], namespaces: ['', 'v1', 'Namespace', false], persistentvolumes: ['', 'v1', 'PersistentVolume', false],
  deployments: ['apps', 'v1', 'Deployment', true], statefulsets: ['apps', 'v1', 'StatefulSet', true], daemonsets: ['apps', 'v1', 'DaemonSet', true],
  jobs: ['batch', 'v1', 'Job', true], cronjobs: ['batch', 'v1', 'CronJob', true], ingresses: ['networking.k8s.io', 'v1', 'Ingress', true],
  kustomizations: ['kustomize.toolkit.fluxcd.io', 'v1', 'Kustomization', true], helmreleases: ['helm.toolkit.fluxcd.io', 'v2', 'HelmRelease', true],
  gitrepositories: ['source.toolkit.fluxcd.io', 'v1', 'GitRepository', true], helmrepositories: ['source.toolkit.fluxcd.io', 'v1', 'HelmRepository', true],
  applications: ['argoproj.io', 'v1alpha1', 'Application', true],
};
const TOOL = { 'kustomize.toolkit.fluxcd.io': 'flux', 'helm.toolkit.fluxcd.io': 'flux', 'source.toolkit.fluxcd.io': 'flux', 'argoproj.io': 'argo' };
const FLUX = ['kustomizations', 'helmreleases', 'gitrepositories', 'helmrepositories'];
const WORKLOADS = ['deployments', 'statefulsets', 'daemonsets'];

const USER = 'dev@localhost'; // who auth.js says you are without Easy Auth
const START = 5_000;          // a new pod's containers start this long after it is created
const GONE = 4_000;           // a deleted pod disappears this long after deletion
const OOM_RUN = 50 * 60_000;  // how long the leaking checkout-web container lasts before the kernel kills it
const TTL = 60 * 60_000;      // Kubernetes keeps events for an hour

const fail = (status, message) => Object.assign(new Error(message), { status });
const notFound = () => fail(404, 'the server could not find the requested resource');
const clone = (o) => JSON.parse(JSON.stringify(o));
const iso = (ms) => new Date(ms).toISOString();
const nano = (ms) => `${iso(ms).slice(0, -1)}000000Z`;
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const digestOf = (image) => `sha256:${sha(image)}`;
const imageId = (image) => `${image.replace(/:[^:/]+$/, '')}@${digestOf(image)}`;
const apiVersion = (plural) => (API[plural][0] ? `${API[plural][0]}/${API[plural][1]}` : 'v1');
const matches = (labels = {}, sel = {}) => Object.entries(sel).every(([k, v]) => labels[k] === v);
const field = (o, path) => path.split('.').reduce((v, k) => (v == null ? v : v[k]), o);
const ALPHABET = 'bcdfghjklmnpqrstvwxz2456789';
const token = (seed, n) => sha(seed).slice(0, n * 2).match(/../g).map((h) => ALPHABET[parseInt(h, 16) % ALPHABET.length]).join('');

function dur(s) {
  let ms = 0;
  for (const [, n, u] of String(s).matchAll(/(\d+)(d|h|m|s)/g)) ms += Number(n) * { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1000 }[u];
  return ms;
}

/** Seeded random source: a log line or a name reads the same every time it is produced. */
function rng(seed) {
  let a = parseInt(sha(seed).slice(0, 8), 16);
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Kubelet back-off: the container runs for 3s, then waits 10s, 20s, 40s … up to 5m before the next try. */
function crashLoop(from, now) {
  let start = from; let delay = 10_000; let restarts = 0; let prevStart = null;
  for (;;) {
    const end = start + 3000;
    if (now < end + delay) return { restarts, start, end, running: now < end, prevStart, delay };
    prevStart = start; start = end + delay; delay = Math.min(delay * 2, 300_000); restarts += 1;
  }
}
const backoff = (ms) => (ms >= 60_000 ? `${Math.floor(ms / 60_000)}m${(ms % 60_000) / 1000}s` : `${ms / 1000}s`);

/** The leaking container: killed when it reaches its limit, back 10s later, killed again OOM_RUN after that. */
function oomCycle(first, now) {
  const n = Math.max(0, Math.floor((now - first) / (OOM_RUN + 10_000)));
  return { at: first + n * (OOM_RUN + 10_000), extra: n };
}

/** One run of a container's log: head lines, a steady stream over time, then crash or exit lines. */
function logRun(profile, run, x) {
  const crashed = run.end === 'crash';
  const head = [...profile.start(x), ...(crashed || !profile.ready ? [] : profile.ready(x))];
  const last = crashed ? (profile.crash ? profile.crash(x) : []) : run.end === 'done' && profile.done ? profile.done(x) : [];
  const every = profile.steady && !crashed ? (profile.every || 60) * 1000 : 0;
  const from = run.from + 2000;
  const count = (to) => (every ? Math.max(0, Math.floor((to - from) / every)) : 0);
  const steady = (k) => {
    const r = rng(`${x.uid}|${x.container}|${k}`);
    const t = from + k * every + Math.floor(r() * every * 0.8);
    return [t, profile.steady(r, k, x, t)];
  };
  return {
    tail(to, n) {
      const s = count(to); const total = head.length + s + last.length; const out = [];
      for (let i = Math.max(0, total - n); i < total; i += 1) {
        if (i < head.length) out.push([run.from + i * 120, head[i]]);
        else if (i < head.length + s) out.push(steady(i - head.length));
        else out.push([to - (total - i) * 150, last[i - head.length - s]]);
      }
      return { lines: out, next: s };
    },
    since(k, to) {
      const out = [];
      for (const n = count(to); k < n; k += 1) out.push(steady(k));
      return { lines: out, next: k };
    },
  };
}

class FakeCluster {
  constructor(spec, now) {
    this.spec = spec;
    this.now = now;
    this.t0 = now();
    this.rv = 0;
    this.store = Object.fromEntries(Object.keys(API).filter((k) => k !== 'events').map((k) => [k, []]));
    this.events = [];
    this.nodes = new Map();
    const resourceId = `/subscriptions/${SUBSCRIPTION}/resourceGroups/${spec.resourceGroup}/providers/Microsoft.ContainerService/managedClusters/${spec.name}`;
    this.resourceId = resourceId;
    this.id = Buffer.from(resourceId.toLowerCase()).toString('base64url');
    if (!spec.unreachable) this.seed();
  }

  /** What Azure Resource Manager says about the cluster, in the shape azure.js discovery returns. */
  summary() {
    const s = this.spec;
    return {
      id: this.id, source: 'arm', resourceId: this.resourceId, name: s.name, resourceGroup: s.resourceGroup, subscriptionId: SUBSCRIPTION,
      location: s.location, kubernetesVersion: s.version, powerState: s.powerState || 'Running', provisioningState: 'Succeeded',
      aadEnabled: true, azureRbac: false, localAccountsDisabled: true, privateCluster: Boolean(s.privateCluster),
      nodePools: s.pools.map((p) => ({ name: p.name, count: s.powerState === 'Stopped' ? 0 : p.nodes, vmSize: p.size, mode: p.name === 'system' ? 'System' : 'User' })),
    };
  }

  // ---- Building the fictional cluster ------------------------------------------------------------

  ago(s) { return this.t0 - dur(s); }

  uuid(seed) { const u = sha(`${this.spec.name}|${seed}`); return `${u.slice(0, 8)}-${u.slice(8, 12)}-4${u.slice(13, 16)}-a${u.slice(17, 20)}-${u.slice(20, 32)}`; }

  meta(name, ns, at, extra = {}) {
    this.rv += 1;
    return { name, ...(ns ? { namespace: ns } : {}), uid: this.uuid(`uid|${this.rv}`), resourceVersion: String(4_000_000 + this.rv * 37), creationTimestamp: iso(at), ...extra };
  }

  add(plural, obj, mock = null) {
    const o = { apiVersion: apiVersion(plural), kind: API[plural][2], ...obj };
    Object.defineProperty(o, '_mock', { value: mock, writable: true, enumerable: false }); // never serialised
    this.store[plural].push(o);
    return o;
  }

  seed() {
    const s = this.spec;
    for (const pool of s.pools) for (let i = 0; i < pool.nodes; i += 1) this.addNode(pool, i);
    for (const ns of s.namespaces) {
      this.add('namespaces', { metadata: this.meta(ns, '', this.ago(s.age), { labels: { 'kubernetes.io/metadata.name': ns } }), spec: { finalizers: ['kubernetes'] }, status: { phase: 'Active' } });
      this.add('configmaps', { metadata: this.meta('kube-root-ca.crt', ns, this.ago(s.age)), data: { 'ca.crt': '-----BEGIN CERTIFICATE-----\n(fictional cluster CA)\n-----END CERTIFICATE-----\n' } });
    }
    for (const w of s.workloads) this.addWorkload(w);
    for (const [ns, name, type, ip, ports, external] of s.services) {
      this.add('services', {
        metadata: this.meta(name, ns, this.ago(s.age)),
        spec: { type, clusterIP: ip, clusterIPs: [ip], ports: ports.map((p) => { const [port, protocol] = p.split('/'); return { name: `${protocol.toLowerCase()}-${port}`, port: Number(port), protocol, targetPort: Number(port) }; }), ...(name === 'kubernetes' ? {} : { selector: { app: name } }), sessionAffinity: 'None', ipFamilies: ['IPv4'] },
        status: { loadBalancer: external ? { ingress: [{ ip: external, ipMode: 'VIP' }] } : {} },
      });
    }
    for (const [ns, name, service, hosts, address] of s.ingresses) {
      this.add('ingresses', {
        metadata: this.meta(name, ns, this.ago('33d')),
        spec: { ingressClassName: 'webapprouting.kubernetes.azure.com', tls: [{ hosts, secretName: `${name}-tls` }], rules: hosts.map((host) => ({ host, http: { paths: [{ path: '/', pathType: 'Prefix', backend: { service: { name: service, port: { number: 80 } } } }] } })) },
        status: { loadBalancer: { ingress: [{ ip: address }] } },
      });
    }
    for (const [ns, name, data] of s.configmaps) this.add('configmaps', { metadata: this.meta(name, ns, this.ago('33d')), data });
    for (const [ns, name, type, values] of s.secrets) {
      this.add('secrets', { metadata: this.meta(name, ns, this.ago('33d')), type, data: Object.fromEntries(Object.entries(values).map(([k, v]) => [k, Buffer.from(v).toString('base64')])) });
    }
    for (const plural of FLUX) for (const f of (s.flux && s.flux[plural]) || []) this.addFlux(plural, f);
    for (const a of s.argo || []) this.addArgo(a);
  }

  addNode(pool, i) {
    const s = this.spec;
    const name = `aks-${pool.name}-${pool.id}-vmss${String(i).padStart(6, '0')}`;
    const lost = pool.notReady && pool.notReady.index === i ? this.ago(pool.notReady.since) : 0;
    const node = { name, pool: pool.name, ready: !lost, lost, ip: `10.224.0.${4 + this.nodes.size}`, index: this.nodes.size };
    this.nodes.set(name, node);
    const cond = (type, status, reason, message) => (lost
      ? { type, status: 'Unknown', reason: 'NodeStatusUnknown', message: 'Kubelet stopped posting node status.', lastHeartbeatTime: iso(lost), lastTransitionTime: iso(lost + 40_000) }
      : { type, status, reason, message, lastHeartbeatTime: iso(this.t0 - 20_000), lastTransitionTime: iso(this.ago(s.nodeAge)) });
    const taints = [
      ...(pool.name === 'system' ? [{ key: 'CriticalAddonsOnly', value: 'true', effect: 'NoSchedule' }] : []),
      ...(lost ? [{ key: 'node.kubernetes.io/unreachable', effect: 'NoSchedule', timeAdded: iso(lost + 40_000) }, { key: 'node.kubernetes.io/unreachable', effect: 'NoExecute', timeAdded: iso(lost + 45_000) }] : []),
    ];
    const size = SIZES[pool.size];
    const obj = this.add('nodes', {
      metadata: this.meta(name, '', this.ago(s.nodeAge), {
        labels: {
          agentpool: pool.name, 'kubernetes.azure.com/agentpool': pool.name, 'kubernetes.azure.com/mode': pool.name === 'system' ? 'system' : 'user',
          'kubernetes.io/os': 'linux', 'kubernetes.io/hostname': name, 'node.kubernetes.io/instance-type': pool.size,
          'topology.kubernetes.io/region': s.location, 'topology.kubernetes.io/zone': `${s.location}-${(i % 3) + 1}`,
        },
      }),
      spec: {
        providerID: `azure:///subscriptions/${SUBSCRIPTION}/resourceGroups/mc_${s.resourceGroup}_${s.name}_${s.location}/providers/Microsoft.Compute/virtualMachineScaleSets/aks-${pool.name}-${pool.id}-vmss/virtualMachines/${i}`,
        ...(taints.length ? { taints } : {}),
      },
      status: {
        capacity: { ...size.capacity, pods: '110', 'ephemeral-storage': '129886128Ki' },
        allocatable: { ...size.allocatable, pods: '110', 'ephemeral-storage': '119703055367' },
        conditions: [
          cond('MemoryPressure', 'False', 'KubeletHasSufficientMemory', 'kubelet has sufficient memory available'),
          cond('DiskPressure', 'False', 'KubeletHasNoDiskPressure', 'kubelet has no disk pressure'),
          cond('PIDPressure', 'False', 'KubeletHasSufficientPID', 'kubelet has sufficient PID available'),
          cond('Ready', 'True', 'KubeletReady', 'kubelet is posting ready status'),
        ],
        addresses: [{ type: 'InternalIP', address: node.ip }, { type: 'Hostname', address: name }],
        nodeInfo: { kubeletVersion: `v${s.version}`, kubeProxyVersion: `v${s.version}`, osImage: s.osImage, kernelVersion: s.kernel, containerRuntimeVersion: 'containerd://1.7.27-1', operatingSystem: 'linux', architecture: 'amd64' },
      },
    });
    if (lost) this.event(this.ref(obj), 'NodeNotReady', `Node ${name} status is now: NodeNotReady`, { at: lost + 40_000, component: 'node-controller' });
  }

  addWorkload(w) {
    const age = this.ago(w.age || this.spec.age);
    const template = {
      metadata: { labels: { app: w.name, 'app.kubernetes.io/name': w.name } },
      spec: {
        containers: w.containers.map((c) => ({
          name: c.name, image: c.image, imagePullPolicy: 'IfNotPresent',
          ...(c.port ? { ports: [{ containerPort: c.port, protocol: c.port === 53 ? 'UDP' : 'TCP' }] } : {}),
          ...(c.env ? { env: c.env.map((e) => (e.secret ? { name: e.name, valueFrom: { secretKeyRef: { name: e.secret.split('/')[0], key: e.secret.split('/')[1] } } } : e)) } : {}),
          ...(c.envFrom ? { envFrom: [{ configMapRef: { name: c.envFrom } }] } : {}),
          resources: { ...(c.cpu || c.memory ? { requests: { ...(c.cpu ? { cpu: c.cpu } : {}), ...(c.memory ? { memory: c.memory } : {}) } } : {}), ...(c.limit ? { limits: { memory: c.limit } } : {}) },
          ...(c.readiness ? { readinessProbe: { httpGet: { path: c.readiness, port: c.port }, periodSeconds: 10, failureThreshold: 3 } } : {}),
          terminationMessagePath: '/dev/termination-log', terminationMessagePolicy: 'File',
        })),
        ...(w.kind === 'daemonsets' ? { tolerations: [{ operator: 'Exists' }] } : w.pool === 'system' ? { tolerations: [{ key: 'CriticalAddonsOnly', operator: 'Exists' }] } : {}),
      },
    };
    const selector = { matchLabels: { app: w.name } };
    const meta = this.meta(w.name, w.ns, age, { generation: 1, labels: { app: w.name } });
    const mock = { plural: w.kind, w };

    if (w.kind === 'pods') return this.spawn({ spec: { template }, _mock: mock }, { at: this.ago(w.age) });
    if (w.kind === 'cronjobs') return this.addCronJob(w, template, meta);

    const spec = {
      deployments: { replicas: w.replicas, selector, template, revisionHistoryLimit: 10, progressDeadlineSeconds: 600, strategy: w.strategy === 'Recreate' ? { type: 'Recreate' } : { type: 'RollingUpdate', rollingUpdate: { maxSurge: '25%', maxUnavailable: '25%' } } },
      statefulsets: { replicas: w.replicas, selector, template, serviceName: w.name, podManagementPolicy: 'OrderedReady', updateStrategy: { type: 'RollingUpdate', rollingUpdate: { partition: 0 } }, ...(w.claim ? { volumeClaimTemplates: [{ metadata: { name: w.claim[0] }, spec: { accessModes: ['ReadWriteOnce'], storageClassName: w.claim[2], resources: { requests: { storage: w.claim[1] } } } }] } : {}) },
      daemonsets: { selector, template, updateStrategy: { type: 'RollingUpdate', rollingUpdate: { maxUnavailable: 1, maxSurge: 0 } } },
    }[w.kind];
    if (w.kind === 'deployments') meta.annotations = { 'deployment.kubernetes.io/revision': '1' };
    const owner = this.add(w.kind, { metadata: meta, spec, status: {} }, mock);

    if (w.kind === 'daemonsets') {
      for (const n of this.nodes.values()) this.spawn(owner, { node: n.name, scenario: n.ready ? 'running' : 'nodelost', at: this.ago(w.podAge || this.spec.nodeAge) });
      return owner;
    }
    const pods = w.pods || Array.from({ length: w.replicas }, () => ({}));
    pods.forEach((p, i) => {
      const opts = { scenario: p.scenario, at: this.ago(p.age || w.podAge || w.age || this.spec.age), ordinal: i, restarts: p.restarts, oom: p.oom && this.ago(p.oom) };
      if (p.old) {
        // A pod from the previous ReplicaSet, still running the previous image.
        opts.spec = clone(template.spec);
        opts.spec.containers[0].image = opts.spec.containers[0].image.replace(/:[^:]+$/, `:${p.old}`);
        opts.hash = token(`${w.name}|${p.old}`, 10);
      }
      this.spawn(owner, opts);
    });
    const fresh = pods.filter((p) => !p.old && p.age).map((p) => this.ago(p.age));
    if (pods.some((p) => p.old) && fresh.length) {
      this.event(this.ref(owner), 'ScalingReplicaSet', `Scaled up replica set ${w.name}-${this.hashOf(owner)} from 0 to 1`, { at: Math.min(...fresh), component: 'deployment-controller' });
    }
    if (w.claim) for (let i = 0; i < w.replicas; i += 1) this.addClaim(w, i, age);
    return owner;
  }

  addClaim(w, i, at) {
    const [claim, size, storageClassName] = w.claim;
    const name = `${claim}-${w.name}-${i}`;
    const pvc = this.add('persistentvolumeclaims', {
      metadata: this.meta(name, w.ns, at, { labels: { app: w.name }, annotations: { 'pv.kubernetes.io/bind-completed': 'yes', 'volume.kubernetes.io/storage-provisioner': 'disk.csi.azure.com' } }),
      spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: size } }, storageClassName, volumeMode: 'Filesystem' },
      status: { phase: 'Bound', accessModes: ['ReadWriteOnce'], capacity: { storage: size } },
    });
    const pv = `pvc-${pvc.metadata.uid}`;
    pvc.spec.volumeName = pv;
    this.add('persistentvolumes', {
      metadata: this.meta(pv, '', at, { annotations: { 'pv.kubernetes.io/provisioned-by': 'disk.csi.azure.com' } }),
      spec: {
        accessModes: ['ReadWriteOnce'], capacity: { storage: size }, claimRef: { kind: 'PersistentVolumeClaim', namespace: w.ns, name, uid: pvc.metadata.uid },
        csi: { driver: 'disk.csi.azure.com', fsType: 'ext4', volumeHandle: `/subscriptions/${SUBSCRIPTION}/resourceGroups/mc_${this.spec.resourceGroup}_${this.spec.name}_${this.spec.location}/providers/Microsoft.Compute/disks/${pv}` },
        persistentVolumeReclaimPolicy: 'Delete', storageClassName, volumeMode: 'Filesystem',
      },
      status: { phase: 'Bound' },
    });
  }

  addCronJob(w, template, meta) {
    const every = dur(w.every);
    template.spec.restartPolicy = 'Never';
    const cj = this.add('cronjobs', {
      metadata: meta,
      spec: { schedule: w.schedule, suspend: Boolean(w.suspend), concurrencyPolicy: 'Forbid', successfulJobsHistoryLimit: 3, failedJobsHistoryLimit: 1, jobTemplate: { spec: { backoffLimit: 1, template } } },
      status: {},
    }, { plural: 'cronjobs', w });
    const lastRun = w.lastRun ? this.ago(w.lastRun) : Math.floor(this.t0 / every) * every;
    cj.status.lastScheduleTime = iso(lastRun);
    for (const j of w.jobs) {
      const at = lastRun - j.runsAgo * every;
      const name = `${w.name}-${Math.floor(at / 60_000)}`;
      const job = this.add('jobs', {
        metadata: this.meta(name, w.ns, at, { labels: { 'job-name': name }, ownerReferences: [{ apiVersion: 'batch/v1', kind: 'CronJob', name: w.name, uid: cj.metadata.uid, controller: true, blockOwnerDeletion: true }] }),
        spec: { backoffLimit: 1, completions: 1, parallelism: 1, selector: { matchLabels: {} }, template: clone(template) },
        status: {},
      }, { plural: 'jobs', w });
      const uid = job.metadata.uid;
      job.spec.selector.matchLabels['batch.kubernetes.io/controller-uid'] = uid;
      job.spec.template.metadata.labels['batch.kubernetes.io/controller-uid'] = uid;
      job.spec.template.metadata.labels['job-name'] = name;
      const ref = this.ref(job);
      this.event(this.ref(cj), 'SuccessfulCreate', `Created job ${name}`, { at, component: 'cronjob-controller' });
      if (j.result === 'completed') {
        const pod = this.spawn(job, { scenario: 'completed', at: at + 1000, endAfter: 41_000 });
        const end = pod._mock.endAt;
        job.status = { startTime: iso(at), completionTime: iso(end + 1000), succeeded: 1, ready: 0, terminating: 0, conditions: [{ type: 'SuccessCriteriaMet', status: 'True', lastProbeTime: iso(end), lastTransitionTime: iso(end) }, { type: 'Complete', status: 'True', lastProbeTime: iso(end + 1000), lastTransitionTime: iso(end + 1000) }] };
        cj.status.lastSuccessfulTime = iso(end + 1000);
        this.event(ref, 'Completed', 'Job completed', { at: end + 1000, component: 'job-controller' });
      } else {
        const first = this.spawn(job, { scenario: 'failed', at: at + 1000, endAfter: 2500 });
        const second = this.spawn(job, { scenario: 'failed', at: first._mock.endAt + 10_000, endAfter: 2500 });
        const end = second._mock.endAt + 1000;
        job.status = { startTime: iso(at), failed: 2, ready: 0, terminating: 0, conditions: [{ type: 'FailureTarget', status: 'True', reason: 'BackoffLimitExceeded', message: 'Job has reached the specified backoff limit', lastProbeTime: iso(end), lastTransitionTime: iso(end) }, { type: 'Failed', status: 'True', reason: 'BackoffLimitExceeded', message: 'Job has reached the specified backoff limit', lastProbeTime: iso(end), lastTransitionTime: iso(end) }] };
        this.event(ref, 'BackoffLimitExceeded', 'Job has reached the specified backoff limit', { type: 'Warning', at: end, component: 'job-controller' });
        this.event(this.ref(cj), 'SawCompletedJob', `Saw completed job: ${name}, condition: Failed`, { at: end + 1000, component: 'cronjob-controller' });
      }
    }
    return cj;
  }

  addFlux(plural, f) {
    const ns = f.ns || 'flux-system';
    const head = sha(`${this.spec.name}|gitops|main`).slice(0, 40);
    const rev = `main@sha1:${head}`;
    const at = this.ago(f.age);
    const changed = iso(this.ago('3h'));
    const ok = (reason, message) => ({ type: 'Ready', status: 'True', reason, message, lastTransitionTime: changed, observedGeneration: 1 });
    const ready = f.fail ? { type: 'Ready', status: 'False', reason: f.fail.reason, message: f.fail.message, lastTransitionTime: iso(this.ago(f.fail.since)), observedGeneration: 1 } : null;
    let spec; let status;
    if (plural === 'gitrepositories') {
      const kept = f.fail ? `main@sha1:${sha(`${f.url}|old`).slice(0, 40)}` : rev;
      spec = { interval: '1m', url: f.url, ref: { branch: f.branch }, secretRef: { name: 'flux-system' }, timeout: '60s' };
      status = { observedGeneration: 1, artifact: { revision: kept, digest: `sha256:${sha(kept)}`, path: `gitrepository/${ns}/${f.name}/${kept.slice(-40)}.tar.gz`, lastUpdateTime: changed, size: 48213 }, conditions: [ready || ok('Succeeded', `stored artifact for revision '${rev}'`)] };
    } else if (plural === 'helmrepositories') {
      spec = { interval: '1h', url: f.url, ...(f.type ? { type: f.type } : {}) };
      // OCI Helm repositories have no status in Flux v2; the console shows them as Ready.
      status = f.type === 'oci' ? {} : { observedGeneration: 1, artifact: { revision: `sha256:${sha(f.url)}`, lastUpdateTime: changed, size: 912340 }, conditions: [ok('Succeeded', `stored artifact: revision 'sha256:${sha(f.url)}'`)] };
    } else if (plural === 'kustomizations') {
      spec = { interval: '10m', path: f.path, prune: true, wait: true, timeout: '5m', sourceRef: { kind: 'GitRepository', name: 'flux-system' } };
      status = { observedGeneration: 1, lastAppliedRevision: rev, lastAttemptedRevision: rev, conditions: [ready || ok('ReconciliationSucceeded', `Applied revision: ${rev}`)] };
    } else {
      spec = { interval: '30m', chart: { spec: { chart: f.chart, version: `${f.version.split('.')[0]}.x`, sourceRef: { kind: 'HelmRepository', name: f.repo, namespace: 'flux-system' }, interval: '1h' } }, values: {}, ...(f.suspend ? { suspend: true } : {}) };
      status = {
        observedGeneration: 1, lastAttemptedRevision: f.version, lastAttemptedGeneration: 1,
        conditions: [ok('UpgradeSucceeded', `Helm upgrade succeeded for release ${ns}/${f.name}.v${f.revision} with chart ${f.chart}@${f.version}`), { type: 'Released', status: 'True', reason: 'UpgradeSucceeded', message: `Helm upgrade succeeded for release ${ns}/${f.name}.v${f.revision} with chart ${f.chart}@${f.version}`, lastTransitionTime: changed }],
        history: [{ name: f.name, namespace: ns, chartName: f.chart, chartVersion: f.version, version: f.revision, status: 'deployed', firstDeployed: iso(at), lastDeployed: changed }],
      };
    }
    const obj = this.add(plural, { metadata: this.meta(f.name, ns, at, { generation: 1, finalizers: ['finalizers.fluxcd.io'] }), spec, status }, { plural, fail: f.fail });
    if (f.fail) this.event(this.ref(obj), f.fail.reason, f.fail.message, { type: 'Warning', at: this.ago(f.fail.since), every: dur(f.fail.every), component: plural === 'gitrepositories' ? 'source-controller' : 'kustomize-controller' });
  }

  addArgo(a) {
    const head = sha(`${this.spec.name}|argo|main`).slice(0, 40);
    const deployed = a.sync === 'OutOfSync' ? sha(`${this.spec.name}|argo|previous`).slice(0, 40) : head;
    const source = { repoURL: GITOPS_REPO, path: a.path, targetRevision: 'main' };
    const ns = a.dest || a.name;
    const done = this.ago('2d');
    const main = (a.rollout && a.rollout.deployment) || (a.degraded && a.degraded.name);
    const resources = [
      { version: 'v1', kind: 'Namespace', name: ns, status: 'Synced' },
      ...(main ? [{ group: 'apps', version: 'v1', kind: 'Deployment', namespace: ns, name: main, status: a.sync || 'Synced', health: a.degraded ? { status: 'Degraded', message: a.degraded.message } : { status: 'Healthy' } }] : []),
    ];
    this.add('applications', {
      metadata: this.meta(a.name, 'argocd', this.ago(a.age), { finalizers: ['resources-finalizer.argocd.argoproj.io'] }),
      spec: {
        project: 'default', source, destination: { server: 'https://kubernetes.default.svc', namespace: ns },
        syncPolicy: a.sync === 'OutOfSync' ? { syncOptions: ['CreateNamespace=true'] } : { automated: { prune: false, selfHeal: true }, syncOptions: ['CreateNamespace=true'] },
      },
      status: {
        sync: { status: a.sync || 'Synced', revision: head, comparedTo: { source, destination: { server: 'https://kubernetes.default.svc', namespace: ns } } },
        health: { status: a.health || 'Healthy' },
        resources, sourceType: 'Kustomize', reconciledAt: iso(this.t0 - 95_000),
        operationState: { operation: { sync: { revision: deployed } }, phase: 'Succeeded', message: 'successfully synced (all tasks run)', startedAt: iso(done - 4000), finishedAt: iso(done), syncResult: { revision: deployed, source } },
        history: [{ id: 7, revision: deployed, deployedAt: iso(done), deployStartedAt: iso(done - 4000), source }],
      },
    }, { plural: 'applications', head, rollout: a.rollout });
  }

  // ---- Pods -------------------------------------------------------------------------------------

  hashOf(owner) { return token(JSON.stringify(owner.spec.template), 10); }

  place(pool = 'user') {
    const ready = [...this.nodes.values()].filter((n) => n.ready);
    const fits = ready.filter((n) => n.pool === pool);
    const load = (n) => this.store.pods.filter((p) => p.spec.nodeName === n.name && !p._mock.deletedAt).length;
    return (fits.length ? fits : ready).sort((a, b) => load(a) - load(b) || a.index - b.index)[0].name;
  }

  /** Create a pod for owner (a workload, a Job, or a bare pod's own definition), with its kubelet events. */
  spawn(owner, { scenario = 'running', at = this.now(), node, ordinal = 0, restarts = 0, oom = 0, spec, hash, endAfter = 0 } = {}) {
    const { plural, w } = owner._mock;
    const tpl = clone(owner.spec.template);
    const h = hash || this.hashOf(owner);
    const labels = { ...tpl.metadata.labels };
    const suffix = () => token(`${this.spec.name}|pod|${this.rv}`, 5);
    let name = w.name; let ref = null;
    if (plural === 'deployments') {
      labels['pod-template-hash'] = h;
      name = `${w.name}-${h}-${suffix()}`;
      ref = { apiVersion: 'apps/v1', kind: 'ReplicaSet', name: `${w.name}-${h}`, uid: this.uuid(`rs|${w.ns}|${w.name}|${h}`) };
    } else if (plural === 'statefulsets') {
      name = `${w.name}-${ordinal}`;
      Object.assign(labels, { 'controller-revision-hash': `${w.name}-${h}`, 'statefulset.kubernetes.io/pod-name': name, 'apps.kubernetes.io/pod-index': String(ordinal) });
      ref = { apiVersion: 'apps/v1', kind: 'StatefulSet', name: w.name, uid: owner.metadata.uid };
    } else if (plural === 'daemonsets') {
      labels['controller-revision-hash'] = h;
      name = `${w.name}-${suffix()}`;
      ref = { apiVersion: 'apps/v1', kind: 'DaemonSet', name: w.name, uid: owner.metadata.uid };
    } else if (plural === 'jobs') {
      name = `${owner.metadata.name}-${suffix()}`;
      ref = { apiVersion: 'batch/v1', kind: 'Job', name: owner.metadata.name, uid: owner.metadata.uid };
    }
    const podSpec = spec ? clone(spec) : tpl.spec;
    delete podSpec.nodeName;
    const nodeName = scenario === 'pending' ? undefined : node || this.place(w.pool);
    const pod = this.add('pods', {
      metadata: this.meta(name, w.ns, at, { labels, ...(ref ? { ownerReferences: [{ ...ref, controller: true, blockOwnerDeletion: true }] } : {}) }),
      spec: {
        ...podSpec, ...(nodeName ? { nodeName } : {}),
        ...(w.claim ? { volumes: [{ name: w.claim[0], persistentVolumeClaim: { claimName: `${w.claim[0]}-${name}` } }] } : {}),
        serviceAccountName: 'default', restartPolicy: plural === 'jobs' ? 'Never' : 'Always', terminationGracePeriodSeconds: 30, dnsPolicy: 'ClusterFirst', schedulerName: 'default-scheduler',
      },
    }, {
      scenario, created: at, startAt: at + START, endAt: at + START + endAfter, restarts, oomAt: oom, ordinal, hash: h,
      owner: ref ? { plural, name: plural === 'jobs' ? owner.metadata.name : w.name } : null,
      load: w.load ?? 0.3, mem: w.mem ?? 0.55, unschedulable: w.unschedulable,
      logs: Object.fromEntries(w.containers.map((c) => [c.name, c.logs || 'generic'])),
    });
    this.lifecycle(pod);
    return pod;
  }

  /** The events a real scheduler and kubelet would record for this pod, dated as they would happen. */
  lifecycle(pod) {
    const m = pod._mock; const ref = this.ref(pod); const at = m.created; const host = pod.spec.nodeName;
    const { name, namespace, uid } = pod.metadata;
    const [main] = pod.spec.containers;
    if (m.scenario === 'pending') return this.event(ref, 'FailedScheduling', m.unschedulable, { type: 'Warning', at, every: 300_000, component: 'default-scheduler' });
    this.event(ref, 'Scheduled', `Successfully assigned ${namespace}/${name} to ${host}`, { at, component: 'default-scheduler' });
    if (m.scenario === 'imagepull') {
      const img = main.image;
      this.event(ref, 'Pulling', `Pulling image "${img}"`, { at: at + 1000, every: 300_000, host });
      this.event(ref, 'Failed', `Failed to pull image "${img}": rpc error: code = NotFound desc = failed to pull and unpack image "${img}": failed to resolve reference "${img}": ${img}: not found`, { type: 'Warning', at: at + 3000, every: 300_000, host });
      this.event(ref, 'Failed', 'Error: ErrImagePull', { type: 'Warning', at: at + 3000, every: 300_000, host });
      this.event(ref, 'BackOff', `Back-off pulling image "${img}"`, { at: at + 15_000, every: 60_000, host });
      this.event(ref, 'Failed', 'Error: ImagePullBackOff', { type: 'Warning', at: at + 15_000, every: 60_000, host });
      return undefined;
    }
    for (const c of pod.spec.containers) {
      this.event(ref, 'Pulled', `Container image "${c.image}" already present on machine`, { at: at + 1500, host });
      this.event(ref, 'Created', `Created container: ${c.name}`, { at: m.startAt - 300, host });
      this.event(ref, 'Started', `Started container ${c.name}`, { at: m.startAt, host });
    }
    if (m.scenario === 'crashloop') this.event(ref, 'BackOff', `Back-off restarting failed container ${main.name} in pod ${name}_${namespace}(${uid})`, { type: 'Warning', at: m.startAt + 13_000, every: 300_000, host });
    if (m.scenario === 'unready') this.event(ref, 'Unhealthy', 'Readiness probe failed: HTTP probe failed with statuscode: 503', { type: 'Warning', at: m.startAt + 20_000, every: 10_000, host });
    if (m.scenario === 'nodelost') this.event(ref, 'NodeNotReady', 'Node is not ready', { type: 'Warning', at: this.nodes.get(host).lost + 40_000, component: 'node-controller' });
    if (m.oomAt) {
      const node = this.store.nodes.find((n) => n.metadata.name === host);
      this.event(this.ref(node), 'OOMKilling', `Memory cgroup out of memory: Killed process ${3000 + (parseInt(uid.slice(0, 4), 16) % 6000)} (node) total-vm:1873456kB, anon-rss:523164kB, file-rss:41268kB, shmem-rss:0kB, UID:1000 pgtables:1724kB oom_score_adj:983`, { type: 'Warning', at: m.oomAt, every: OOM_RUN + 10_000, component: 'kernel-monitor', host });
    }
    return undefined;
  }

  stage(pod, now) {
    const m = pod._mock;
    return m.scenario !== 'pending' && now < m.startAt ? 'creating' : m.scenario;
  }

  containerStatus(o, c, s, m, now) {
    const base = { name: c.name, image: c.image, imageID: '', ready: false, started: false, restartCount: 0 };
    const containerID = `containerd://${sha(o.metadata.uid + c.name)}`;
    const pulled = { ...base, imageID: imageId(c.image), containerID };
    const ended = (code, reason, from, to) => ({ terminated: { exitCode: code, reason, startedAt: iso(from), finishedAt: iso(to), containerID } });
    if (s === 'creating') return { ...base, state: { waiting: { reason: 'ContainerCreating' } } };
    if (s === 'imagepull') return { ...base, state: { waiting: { reason: 'ImagePullBackOff', message: `Back-off pulling image "${c.image}"` } } };
    if (s === 'completed' || s === 'failed') return { ...pulled, state: ended(s === 'failed' ? 1 : 0, s === 'failed' ? 'Error' : 'Completed', m.startAt, m.endAt) };
    if (s === 'crashloop') {
      const r = crashLoop(m.startAt, now);
      const prev = r.prevStart === null ? {} : { lastState: ended(1, 'Error', r.prevStart, r.prevStart + 3000) };
      return r.running
        ? { ...pulled, started: true, restartCount: m.restarts + r.restarts, state: { running: { startedAt: iso(r.start) } }, ...prev }
        : { ...pulled, restartCount: m.restarts + r.restarts, state: { waiting: { reason: 'CrashLoopBackOff', message: `back-off ${backoff(r.delay)} restarting failed container=${c.name} pod=${o.metadata.name}` } }, lastState: ended(1, 'Error', r.start, r.end) };
    }
    // running, unready (readiness probe failing) or nodelost (its node stopped reporting)
    const st = { ...pulled, ready: s === 'running', started: true, restartCount: m.restarts, state: { running: { startedAt: iso(m.startAt) } } };
    if (m.oomAt && c === o.spec.containers[0]) {
      const { at, extra } = oomCycle(m.oomAt, now);
      st.restartCount += extra;
      st.lastState = ended(137, 'OOMKilled', at - OOM_RUN, at);
      st.state = now < at + 10_000 ? ended(137, 'OOMKilled', at - OOM_RUN, at) : { running: { startedAt: iso(at + 10_000) } };
      if (now < at + 10_000) st.ready = false;
    }
    return st;
  }

  podView(p) {
    const now = this.now(); const m = p._mock; const o = clone(p);
    const s = this.stage(p, now);
    const node = this.nodes.get(o.spec.nodeName);
    const statuses = o.spec.containers.map((c) => this.containerStatus(o, c, s, m, now));
    const ready = statuses.every((c) => c.ready) && !['completed', 'failed'].includes(s);
    const notReady = statuses.filter((c) => !c.ready).map((c) => c.name).join(' ');
    const cond = (type, ok, extra = {}) => ({ type, status: ok ? 'True' : 'False', lastProbeTime: null, lastTransitionTime: iso(Math.min(m.startAt, now)), ...extra });
    const why = ['completed', 'failed'].includes(s) ? { reason: 'PodCompleted' } : { reason: 'ContainersNotReady', message: `containers with unready status: [${notReady}]` };
    o.status = {
      phase: { creating: 'Pending', imagepull: 'Pending', pending: 'Pending', completed: 'Succeeded', failed: 'Failed' }[s] || 'Running',
      conditions: s === 'pending'
        ? [cond('PodScheduled', false, { reason: 'Unschedulable', message: m.unschedulable, lastTransitionTime: iso(m.created) })]
        : [cond('PodReadyToStartContainers', s !== 'creating'), cond('Initialized', true), cond('Ready', ready, ready ? {} : why), cond('ContainersReady', ready, ready ? {} : why), cond('PodScheduled', true, { lastTransitionTime: iso(m.created) })],
      ...(node ? { hostIP: node.ip, hostIPs: [{ ip: node.ip }], startTime: iso(m.created) } : {}),
      ...(node && s !== 'creating' ? { podIP: `10.244.${node.index}.${(parseInt(o.metadata.uid.slice(0, 4), 16) % 250) + 2}` } : {}),
      ...(s === 'pending' ? {} : { containerStatuses: statuses }),
      qosClass: o.spec.containers.some((c) => c.resources && (c.resources.requests || c.resources.limits)) ? 'Burstable' : 'BestEffort',
    };
    if (m.deletedAt && m.deletedAt <= now) Object.assign(o.metadata, { deletionTimestamp: iso(m.deletedAt + 30_000), deletionGracePeriodSeconds: 30 });
    return o;
  }

  visible(o, now = this.now()) { return !o._mock || !o._mock.created || o._mock.created <= now; }

  ownedPods(owner) {
    const now = this.now(); const sel = owner.spec.selector.matchLabels;
    return this.store.pods.filter((p) => this.visible(p, now) && p.metadata.namespace === owner.metadata.namespace && matches(p.metadata.labels, sel));
  }

  workloadView(w) {
    const now = this.now(); const o = clone(w); const { plural } = w._mock; const h = this.hashOf(w);
    const pods = this.ownedPods(w).filter((p) => !(p._mock.deletedAt <= now)).map((p) => this.podView(p));
    const isReady = (p) => p.status.phase === 'Running' && (p.status.containerStatuses || []).every((c) => c.ready);
    const ready = pods.filter(isReady).length;
    const current = pods.filter((p) => String(p.metadata.labels['pod-template-hash'] || p.metadata.labels['controller-revision-hash']).endsWith(h));
    const want = o.spec.replicas ?? 1;
    if (plural === 'deployments') {
      const stalled = current.some((p) => !isReady(p) && now - Date.parse(p.metadata.creationTimestamp) > 600_000);
      const available = ready >= want - (o.spec.strategy.type === 'Recreate' ? 0 : Math.floor(want * 0.25));
      o.status = {
        observedGeneration: o.metadata.generation, replicas: pods.length, updatedReplicas: current.length, readyReplicas: ready, availableReplicas: ready,
        ...(pods.length > ready ? { unavailableReplicas: pods.length - ready } : {}),
        conditions: [
          available
            ? { type: 'Available', status: 'True', reason: 'MinimumReplicasAvailable', message: 'Deployment has minimum availability.' }
            : { type: 'Available', status: 'False', reason: 'MinimumReplicasUnavailable', message: 'Deployment does not have minimum availability.' },
          stalled
            ? { type: 'Progressing', status: 'False', reason: 'ProgressDeadlineExceeded', message: `ReplicaSet "${w.metadata.name}-${h}" has timed out progressing.` }
            : current.length >= want && current.every(isReady)
              ? { type: 'Progressing', status: 'True', reason: 'NewReplicaSetAvailable', message: `ReplicaSet "${w.metadata.name}-${h}" has successfully progressed.` }
              : { type: 'Progressing', status: 'True', reason: 'ReplicaSetUpdated', message: `ReplicaSet "${w.metadata.name}-${h}" is progressing.` },
        ],
      };
    } else if (plural === 'statefulsets') {
      o.status = { observedGeneration: o.metadata.generation, replicas: pods.length, readyReplicas: ready, availableReplicas: ready, currentReplicas: current.length, updatedReplicas: current.length, currentRevision: `${w.metadata.name}-${h}`, updateRevision: `${w.metadata.name}-${h}`, collisionCount: 0 };
    } else {
      const desired = this.nodes.size;
      o.status = { observedGeneration: o.metadata.generation, desiredNumberScheduled: desired, currentNumberScheduled: pods.length, numberMisscheduled: 0, numberReady: ready, numberAvailable: ready, numberUnavailable: desired - ready, updatedNumberScheduled: current.length };
    }
    return o;
  }

  fluxView(f) {
    const o = clone(f); const m = f._mock;
    if (m && m.busyUntil > this.now()) {
      o.status.conditions = (o.status.conditions || []).map((c) => (c.type === 'Ready' ? { type: 'Ready', status: 'Unknown', reason: 'Progressing', message: 'Reconciliation in progress', lastTransitionTime: iso(m.busyFrom), observedGeneration: o.metadata.generation } : c));
    }
    return o;
  }

  view(plural, o) {
    if (plural === 'pods') return this.podView(o);
    if (WORKLOADS.includes(plural)) return this.workloadView(o);
    if (FLUX.includes(plural)) return this.fluxView(o);
    return clone(o);
  }

  // ---- Events -----------------------------------------------------------------------------------

  ref(o) { return { kind: o.kind, name: o.metadata.name, namespace: o.metadata.namespace || 'default', uid: o.metadata.uid, apiVersion: o.apiVersion }; }

  /** Record an event. With `every`, it repeats (count and lastTimestamp grow) until `until`. */
  event(ref, reason, message, { type = 'Normal', at = this.now(), every = 0, component = 'kubelet', host } = {}) {
    this.events.push({ ref, reason, message, type, first: at, every, component, host, id: this.events.length, until: Infinity });
  }

  eventViews() {
    const now = this.now();
    const out = [];
    for (const e of this.events) {
      const end = Math.min(now, e.until);
      if (e.first > end) continue;
      const n = e.every ? Math.floor((end - e.first) / e.every) : 0;
      const last = e.first + n * e.every;
      if (now - last > TTL) continue;
      out.push({
        apiVersion: 'v1', kind: 'Event',
        metadata: { name: `${e.ref.name}.${sha(`${this.spec.name}|${e.id}`).slice(0, 16)}`, namespace: e.ref.namespace, uid: this.uuid(`event|${e.id}`), resourceVersion: String(5_000_000 + e.id), creationTimestamp: iso(e.first) },
        involvedObject: { kind: e.ref.kind, namespace: e.ref.namespace, name: e.ref.name, uid: e.ref.uid, apiVersion: e.ref.apiVersion },
        reason: e.reason, message: e.message, type: e.type, count: n + 1, firstTimestamp: iso(e.first), lastTimestamp: iso(last),
        source: { component: e.component, ...(e.host ? { host: e.host } : {}) }, reportingComponent: e.component, reportingInstance: e.host || '',
      });
    }
    return out;
  }

  // ---- Controllers: what the cluster does after a change -----------------------------------------

  /** Catch up on anything that finished since the last request. */
  tick() {
    const now = this.now();
    this.store.pods = this.store.pods.filter((p) => !(p._mock.goneAt <= now));
    for (const a of this.store.applications) {
      const m = a._mock;
      if (m.refreshAt && m.refreshAt <= now) {
        delete a.metadata.annotations['argocd.argoproj.io/refresh'];
        if (!Object.keys(a.metadata.annotations).length) delete a.metadata.annotations;
        a.status.reconciledAt = iso(m.refreshAt);
        m.refreshAt = 0;
      }
      if (m.syncAt && m.syncAt <= now) this.finishSync(a, m.syncAt);
    }
  }

  deletePod(pod, at = this.now(), replace = true) {
    const m = pod._mock;
    if (m.deletedAt) return;
    const node = this.nodes.get(pod.spec.nodeName);
    m.deletedAt = at;
    // A pod on a node that stopped reporting stays Terminating: nothing can confirm it is gone.
    m.goneAt = node && !node.ready ? Infinity : at + GONE;
    for (const e of this.events) if (e.ref.uid === pod.metadata.uid) e.until = Math.min(e.until, at);
    if (pod.spec.nodeName && this.stage(pod, at) !== 'creating') {
      for (const c of pod.spec.containers) this.event(this.ref(pod), 'Killing', `Stopping container ${c.name}`, { at, host: pod.spec.nodeName });
    }
    if (!replace || !m.owner || !WORKLOADS.includes(m.owner.plural)) return;
    const owner = this.store[m.owner.plural].find((o) => o.metadata.name === m.owner.name && o.metadata.namespace === pod.metadata.namespace);
    if (!owner || (node && !node.ready)) return;
    // The controller replaces the pod from the same template; what is broken stays broken.
    const scenario = ['crashloop', 'imagepull', 'pending', 'unready'].includes(m.scenario) ? m.scenario : 'running';
    this.spawn(owner, {
      scenario, spec: pod.spec, hash: m.hash, ordinal: m.ordinal,
      node: m.owner.plural === 'daemonsets' ? pod.spec.nodeName : undefined,
      at: m.owner.plural === 'statefulsets' ? m.goneAt : at, // a StatefulSet waits for the old pod to go
    });
  }

  roll(o) {
    const now = this.now(); const { plural, w } = o._mock;
    const pods = this.ownedPods(o).filter((p) => !p._mock.deletedAt).sort((a, b) => a._mock.created - b._mock.created);
    const next = w.next || 'running';
    if (plural === 'daemonsets') {
      pods.filter((p) => this.nodes.get(p.spec.nodeName).ready).forEach((p, i) => {
        this.deletePod(p, now + i * 6000, false);
        this.spawn(o, { node: p.spec.nodeName, at: now + i * 6000 + 3000 });
      });
    } else if (plural === 'statefulsets') {
      pods.reverse().forEach((p, i) => {
        this.deletePod(p, now + i * 10_000, false);
        this.spawn(o, { ordinal: p._mock.ordinal, at: now + i * 10_000 + GONE });
      });
    } else if (o.spec.strategy.type === 'Recreate') {
      pods.forEach((p) => this.deletePod(p, now, false));
      for (let i = 0; i < o.spec.replicas; i += 1) this.spawn(o, { scenario: next, at: now + GONE });
    } else if (next === 'running') {
      for (let i = 0; i < o.spec.replicas; i += 1) this.spawn(o, { at: now + i * 6000 });
      pods.forEach((p, i) => this.deletePod(p, now + i * 6000 + START + 2000, false));
    } else {
      // The new pods never become ready, so the rollout stalls after the surge pod, as it would for real.
      pods.filter((p) => p._mock.scenario !== 'running').forEach((p) => this.deletePod(p, now, false));
      this.spawn(o, { scenario: next, at: now });
    }
    if (plural === 'deployments') this.event(this.ref(o), 'ScalingReplicaSet', `Scaled up replica set ${o.metadata.name}-${this.hashOf(o)} from 0 to ${next === 'running' || o.spec.strategy.type === 'Recreate' ? o.spec.replicas : 1}`, { at: now, component: 'deployment-controller' });
  }

  scale(o, replicas) {
    const now = this.now(); const { plural, w } = o._mock; const from = o.spec.replicas;
    o.spec.replicas = replicas;
    o.metadata.generation += 1;
    const pods = this.ownedPods(o).filter((p) => !p._mock.deletedAt);
    if (plural === 'statefulsets') {
      const have = new Set(pods.map((p) => p._mock.ordinal));
      for (let i = 0; i < replicas; i += 1) {
        if (have.has(i)) continue;
        this.spawn(o, { ordinal: i, at: now });
        this.event(this.ref(o), 'SuccessfulCreate', `create Pod ${w.name}-${i} in StatefulSet ${w.name} successful`, { at: now, component: 'statefulset-controller' });
      }
      for (const p of pods.filter((x) => x._mock.ordinal >= replicas)) {
        this.deletePod(p, now, false);
        this.event(this.ref(o), 'SuccessfulDelete', `delete Pod ${p.metadata.name} in StatefulSet ${w.name} successful`, { at: now, component: 'statefulset-controller' });
      }
      return;
    }
    for (let i = pods.length; i < replicas; i += 1) this.spawn(o, { scenario: w.next || 'running', at: now });
    // Scale down removes pods that are not ready first, then the newest, as the ReplicaSet controller does.
    const ready = (p) => { const v = this.podView(p); return v.status.phase === 'Running' && v.status.containerStatuses.every((c) => c.ready); };
    pods.sort((a, b) => Number(ready(a)) - Number(ready(b)) || b._mock.created - a._mock.created)
      .slice(0, Math.max(0, pods.length - replicas)).forEach((p) => this.deletePod(p, now, false));
    this.event(this.ref(o), 'ScalingReplicaSet', `Scaled ${replicas > from ? 'up' : 'down'} replica set ${w.name}-${this.hashOf(o)} from ${from} to ${replicas}`, { at: now, component: 'deployment-controller' });
  }

  reconcile(o, plural) {
    const now = this.now(); const m = o._mock;
    o.status.lastHandledReconcileAt = o.metadata.annotations['reconcile.fluxcd.io/requestedAt'];
    if (o.spec.suspend) return; // Flux ignores requests for suspended objects
    Object.assign(m, { busyFrom: now, busyUntil: now + 4000 });
    const component = { gitrepositories: 'source-controller', helmrepositories: 'source-controller', helmreleases: 'helm-controller' }[plural] || 'kustomize-controller';
    if (m.fail) this.event(this.ref(o), m.fail.reason, m.fail.message, { type: 'Warning', at: now + 4000, component });
    else this.event(this.ref(o), 'ReconciliationSucceeded', `Reconciliation finished in 3.8s, next run in ${o.spec.interval}`, { at: now + 4000, component });
  }

  sync(a, operation) {
    const now = this.now(); const m = a._mock;
    m.syncAt = now + 5000;
    a.status.operationState = { operation: clone(operation), phase: 'Running', message: 'one or more tasks are running', startedAt: iso(now) };
    this.event(this.ref(a), 'OperationStarted', `${(operation.initiatedBy && operation.initiatedBy.username) || 'Unknown user'} initiated sync to main (${m.head})`, { at: now, component: 'argocd-server' });
  }

  finishSync(a, at) {
    const m = a._mock;
    m.syncAt = 0;
    const source = a.spec.source;
    a.status.sync = { ...a.status.sync, status: 'Synced', revision: m.head };
    a.status.operationState = { ...a.status.operationState, phase: 'Succeeded', message: 'successfully synced (all tasks run)', finishedAt: iso(at), syncResult: { revision: m.head, source } };
    a.status.history = [...(a.status.history || []), { id: (a.status.history || []).length + 7, revision: m.head, deployedAt: iso(at), deployStartedAt: a.status.operationState.startedAt, source }];
    a.status.resources = (a.status.resources || []).map((r) => ({ ...r, status: 'Synced' }));
    a.status.reconciledAt = iso(at);
    delete a.operation;
    this.event(this.ref(a), 'OperationCompleted', `Sync operation to ${m.head} succeeded`, { at, component: 'argocd-application-controller' });
    // The commit that was waiting changes an image, so the sync rolls that deployment.
    const r = m.rollout;
    const dep = r && this.store.deployments.find((d) => d.metadata.name === r.deployment && d.metadata.namespace === a.spec.destination.namespace);
    if (dep && dep.spec.template.spec.containers[0].image !== r.image) {
      dep.spec.template.spec.containers[0].image = r.image;
      dep.metadata.generation += 1;
      this.roll(dep);
    }
  }

  // ---- The API ----------------------------------------------------------------------------------

  reachable() {
    if (this.spec.unreachable) throw fail(502, `Could not reach the cluster API server: getaddrinfo ENOTFOUND ${this.spec.name}-dns-${token(this.spec.name, 8)}.hcp.${this.spec.location}.azmk8s.io`);
  }

  parse(path) {
    let m = /^\/api\/v1(\/.*)?$/.exec(path);
    let group = ''; let version = 'v1'; let rest = '';
    if (m) rest = m[1] || '';
    else if ((m = /^\/apis\/([^/]+)\/([^/]+)(\/.*)?$/.exec(path))) [, group, version, rest = ''] = m;
    else if ((m = /^\/apis\/([^/]+)$/.exec(path))) return { discovery: m[1] };
    else throw notFound();
    let segs = rest.split('/').filter(Boolean).map(decodeURIComponent);
    let ns = '';
    if (segs[0] === 'namespaces' && segs.length >= 3) { ns = segs[1]; segs = segs.slice(2); }
    const [plural, name, sub] = segs;
    if (group === 'metrics.k8s.io') return { metrics: true, plural, ns };
    const api = API[plural];
    if (!api || api[0] !== group || api[1] !== version || (ns && !api[3]) || (TOOL[group] && TOOL[group] !== this.spec.gitops)) throw notFound();
    return { group, plural, ns, name, sub };
  }

  check(verb, p) {
    if (!(this.spec.forbid || []).includes(`${verb} ${p.plural}`)) return;
    const what = p.name ? `${p.plural} "${p.name}"` : p.plural;
    const scope = p.ns ? `in the namespace "${p.ns}"` : 'at the cluster scope';
    throw fail(403, `Forbidden by the cluster (Kubernetes RBAC): ${what} is forbidden: User "${USER}" cannot ${verb} resource "${p.plural}" in API group "${p.group}" ${scope}`);
  }

  find(plural, ns, name) {
    const now = this.now();
    const o = this.store[plural].find((x) => x.metadata.name === name && (x.metadata.namespace || '') === (API[plural][3] ? ns : '') && this.visible(x, now));
    if (!o) throw fail(404, `${plural} "${name}" not found`);
    return o;
  }

  get(path, query = {}) {
    this.reachable();
    this.tick();
    const p = this.parse(path);
    if (p.discovery) {
      const entry = Object.values(API).find(([g]) => g === p.discovery);
      if (!entry || (TOOL[p.discovery] && TOOL[p.discovery] !== this.spec.gitops)) throw notFound();
      const gv = { groupVersion: `${p.discovery}/${entry[1]}`, version: entry[1] };
      return { kind: 'APIGroup', apiVersion: 'v1', name: p.discovery, versions: [gv], preferredVersion: gv };
    }
    if (p.metrics) return this.metrics(p);
    if (p.sub) throw notFound();
    if (p.name) {
      this.check('get', p);
      return this.view(p.plural, this.find(p.plural, p.ns, p.name));
    }
    this.check('list', p);
    const now = this.now();
    let items = p.plural === 'events' ? this.eventViews() : this.store[p.plural].filter((o) => this.visible(o, now)).map((o) => this.view(p.plural, o));
    if (p.ns) items = items.filter((o) => o.metadata.namespace === p.ns);
    if (query.labelSelector) {
      const sel = Object.fromEntries(String(query.labelSelector).split(',').map((s) => s.split('=')));
      items = items.filter((o) => matches(o.metadata.labels, sel));
    }
    if (query.fieldSelector) {
      const pairs = String(query.fieldSelector).split(',').map((s) => s.split('='));
      items = items.filter((o) => pairs.every(([k, v]) => String(field(o, k) ?? '') === v));
    }
    if (query.limit) items = items.slice(0, Number(query.limit));
    return { apiVersion: apiVersion(p.plural), kind: `${API[p.plural][2]}List`, metadata: { resourceVersion: String(4_000_000 + this.rv * 37) }, items };
  }

  usage(pod, c, now) {
    const m = pod._mock; const req = (c.resources && c.resources.requests) || {};
    const phase = (seed) => (parseInt(sha(`${pod.metadata.uid}|${c.name}|${seed}`).slice(0, 6), 16) % 628) / 100;
    const cores = Math.max(0.001, (qty(req.cpu) || 0.02) * m.load * (1 + 0.15 * Math.sin(now / 53_000 + phase('cpu'))));
    let bytes = (qty(req.memory) || 40 * 1024 ** 2) * m.mem * (1 + 0.05 * Math.sin(now / 211_000 + phase('mem')));
    if (m.oomAt && c === pod.spec.containers[0]) {
      // The leak: memory climbs from a third of the limit to the limit over one run.
      const { at } = oomCycle(m.oomAt, now);
      bytes = qty(c.resources.limits.memory) * Math.min(0.97, 0.3 + 0.67 * Math.max(0, now - at - 10_000) / OOM_RUN);
    }
    return { cores, bytes };
  }

  metrics(p) {
    const now = this.now();
    const stamp = { timestamp: iso(now - 15_000), window: '20.047s' };
    const running = this.store.pods.filter((x) => this.visible(x, now) && x.spec.nodeName && this.nodes.get(x.spec.nodeName).ready)
      .filter((x) => (this.podView(x).status.containerStatuses || []).some((c) => c.state.running));
    if (p.plural === 'pods') {
      return {
        kind: 'PodMetricsList', apiVersion: 'metrics.k8s.io/v1beta1', metadata: {},
        items: running.filter((x) => !p.ns || x.metadata.namespace === p.ns).map((x) => ({
          metadata: { name: x.metadata.name, namespace: x.metadata.namespace, labels: x.metadata.labels }, ...stamp,
          containers: x.spec.containers.map((c) => { const u = this.usage(x, c, now); return { name: c.name, usage: { cpu: `${Math.round(u.cores * 1e9)}n`, memory: `${Math.round(u.bytes / 1024)}Ki` } }; }),
        })),
      };
    }
    if (p.plural === 'nodes') {
      return {
        kind: 'NodeMetricsList', apiVersion: 'metrics.k8s.io/v1beta1', metadata: {},
        items: [...this.nodes.values()].filter((n) => n.ready).map((n) => {
          let cores = 0.12; let bytes = 1.4 * 1024 ** 3; // kubelet, containerd and the OS
          for (const x of running.filter((y) => y.spec.nodeName === n.name)) for (const c of x.spec.containers) { const u = this.usage(x, c, now); cores += u.cores; bytes += u.bytes; }
          return { metadata: { name: n.name }, ...stamp, usage: { cpu: `${Math.round(cores * 1e9)}n`, memory: `${Math.round(bytes / 1024)}Ki` } };
        }),
      };
    }
    throw notFound();
  }

  // ---- Logs ---------------------------------------------------------------------------------------

  /** The container runs whose output can be read: the current one and the one before it. */
  runs(pod, now) {
    const m = pod._mock; const s = this.stage(pod, now);
    if (['creating', 'imagepull', 'pending'].includes(s)) return { waiting: s === 'imagepull' ? 'trying and failing to pull image' : 'ContainerCreating' };
    if (s === 'crashloop') {
      const r = crashLoop(m.startAt, now);
      return { current: { from: r.start, to: r.running ? now : r.end, end: r.running ? null : 'crash' }, previous: r.prevStart === null ? null : { from: r.prevStart, to: r.prevStart + 3000, end: 'crash' } };
    }
    if (s === 'completed' || s === 'failed') return { current: { from: m.startAt, to: m.endAt, end: s === 'failed' ? 'crash' : 'done' } };
    if (m.oomAt) {
      const { at } = oomCycle(m.oomAt, now);
      const killed = { from: at - OOM_RUN, to: at, end: 'killed' };
      return now < at + 10_000 ? { current: killed, previous: { from: at - 2 * OOM_RUN - 10_000, to: at - OOM_RUN - 10_000, end: 'killed' } } : { current: { from: at + 10_000, to: now, live: true }, previous: killed };
    }
    return { current: { from: m.startAt, to: now, live: true } };
  }

  logRequest(path, query = {}) {
    this.reachable();
    this.tick();
    const p = this.parse(path);
    if (p.plural !== 'pods' || p.sub !== 'log') throw notFound();
    const pod = this.find('pods', p.ns, p.name);
    const names = pod.spec.containers.map((c) => c.name);
    const name = query.container || (names.length === 1 ? names[0] : '');
    if (!name) throw fail(400, `a container name must be specified for pod ${p.name}, choose one of: [${names.join(' ')}]`);
    const c = pod.spec.containers.find((x) => x.name === name);
    if (!c) throw fail(400, `container ${name} is not valid for pod ${p.name}`);
    if (!pod.spec.nodeName) throw fail(400, `pod ${p.name} does not have a host assigned`);
    const node = this.nodes.get(pod.spec.nodeName);
    if (!node.ready) throw fail(500, `Get "https://${node.ip}:10250/containerLogs/${p.ns}/${p.name}/${name}": dial tcp ${node.ip}:10250: connect: no route to host`);
    const now = this.now();
    const runs = this.runs(pod, now);
    const previous = String(query.previous) === 'true';
    if (runs.waiting && !previous) throw fail(400, `container "${name}" in pod "${p.name}" is waiting to start: ${runs.waiting}`);
    const run = previous ? runs.previous : runs.current;
    if (!run) throw fail(400, `previous terminated container "${name}" in pod "${p.name}" not found`);

    const bad = [...this.nodes.values()].find((n) => !n.ready);
    const x = {
      pod: p.name, ns: p.ns, container: name, workload: pod._mock.owner ? pod._mock.owner.name : p.name, uid: pod.metadata.uid,
      image: c.image, tag: c.image.split(':').pop(), node: pod.spec.nodeName, env: this.spec.env, from: run.from,
      leaky: Boolean(pod._mock.oomAt), unready: pod._mock.scenario === 'unready', ago: (s) => this.ago(s),
      badNode: bad && bad.name, badIp: bad && bad.ip, badSince: bad && bad.lost,
    };
    const log = logRun(LOGS[pod._mock.logs[name]] || LOGS.generic, run, x);
    const stamp = String(query.timestamps) === 'true';
    const text = (lines) => lines.filter(([, l]) => l !== null).map(([t, l]) => `${stamp ? `${nano(t)} ` : ''}${l}\n`).join('');
    const first = log.tail(run.live ? now : run.to, Number(query.tailLines) || 5000);
    let next = first.next;
    return {
      text: text(first.lines),
      // Follow mode: the steady lines written since the last call.
      more: run.live ? () => { const r = log.since(next, this.now()); next = r.next; return text(r.lines); } : null,
    };
  }

  logText(path, query) { return this.logRequest(path, query).text; }

  logStream(path, query = {}) {
    const { text, more } = this.logRequest(path, query);
    let timer = null;
    const stream = new Readable({ read() {}, destroy(err, cb) { clearInterval(timer); cb(err); } });
    if (text) stream.push(text);
    if (String(query.follow) === 'true' && more) {
      timer = setInterval(() => { const add = more(); if (add) stream.push(add); }, 1000);
      timer.unref();
    } else stream.push(null);
    return stream;
  }

  // ---- Changes -----------------------------------------------------------------------------------

  patch(path, body) {
    this.reachable();
    this.tick();
    const p = this.parse(path);
    if (p.discovery || p.metrics || (p.sub && p.sub !== 'scale')) throw notFound();
    this.check('patch', p);
    const o = this.find(p.plural, p.ns, p.name);
    if (p.sub === 'scale') {
      if (!['deployments', 'statefulsets'].includes(p.plural)) throw notFound();
      this.scale(o, body.spec.replicas);
      return { kind: 'Scale', apiVersion: 'autoscaling/v1', metadata: { name: p.name, namespace: p.ns }, spec: { replicas: body.spec.replicas }, status: { replicas: body.spec.replicas } };
    }
    merge(o, body);
    o.metadata.resourceVersion = String(Number(o.metadata.resourceVersion) + 1);
    const annotations = (body.metadata && body.metadata.annotations) || {};
    if (WORKLOADS.includes(p.plural) && body.spec && body.spec.template) {
      o.metadata.generation += 1;
      this.roll(o);
    }
    if (FLUX.includes(p.plural) && annotations['reconcile.fluxcd.io/requestedAt']) this.reconcile(o, p.plural);
    if (p.plural === 'applications') {
      if (annotations['argocd.argoproj.io/refresh']) o._mock.refreshAt = this.now() + 2000;
      if (body.operation) this.sync(o, body.operation);
    }
    return this.view(p.plural, o);
  }

  del(path) {
    this.reachable();
    this.tick();
    const p = this.parse(path);
    if (p.plural !== 'pods' || !p.name || p.sub) throw fail(405, 'The mock cluster only deletes pods.');
    this.check('delete', p);
    const pod = this.find('pods', p.ns, p.name);
    this.deletePod(pod);
    return this.podView(pod);
  }
}

/** JSON merge patch (RFC 7386). The console's strategic merge patches only touch maps, where the two agree. */
function merge(target, patch) {
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete target[k];
    else if (typeof v === 'object' && !Array.isArray(v) && target[k] && typeof target[k] === 'object' && !Array.isArray(target[k])) merge(target[k], v);
    else target[k] = clone(v);
  }
}

module.exports = { FakeCluster, digestOf };
