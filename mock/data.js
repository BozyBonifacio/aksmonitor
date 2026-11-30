'use strict';
// The fictional clusters behind the mock console (see run.js). Every cluster, workload, address,
// image, log line and vulnerability here is invented. Hosts and registries use demo and example
// names (demoacr.azurecr.io, *.example.com, 203.0.113.0/24), the subscription is all zeros and CVE
// ids are CVE-DEMO-*, so nothing points at a real system or a real advisory.
//
// Durations such as '2h4m' count back from the moment the mock server starts.

const SUBSCRIPTION = '00000000-0000-0000-0000-000000000000';
const ACR = 'demoacr.azurecr.io';
const MCR = 'mcr.microsoft.com/oss';
const GITOPS_REPO = 'https://git.example.com/platform/gitops.git';

// The story on aks-demo-dev: payments-db-credentials was rotated this long ago, but the role in
// Postgres kept the old password. payments-api restarted a minute later and has crash-looped since.
const ROTATED = '2h5m';

const SIZES = {
  Standard_D4ds_v5: { capacity: { cpu: '4', memory: '16374624Ki' }, allocatable: { cpu: '3860m', memory: '12880612Ki' } },
  Standard_D8ds_v5: { capacity: { cpu: '8', memory: '32863040Ki' }, allocatable: { cpu: '7820m', memory: '28399040Ki' } },
};

// A container: name, image, requests (cpu, memory), memory limit, port, readiness path, env, and
// the log profile it writes (LOGS below).
const box = (name, image, opts = {}) => ({ name, image, ...opts });

const paymentsApi = (tag) => box('api', `${ACR}/payments/payments-api:${tag}`, {
  cpu: '250m', memory: '512Mi', limit: '1Gi', port: 8080, readiness: '/healthz/ready', logs: 'payments-api',
  env: [
    { name: 'DB_HOST', value: 'payments-db.payments.svc.cluster.local' },
    { name: 'DB_USER', value: 'payments' },
    { name: 'DB_PASSWORD', secret: 'payments-db-credentials/password' },
    // A credential written straight into the pod spec. The console redacts it in YAML and AI prompts.
    { name: 'LEGACY_PARTNER_API_TOKEN', value: 'demo-not-a-real-token-7f3a' },
  ],
});

// ---- What every cluster runs ----------------------------------------------------------------------

const aksSystem = (version) => [
  { kind: 'deployments', ns: 'kube-system', name: 'coredns', replicas: 2, pool: 'system', containers: [box('coredns', `${MCR}/kubernetes/coredns:v1.11.3-2`, { cpu: '100m', memory: '70Mi', limit: '500Mi', port: 53, logs: 'coredns' })] },
  { kind: 'deployments', ns: 'kube-system', name: 'coredns-autoscaler', replicas: 1, pool: 'system', containers: [box('autoscaler', `${MCR}/kubernetes/autoscaler/cluster-proportional-autoscaler:v1.9.0-1`, { cpu: '20m', memory: '10Mi' })] },
  { kind: 'deployments', ns: 'kube-system', name: 'metrics-server', replicas: 2, pool: 'system', containers: [box('metrics-server', `${MCR}/kubernetes/metrics-server:v0.7.2-1`, { cpu: '150m', memory: '100Mi', logs: 'metrics-server' })] },
  { kind: 'deployments', ns: 'kube-system', name: 'konnectivity-agent', replicas: 2, pool: 'system', containers: [box('konnectivity-agent', `${MCR}/kubernetes/apiserver-network-proxy/agent:v0.31.2`, { cpu: '20m', memory: '20Mi' })] },
  { kind: 'daemonsets', ns: 'kube-system', name: 'kube-proxy', containers: [box('kube-proxy', `${MCR}/kubernetes/kube-proxy:v${version}`, { cpu: '100m' })] },
  { kind: 'daemonsets', ns: 'kube-system', name: 'azure-ip-masq-agent', containers: [box('azure-ip-masq-agent', `${MCR}/v2/kubernetes/ip-masq-agent-v2:v0.1.15`, { cpu: '100m', memory: '50Mi' })] },
  { kind: 'daemonsets', ns: 'kube-system', name: 'cloud-node-manager', containers: [box('cloud-node-manager', `${MCR}/v2/kubernetes/azure-cloud-node-manager:v${version}`, { cpu: '50m', memory: '50Mi' })] },
  { kind: 'daemonsets', ns: 'kube-system', name: 'csi-azuredisk-node', containers: [
    box('liveness-probe', `${MCR}/v2/kubernetes-csi/livenessprobe:v2.15.0`, { cpu: '10m', memory: '20Mi' }),
    box('node-driver-registrar', `${MCR}/v2/kubernetes-csi/csi-node-driver-registrar:v2.13.0`, { cpu: '10m', memory: '20Mi' }),
    box('azuredisk', `${MCR}/v2/kubernetes-csi/azuredisk-csi:v1.31.5`, { cpu: '10m', memory: '20Mi' }),
  ] },
  { kind: 'deployments', ns: 'app-routing-system', name: 'nginx', replicas: 2, pool: 'system', containers: [box('controller', `${MCR}/kubernetes/ingress/nginx-ingress-controller:v1.11.5`, { cpu: '500m', memory: '127Mi', port: 80, logs: 'nginx' })] },
];

const monitoring = [
  { kind: 'deployments', ns: 'monitoring', name: 'grafana', replicas: 1, podAge: '9d', containers: [box('grafana', 'docker.io/grafana/grafana:11.3.1', { cpu: '100m', memory: '128Mi', limit: '512Mi', port: 3000, logs: 'grafana' })] },
  { kind: 'statefulsets', ns: 'monitoring', name: 'prometheus', replicas: 1, podAge: '9d', load: 0.5, mem: 0.7, claim: ['storage', '50Gi', 'managed-csi-premium'], containers: [box('prometheus', 'quay.io/prometheus/prometheus:v2.55.1', { cpu: '500m', memory: '2Gi', limit: '4Gi', port: 9090, logs: 'prometheus' })] },
  { kind: 'daemonsets', ns: 'monitoring', name: 'node-exporter', containers: [box('node-exporter', 'quay.io/prometheus/node-exporter:v1.8.2', { cpu: '20m', memory: '32Mi', port: 9100 })] },
];

const fluxControllers = [['source-controller', 'v1.4.1'], ['kustomize-controller', 'v1.4.0'], ['helm-controller', 'v1.1.0'], ['notification-controller', 'v1.4.0']]
  .map(([name, tag]) => ({ kind: 'deployments', ns: 'flux-system', name, replicas: 1, podAge: '11d', containers: [box('manager', `ghcr.io/fluxcd/${name}:${tag}`, { cpu: '100m', memory: '64Mi', limit: '1Gi', logs: 'flux' })] }));

const argocd = [
  { kind: 'statefulsets', ns: 'argocd', name: 'argocd-application-controller', replicas: 1, podAge: '11d', containers: [box('application-controller', 'quay.io/argoproj/argocd:v3.1.5', { cpu: '250m', memory: '512Mi', logs: 'argocd' })] },
  ...['argocd-server', 'argocd-repo-server', 'argocd-applicationset-controller'].map((name) => ({ kind: 'deployments', ns: 'argocd', name, replicas: 1, podAge: '11d', containers: [box(name.replace('argocd-', ''), 'quay.io/argoproj/argocd:v3.1.5', { cpu: '100m', memory: '128Mi', logs: 'argocd' })] })),
  { kind: 'deployments', ns: 'argocd', name: 'argocd-redis', replicas: 1, podAge: '11d', containers: [box('redis', 'docker.io/library/redis:7.2.7-alpine', { cpu: '50m', memory: '64Mi' })] },
];

const commonServices = [
  ['default', 'kubernetes', 'ClusterIP', '10.0.0.1', ['443/TCP']],
  ['kube-system', 'kube-dns', 'ClusterIP', '10.0.0.10', ['53/UDP', '53/TCP']],
  ['kube-system', 'metrics-server', 'ClusterIP', '10.0.48.211', ['443/TCP']],
  ['app-routing-system', 'nginx', 'LoadBalancer', '10.0.201.15', ['80/TCP', '443/TCP'], '203.0.113.40'],
  ['payments', 'payments-api', 'ClusterIP', '10.0.31.40', ['8080/TCP']],
  ['payments', 'payments-db', 'ClusterIP', 'None', ['5432/TCP']],
  ['checkout', 'checkout-web', 'ClusterIP', '10.0.142.17', ['80/TCP']],
  ['checkout', 'checkout-api', 'ClusterIP', '10.0.88.203', ['8080/TCP']],
  ['catalog', 'catalog-api', 'ClusterIP', '10.0.17.92', ['8080/TCP']],
  ['catalog', 'catalog-search', 'ClusterIP', '10.0.17.140', ['9200/TCP']],
  ['monitoring', 'grafana', 'ClusterIP', '10.0.77.5', ['80/TCP']],
  ['monitoring', 'prometheus', 'ClusterIP', '10.0.77.31', ['9090/TCP']],
];

const commonConfigMaps = [
  ['kube-system', 'coredns-custom', {}],
  ['payments', 'payments-api-config', { LOG_LEVEL: 'info', DB_POOL_SIZE: '20', FEATURE_REFUNDS_V2: 'true', PARTNER_BASE_URL: 'https://partner.demo.example.com' }],
  ['checkout', 'checkout-web-config', { API_URL: 'http://checkout-api:8080', SSR_ENABLED: 'true', PAGE_CACHE_MAX_ENTRIES: '0' }],
  ['monitoring', 'prometheus-config', { 'prometheus.yml': 'global:\n  scrape_interval: 30s\nscrape_configs:\n  - job_name: kubernetes-pods\n    kubernetes_sd_configs:\n      - role: pod\n' }],
];

const commonSecrets = [
  ['payments', 'payments-db-credentials', 'Opaque', { username: 'payments', password: 'not-a-real-password' }],
  ['checkout', 'checkout-tls', 'kubernetes.io/tls', { 'tls.crt': '-----BEGIN CERTIFICATE-----\n(fictional)\n-----END CERTIFICATE-----\n', 'tls.key': '-----BEGIN PRIVATE KEY-----\n(fictional)\n-----END PRIVATE KEY-----\n' }],
  ['monitoring', 'grafana', 'Opaque', { 'admin-user': 'admin', 'admin-password': 'not-a-real-password' }],
  ['monitoring', 'sh.helm.release.v1.grafana.v3', 'helm.sh/release.v1', { release: 'H4sIAAAAAAAC/fictional-release-payload' }],
];

// ---- The clusters ---------------------------------------------------------------------------------

const clusters = [
  {
    name: 'aks-demo-dev', resourceGroup: 'rg-demo-dev', location: 'uksouth', version: '1.33.3', env: 'dev', age: '180d',
    nodeAge: '23d', osImage: 'Ubuntu 22.04.5 LTS', kernel: '5.15.0-1089-azure', gitops: 'flux',
    pools: [
      { name: 'system', id: '31415926', size: 'Standard_D4ds_v5', nodes: 2 },
      // vmss000002 stopped reporting: its pods are not ready and its DaemonSet pods cannot be replaced.
      { name: 'user', id: '27182818', size: 'Standard_D8ds_v5', nodes: 3, notReady: { index: 2, since: '47m' } },
    ],
    namespaces: ['default', 'kube-system', 'kube-public', 'kube-node-lease', 'app-routing-system', 'flux-system', 'monitoring', 'payments', 'checkout', 'catalog'],
    workloads: [
      ...aksSystem('1.33.3'),
      ...fluxControllers,
      ...monitoring,
      // Recreate strategy (it runs migrations on start), so no old pod is left serving.
      { kind: 'deployments', ns: 'payments', name: 'payments-api', replicas: 2, age: '64d', strategy: 'Recreate', next: 'crashloop',
        containers: [paymentsApi('2.14.0')], pods: [{ scenario: 'crashloop', age: '2h4m' }, { scenario: 'crashloop', age: '2h4m' }] },
      // Older pods: their open connections survived the rotation.
      { kind: 'deployments', ns: 'payments', name: 'payments-worker', replicas: 2, age: '64d', podAge: '3d7h', load: 0.6,
        containers: [box('worker', `${ACR}/payments/payments-worker:2.14.0`, { cpu: '200m', memory: '384Mi', limit: '768Mi', logs: 'payments-worker' })] },
      { kind: 'statefulsets', ns: 'payments', name: 'payments-db', replicas: 1, age: '64d', podAge: '19d', mem: 0.7, claim: ['data', '32Gi', 'managed-csi-premium'],
        containers: [box('postgres', 'postgres:16.4', { cpu: '500m', memory: '1Gi', limit: '2Gi', port: 5432, logs: 'postgres-authfail' })] },
      { kind: 'cronjobs', ns: 'payments', name: 'payments-reconcile', schedule: '*/30 * * * *', every: '30m', age: '64d',
        containers: [box('reconcile', `${ACR}/payments/payments-worker:2.14.0`, { cpu: '100m', memory: '256Mi', logs: 'payments-reconcile' })],
        jobs: [{ runsAgo: 5, result: 'completed' }, { runsAgo: 0, result: 'failed' }] },
      // The page cache has no size limit (PAGE_CACHE_MAX_ENTRIES=0), so the busiest pod grows until the kernel kills it.
      { kind: 'deployments', ns: 'checkout', name: 'checkout-web', replicas: 3, age: '41d', podAge: '2d5h', load: 0.5,
        containers: [box('web', `${ACR}/checkout/checkout-web:4.2.0`, { cpu: '200m', memory: '384Mi', limit: '512Mi', port: 3000, readiness: '/ready', envFrom: 'checkout-web-config', logs: 'checkout-web' })],
        pods: [{}, { restarts: 7, oom: '12m' }, {}] },
      { kind: 'deployments', ns: 'checkout', name: 'checkout-api', replicas: 2, age: '41d', podAge: '6d',
        containers: [box('api', `${ACR}/checkout/checkout-api:1.9.3`, { cpu: '250m', memory: '256Mi', limit: '512Mi', port: 8080, logs: 'checkout-api' })] },
      // A rollout stuck on a tag that was never pushed. The two old pods keep serving.
      { kind: 'deployments', ns: 'catalog', name: 'catalog-api', replicas: 2, age: '33d', next: 'imagepull',
        containers: [box('api', `${ACR}/catalog/catalog-api:3.2.0-rc1`, { cpu: '200m', memory: '256Mi', port: 8080, logs: 'catalog-api' })],
        pods: [{ old: '3.1.7', age: '9d' }, { old: '3.1.7', age: '9d' }, { scenario: 'imagepull', age: '26m' }] },
      // Requests more memory than any schedulable node has free.
      { kind: 'deployments', ns: 'catalog', name: 'catalog-search', replicas: 1, age: '26m', next: 'pending',
        unschedulable: '0/5 nodes are available: 1 node(s) had untolerated taint {node.kubernetes.io/unreachable: }, 2 Insufficient memory, 2 node(s) had untolerated taint {CriticalAddonsOnly: true}. preemption: 0/5 nodes are available: 2 No preemption victims found for incoming pod, 3 Preemption is not helpful for scheduling.',
        containers: [box('search', `${ACR}/catalog/catalog-search:1.4.0`, { cpu: '2', memory: '24Gi', port: 9200, logs: 'catalog-search' })],
        pods: [{ scenario: 'pending' }] },
      { kind: 'cronjobs', ns: 'catalog', name: 'catalog-reindex', schedule: '0 2 * * *', every: '24h', age: '33d', suspend: true, lastRun: '6d3h',
        containers: [box('reindex', `${ACR}/catalog/catalog-api:3.1.7`, { cpu: '500m', memory: '1Gi' })], jobs: [] },
      // Someone's debugging pod. It has no controller, so deleting it is for good.
      { kind: 'pods', ns: 'default', name: 'debug-shell', age: '3h12m',
        containers: [box('shell', 'mcr.microsoft.com/azurelinux/base/core:3.0', { logs: 'shell' })] },
    ],
    services: [...commonServices, ['flux-system', 'notification-controller', 'ClusterIP', '10.0.120.4', ['80/TCP']], ['flux-system', 'source-controller', 'ClusterIP', '10.0.120.9', ['80/TCP']]],
    ingresses: [
      ['checkout', 'checkout', 'checkout-web', ['checkout.dev.demo.example.com'], '203.0.113.40'],
      ['catalog', 'catalog-api', 'catalog-api', ['catalog.dev.demo.example.com'], '203.0.113.40'],
      ['monitoring', 'grafana', 'grafana', ['grafana.dev.demo.example.com'], '203.0.113.40'],
    ],
    configmaps: commonConfigMaps,
    secrets: [...commonSecrets, ['flux-system', 'flux-system', 'Opaque', { identity: '(fictional ssh key)', 'identity.pub': 'ssh-ed25519 AAAAC3fictional flux', known_hosts: 'git.example.com ssh-ed25519 AAAAC3fictional' }]],
    flux: {
      gitrepositories: [
        { name: 'flux-system', url: 'ssh://git@git.example.com/platform/gitops.git', branch: 'main', age: '180d' },
        { name: 'payments-config', url: 'https://git.example.com/payments/payments-config.git', branch: 'main', age: '64d',
          fail: { reason: 'GitOperationFailed', message: "failed to checkout and determine revision: unable to clone 'https://git.example.com/payments/payments-config.git': authentication required", since: '5h', every: '1m' } },
      ],
      helmrepositories: [
        { name: 'prometheus-community', url: 'https://prometheus-community.github.io/helm-charts', age: '90d' },
        { name: 'grafana', url: 'https://grafana.github.io/helm-charts', age: '90d' },
        { name: 'podinfo', url: 'oci://ghcr.io/stefanprodan/charts', type: 'oci', age: '12d' },
      ],
      kustomizations: [
        { name: 'flux-system', path: './clusters/dev', age: '180d' },
        { name: 'infrastructure', path: './infrastructure/dev', age: '180d' },
        { name: 'apps-payments', path: './apps/payments/dev', age: '64d' },
        { name: 'apps-checkout', path: './apps/checkout/dev', age: '41d' },
        { name: 'apps-catalog', path: './apps/catalog/dev', age: '33d',
          fail: { reason: 'HealthCheckFailed', message: "health check failed after 5m0.031s: timeout waiting for: [Deployment/catalog/catalog-search status: 'InProgress']", since: '21m', every: '10m' } },
      ],
      helmreleases: [
        { ns: 'monitoring', name: 'prometheus', chart: 'prometheus', version: '25.27.0', repo: 'prometheus-community', revision: 6, age: '90d' },
        { ns: 'monitoring', name: 'grafana', chart: 'grafana', version: '8.6.4', repo: 'grafana', revision: 3, age: '90d' },
        { ns: 'monitoring', name: 'loki', chart: 'loki', version: '6.24.0', repo: 'grafana', revision: 2, age: '19d', suspend: true },
      ],
    },
  },

  {
    name: 'aks-demo-stg', resourceGroup: 'rg-demo-stg', location: 'eastus', version: '1.32.6', env: 'staging', age: '240d',
    nodeAge: '37d', osImage: 'Ubuntu 22.04.5 LTS', kernel: '5.15.0-1084-azure', gitops: 'argo', privateCluster: true,
    // Bound to infra/k8s-rbac-read.yaml, which leaves out Secrets, and not allowed to delete pods, so
    // you can see how the console reports what the cluster refuses.
    forbid: ['list secrets', 'get secrets', 'delete pods'],
    pools: [
      { name: 'system', id: '16180339', size: 'Standard_D4ds_v5', nodes: 2 },
      { name: 'user', id: '14142135', size: 'Standard_D8ds_v5', nodes: 3 },
    ],
    namespaces: ['default', 'kube-system', 'kube-public', 'kube-node-lease', 'app-routing-system', 'argocd', 'monitoring', 'payments', 'checkout', 'catalog'],
    workloads: [
      ...aksSystem('1.32.6'),
      ...argocd,
      ...monitoring,
      { kind: 'deployments', ns: 'payments', name: 'payments-api', replicas: 3, age: '58d', podAge: '4d2h', strategy: 'Recreate', containers: [paymentsApi('2.13.4')] },
      { kind: 'deployments', ns: 'payments', name: 'payments-worker', replicas: 2, age: '58d', podAge: '4d2h', load: 0.4,
        containers: [box('worker', `${ACR}/payments/payments-worker:2.13.4`, { cpu: '200m', memory: '384Mi', limit: '768Mi', logs: 'payments-worker' })] },
      { kind: 'statefulsets', ns: 'payments', name: 'payments-db', replicas: 1, age: '58d', podAge: '30d', mem: 0.7, claim: ['data', '32Gi', 'managed-csi-premium'],
        containers: [box('postgres', 'postgres:16.4', { cpu: '500m', memory: '1Gi', limit: '2Gi', port: 5432, logs: 'postgres' })] },
      { kind: 'deployments', ns: 'checkout', name: 'checkout-web', replicas: 3, age: '41d', podAge: '8d',
        containers: [box('web', `${ACR}/checkout/checkout-web:4.1.2`, { cpu: '200m', memory: '384Mi', limit: '512Mi', port: 3000, readiness: '/ready', envFrom: 'checkout-web-config', logs: 'checkout-web' })] },
      { kind: 'deployments', ns: 'checkout', name: 'checkout-api', replicas: 2, age: '41d', podAge: '8d',
        containers: [box('api', `${ACR}/checkout/checkout-api:1.9.3`, { cpu: '250m', memory: '256Mi', limit: '512Mi', port: 8080, logs: 'checkout-api' })] },
      { kind: 'deployments', ns: 'catalog', name: 'catalog-api', replicas: 2, age: '33d', podAge: '9d',
        containers: [box('api', `${ACR}/catalog/catalog-api:3.1.7`, { cpu: '200m', memory: '256Mi', port: 8080, logs: 'catalog-api' })] },
      // One replica's shard never recovered, so its readiness probe keeps failing.
      { kind: 'deployments', ns: 'catalog', name: 'catalog-search', replicas: 2, age: '20d', podAge: '2d',
        containers: [box('search', `${ACR}/catalog/catalog-search:1.3.2`, { cpu: '1', memory: '4Gi', port: 9200, readiness: '/_ready', logs: 'catalog-search' })],
        pods: [{}, { scenario: 'unready', age: '38m' }] },
    ],
    services: [...commonServices, ['argocd', 'argocd-server', 'ClusterIP', '10.0.66.12', ['80/TCP', '443/TCP']], ['argocd', 'argocd-repo-server', 'ClusterIP', '10.0.66.40', ['8081/TCP']]],
    ingresses: [
      ['checkout', 'checkout', 'checkout-web', ['checkout.stg.demo.example.com'], '10.240.0.200'],
      ['argocd', 'argocd-server', 'argocd-server', ['argocd.stg.demo.example.com'], '10.240.0.200'],
    ],
    configmaps: [...commonConfigMaps, ['argocd', 'argocd-cm', { 'admin.enabled': 'false', url: 'https://argocd.stg.demo.example.com' }]],
    secrets: commonSecrets,
    argo: [
      { name: 'payments', path: 'apps/payments/overlays/staging', age: '58d' },
      // Manual sync policy, so a new commit waits for someone to press Sync. Syncing rolls checkout-web.
      { name: 'checkout', path: 'apps/checkout/overlays/staging', age: '41d', sync: 'OutOfSync',
        rollout: { deployment: 'checkout-web', image: `${ACR}/checkout/checkout-web:4.2.0` } },
      { name: 'catalog', path: 'apps/catalog/overlays/staging', age: '33d', health: 'Degraded',
        degraded: { kind: 'Deployment', name: 'catalog-search', message: 'Deployment "catalog-search" has 1 unavailable replica' } },
      { name: 'monitoring', path: 'platform/monitoring', dest: 'monitoring', age: '90d' },
      { name: 'ingress', path: 'platform/app-routing', dest: 'app-routing-system', age: '90d' },
    ],
  },

  // Stopped to save money. Its API server does not answer, which is what the console shows.
  {
    name: 'aks-demo-sandbox', resourceGroup: 'rg-demo-sandbox', location: 'westeurope', version: '1.33.3', powerState: 'Stopped', unreachable: true,
    pools: [{ name: 'system', id: '17320508', size: 'Standard_D4ds_v5', nodes: 1 }],
  },
];

// ---- Defender for Containers findings, by image ---------------------------------------------------
// [cve, severity, cvss, package, installed, fixed in ('' = no fix yet), title]

const F = {
  ossl: ['CVE-DEMO-1001', 'Critical', 9.8, 'openssl', '1.1.1n-0+deb11u5', '1.1.1w-0+deb11u2', 'Buffer overflow in certificate name constraint checking'],
  zlib: ['CVE-DEMO-1002', 'Critical', 9.1, 'zlib1g', '1:1.2.11.dfsg-2+deb11u2', '1:1.2.11.dfsg-2+deb11u3', 'Heap overflow when inflating a crafted stream'],
  curl: ['CVE-DEMO-1003', 'High', 8.8, 'libcurl4', '7.74.0-1.3+deb11u7', '7.74.0-1.3+deb11u14', 'Heap overflow in proxy hostname handling'],
  glibc: ['CVE-DEMO-1004', 'High', 7.8, 'libc6', '2.31-13+deb11u5', '2.31-13+deb11u11', 'Privilege escalation through a crafted environment variable'],
  node18: ['CVE-DEMO-1005', 'High', 7.5, 'node', '18.17.1', '18.20.4', 'Request smuggling through malformed chunked encoding'],
  expat: ['CVE-DEMO-1006', 'High', 7.5, 'libexpat1', '2.2.10-2+deb11u5', '', 'Excessive memory use on deeply nested XML'],
  semver: ['CVE-DEMO-1007', 'Medium', 5.3, 'semver', '7.5.1', '7.5.2', 'Regular expression denial of service'],
  tar: ['CVE-DEMO-1008', 'Medium', 6.5, 'tar', '6.1.15', '6.2.1', 'Unbounded memory use when extracting crafted archives'],
  krb5: ['CVE-DEMO-1009', 'Medium', 5.9, 'libkrb5-3', '1.18.3-6+deb11u3', '1.18.3-6+deb11u5', 'Double free in an error path'],
  sqlite: ['CVE-DEMO-1010', 'Medium', 5.5, 'libsqlite3-0', '3.34.1-3', '', 'Out-of-bounds read in the query planner'],
  perl: ['CVE-DEMO-1011', 'Low', 3.3, 'perl-base', '5.32.1-4+deb11u2', '', 'Insecure temporary file in a helper module'],
  shadow: ['CVE-DEMO-1012', 'Low', 3.3, 'login', '1:4.8.1-1', '', 'Password prompt leaks to the terminal on some error paths'],
  xnet: ['CVE-DEMO-2001', 'High', 7.5, 'golang.org/x/net', 'v0.21.0', 'v0.33.0', 'Unbounded memory use in the HTTP/2 server'],
  stdlib: ['CVE-DEMO-2002', 'Medium', 5.9, 'stdlib', 'go1.22.1', 'go1.22.7', 'Unchecked header size in net/http'],
  jwt: ['CVE-DEMO-2003', 'Medium', 4.3, 'github.com/golang-jwt/jwt/v5', 'v5.2.0', 'v5.2.2', 'Excessive allocation parsing crafted tokens'],
  busybox: ['CVE-DEMO-2004', 'Low', 2.5, 'busybox', '1.36.1-r15', '', 'Out-of-bounds read in awk'],
  ssl3: ['CVE-DEMO-2005', 'Low', 3.7, 'libssl3', '3.0.15-1~deb12u1', '3.0.16-1~deb12u1', 'Timing side channel in RSA decryption'],
  nextjs: ['CVE-DEMO-3001', 'Medium', 5.3, 'next', '14.2.3', '14.2.15', 'Cache poisoning through a crafted request header'],
  cookie: ['CVE-DEMO-3002', 'Low', 3.1, 'cookie', '0.5.0', '0.7.0', 'Cookie name accepts out-of-range characters'],
  jackson: ['CVE-DEMO-4001', 'High', 7.5, 'com.fasterxml.jackson.core:jackson-databind', '2.15.2', '2.15.4', 'Resource exhaustion on deeply nested JSON'],
  netty: ['CVE-DEMO-4002', 'High', 7.5, 'io.netty:netty-codec-http2', '4.1.97.Final', '4.1.100.Final', 'Unbounded memory use in HTTP/2 stream handling'],
  guava: ['CVE-DEMO-4003', 'Medium', 5.5, 'com.google.guava:guava', '32.0.1-jre', '', 'Temporary directory created with insecure permissions'],
};

const CVES = {
  [`${ACR}/checkout/checkout-api:1.9.3`]: [F.ossl, F.zlib, F.curl, F.glibc, F.node18, F.expat, F.semver, F.tar, F.krb5, F.sqlite, F.perl, F.shadow],
  [`${ACR}/payments/payments-api:2.14.0`]: [F.xnet, F.stdlib, F.jwt, F.busybox],
  [`${ACR}/payments/payments-api:2.13.4`]: [F.xnet, F.stdlib, F.jwt, F.busybox],
  [`${ACR}/payments/payments-worker:2.14.0`]: [F.stdlib, F.busybox],
  [`${ACR}/payments/payments-worker:2.13.4`]: [F.stdlib, F.jwt, F.busybox],
  [`${ACR}/checkout/checkout-web:4.2.0`]: [F.nextjs, F.cookie, F.ssl3],
  [`${ACR}/checkout/checkout-web:4.1.2`]: [F.nextjs, F.cookie, F.ssl3],
  [`${ACR}/catalog/catalog-search:1.3.2`]: [F.jackson, F.netty, F.guava],
  [`${ACR}/catalog/catalog-search:1.4.0`]: [F.netty, F.guava],
  // catalog-api:3.1.7 was rebuilt on a fresh base image: scanned, nothing found.
};

// ---- Log profiles ----------------------------------------------------------------------------------
// start(x): lines when the container starts. ready(x): extra lines once it is up (not on a crash).
// steady(r, k, x, t): line k of the running output, every `every` seconds; r is a seeded random
// source so the same line reads the same each time; null writes nothing. crash(x) / done(x): last
// lines of a run that failed or finished. x describes the pod, node and cluster.

const pick = (r, list) => list[Math.floor(r() * list.length)];
const num = (r, lo, hi) => Math.round(lo + r() * (hi - lo));
const json = (o) => JSON.stringify(o);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const clf = (t) => { const d = new Date(t); return `${String(d.getUTCDate()).padStart(2, '0')}/${MONTHS[d.getUTCMonth()]}/${d.getUTCFullYear()}:${d.toISOString().slice(11, 19)} +0000`; };
const klog = (t, level, where, msg) => { const d = new Date(t); return `${level}${d.toISOString().slice(5, 10).replace('-', '')} ${d.toISOString().slice(11, 23)}000       1 ${where}] ${msg}`; };
const pg = (t) => `${new Date(t).toISOString().replace('T', ' ').slice(0, 23)} UTC`;
const visitor = (r) => `${pick(r, ['203.0.113', '198.51.100'])}.${num(r, 2, 250)}`;
const dsn = 'host=payments-db.payments.svc.cluster.local port=5432 user=payments password=not-a-real-password dbname=payments sslmode=require';
const authFailed = 'FATAL: password authentication failed for user "payments" (SQLSTATE 28P01)';

const LOGS = {
  generic: { start: (x) => [klog(x.from, 'I', 'main.go:58', `"Starting ${x.container}" version="${x.tag}"`), klog(x.from + 200, 'I', 'main.go:91', '"Serving healthz" address=":8080"')] },
  shell: { start: () => [] },

  'payments-api': {
    every: 4,
    // The app logs its full connection string, password included: the kind of leak the console
    // scrubs before a snapshot is sent to the AI model.
    start: (x) => [json({ level: 'info', msg: `payments-api ${x.tag} starting`, pid: 1 }), json({ level: 'info', msg: 'configuration loaded', env: x.env, dbPool: 20 }), json({ level: 'info', msg: 'connecting to database', dsn })],
    ready: () => [json({ level: 'info', msg: 'database connected', latencyMs: 4 }), json({ level: 'info', msg: 'listening', addr: ':8080' })],
    steady: (r) => json({ level: 'info', msg: 'request', method: pick(r, ['GET', 'GET', 'POST']), path: pick(r, ['/v1/payments', '/v1/payments/{id}', '/v1/refunds', '/healthz/ready']), status: pick(r, [200, 200, 200, 201, 404]), ms: num(r, 3, 140) }),
    crash: () => [1, 2, 3].map((attempt) => json({ level: 'error', msg: 'database connection failed', attempt, error: authFailed })).concat(json({ level: 'fatal', msg: 'startup aborted: database unavailable after 3 attempts' })),
  },
  'payments-worker': {
    every: 20,
    start: (x) => [json({ level: 'info', msg: `payments-worker ${x.tag} starting` }), json({ level: 'info', msg: 'database connected', pool: 8 })],
    steady: (r, k) => json({ level: 'info', msg: 'settled batch', batch: 48200 + k, orders: num(r, 20, 400), ms: num(r, 80, 900) }),
  },
  'payments-reconcile': {
    every: 5,
    start: () => [json({ level: 'info', msg: 'reconcile run starting', window: '30m' }), json({ level: 'info', msg: 'connecting to database', dsn })],
    steady: (r, k) => json({ level: 'info', msg: 'reconciled page', page: k + 1, settlements: 250, mismatches: 0 }),
    done: () => [json({ level: 'info', msg: 'reconciliation finished', settlements: 1284, mismatches: 0 })],
    crash: () => [json({ level: 'error', msg: 'database connection failed', error: authFailed }), json({ level: 'fatal', msg: 'cannot reconcile without a database connection' })],
  },
  'checkout-web': {
    every: 3,
    start: (x) => [`> checkout-web@${x.tag} start`, '> node server.js', '[web] SSR enabled, page cache max entries: unlimited', '[web] listening on http://0.0.0.0:3000'],
    // On the pod that leaks, the cache and heap grow line by line until the container is killed at 512Mi.
    steady: (r, k, x) => (k % 40 === 39
      ? `[cache] entries=${x.leaky ? 900 + k * 11 : num(r, 900, 4900)} heap_used=${x.leaky ? Math.min(498, 150 + Math.round(k * 0.35)) : num(r, 160, 240)}Mi`
      : `[web] ${pick(r, ['GET', 'GET', 'GET', 'POST'])} ${pick(r, ['/', '/cart', '/checkout', '/checkout/shipping', '/checkout/payment', '/api/session'])} ${pick(r, [200, 200, 200, 200, 302, 304])} ${num(r, 12, 240)}ms`),
  },
  'checkout-api': {
    every: 5,
    start: (x) => [`checkout-api ${x.tag} listening on :8080`],
    steady: (r, k, x, t) => `10.244.${num(r, 0, 4)}.${num(r, 2, 250)} - - [${clf(t)}] "${pick(r, ['GET', 'GET', 'POST'])} /api/orders/${num(r, 100000, 999999)} HTTP/1.1" ${pick(r, [200, 200, 200, 201, 404])} ${num(r, 120, 4800)} "-" "checkout-web"`,
  },
  'catalog-api': {
    every: 6,
    start: (x) => [`time=${new Date(x.from).toISOString()} level=INFO msg="catalog-api starting" version=${x.tag}`],
    steady: (r, k, x, t) => `time=${new Date(t).toISOString()} level=INFO msg=request method=GET path=/v1/products/${num(r, 1000, 9999)} status=${pick(r, [200, 200, 200, 304, 404])} duration=${num(r, 2, 60)}ms`,
  },
  'catalog-search': {
    every: 10,
    start: (x) => [`[INFO ][o.c.s.Node] catalog-search ${x.tag} starting, heap 3g`, '[INFO ][o.c.s.Cluster] joined cluster catalog-search (2 nodes)'],
    steady: (r, k, x) => (x.unready
      ? pick(r, ['[WARN ][o.c.s.Shards] shard [products][3] has no active copy, search results would be partial', '[INFO ][o.c.s.Http] GET /_ready 503 (shards: 4/5 active)'])
      : `[INFO ][o.c.s.Search] query products took ${num(r, 4, 60)}ms, ${num(r, 0, 120)} hits`),
  },
  postgres: {
    every: 300,
    start: (x) => ['PostgreSQL Database directory appears to contain a database; Skipping initialization', '', `${pg(x.from)} [1] LOG:  starting PostgreSQL 16.4 (Debian 16.4-1.pgdg120+2) on x86_64-pc-linux-gnu, compiled by gcc (Debian 12.2.0-14) 12.2.0, 64-bit`, `${pg(x.from)} [1] LOG:  listening on IPv4 address "0.0.0.0", port 5432`, `${pg(x.from + 300)} [1] LOG:  database system is ready to accept connections`],
    steady: (r, k, x, t) => `${pg(t)} [27] LOG:  checkpoint complete: wrote ${num(r, 40, 900)} buffers (${(r() * 5).toFixed(1)}%); write=${(r() * 30).toFixed(3)} s, sync=0.004 s, total=${(r() * 30 + 0.01).toFixed(3)} s`,
  },
  'postgres-authfail': {
    every: 60,
    start: (x) => LOGS.postgres.start(x),
    steady: (r, k, x, t) => (t > x.ago(ROTATED) && r() < 0.8
      ? `${pg(t)} [${num(r, 3000, 9000)}] FATAL:  password authentication failed for user "payments"`
      : k % 5 === 0 ? LOGS.postgres.steady(r, k, x, t) : null),
  },
  coredns: { start: () => ['.:53', '[INFO] plugin/reload: Running configuration SHA512 = 3fe1e4f5e3b0c0a4d58a1d2f9a1b8e7c', 'CoreDNS-1.11.3', 'linux/amd64, go1.22.7, a6338e9'] },
  nginx: {
    every: 2,
    start: (x) => ['-------------------------------------------------------------------------------', 'NGINX Ingress controller', `  Release:       ${x.tag}`, '  nginx version: nginx/1.25.5', '-------------------------------------------------------------------------------'],
    steady: (r, k, x, t) => `${visitor(r)} - - [${clf(t)}] "GET ${pick(r, ['/', '/cart', '/checkout', '/v1/products/4411', '/api/dashboards/home'])} HTTP/2.0" ${pick(r, [200, 200, 200, 304, 404])} ${num(r, 300, 9000)} "-" "Mozilla/5.0" ${num(r, 30, 600)} 0.0${num(r, 10, 99)} [${pick(r, ['checkout-checkout-web-80', 'catalog-catalog-api-8080', 'monitoring-grafana-80'])}] [] 10.244.${num(r, 0, 4)}.${num(r, 2, 250)}:3000 ${num(r, 300, 9000)} 0.0${num(r, 10, 99)} 200 ${r().toString(16).slice(2, 18)}`,
  },
  'metrics-server': {
    every: 60,
    start: (x) => [klog(x.from, 'I', 'serving.go:374', '"Generated self-signed cert" certFile="/tmp/apiserver.crt"'), klog(x.from + 400, 'I', 'secure_serving.go:213', '"Serving securely on [::]:10250"')],
    steady: (r, k, x, t) => (x.badNode && t > x.badSince
      ? klog(t, 'E', 'scraper.go:149', `"Failed to scrape node" err="Get \\"https://${x.badIp}:10250/metrics/resource\\": dial tcp ${x.badIp}:10250: connect: no route to host" node="${x.badNode}"`)
      : null),
  },
  flux: {
    every: 600,
    start: (x) => [json({ level: 'info', ts: new Date(x.from).toISOString(), msg: 'starting manager', controller: x.workload })],
    steady: (r, k, x, t) => json({ level: 'info', ts: new Date(t).toISOString(), msg: `Reconciliation finished in ${num(r, 300, 4000)}ms, next run in 10m0s`, controller: x.workload.replace('-controller', '') }),
  },
  grafana: {
    every: 30,
    start: (x) => [`logger=settings t=${new Date(x.from).toISOString()} level=info msg="Starting Grafana" version=${x.tag}`],
    steady: (r, k, x, t) => `logger=context userId=0 orgId=1 uname= t=${new Date(t).toISOString()} level=info msg="Request Completed" method=GET path=/api/health status=200 remote_addr=10.244.0.1 time_ms=${num(r, 0, 3)} duration=${(r() * 3).toFixed(3)}ms size=72`,
  },
  prometheus: {
    every: 1800,
    start: (x) => [`ts=${new Date(x.from).toISOString()} caller=main.go:601 level=info msg="Starting Prometheus Server" mode=server version="(version=${x.tag.slice(1)})"`, `ts=${new Date(x.from + 900).toISOString()} caller=main.go:1149 level=info msg="Server is ready to receive web requests."`],
    steady: (r, k, x, t) => `ts=${new Date(t).toISOString()} caller=head.go:1357 level=info component=tsdb msg="Head GC completed" caller=truncateMemory duration=${(r() * 40).toFixed(2)}ms`,
  },
  argocd: {
    every: 180,
    start: (x) => [`time="${new Date(x.from).toISOString()}" level=info msg="ArgoCD ${x.workload.replace('argocd-', '')} is starting" built="2025-09-30T14:00:00Z" version=${x.tag}`],
    steady: (r, k, x, t) => `time="${new Date(t).toISOString()}" level=info msg="Reconciliation completed" application=argocd/${pick(r, ['payments', 'checkout', 'catalog', 'monitoring', 'ingress'])} time_ms=${num(r, 40, 900)}`,
  },
};

module.exports = { SUBSCRIPTION, GITOPS_REPO, SIZES, clusters, CVES, LOGS };
