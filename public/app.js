'use strict';

// ---- helpers ---------------------------------------------------------------------------------------
const $ = (s, el = document) => el.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function ago(ts) {
  if (!ts) return '';
  const s = Math.max(0, (Date.now() - new Date(ts).getTime()) / 1000);
  if (s < 60) return `${Math.floor(s)}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 172800) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

const GOOD = /^(running|ready|available|completed|succeeded|active|bound|normal|success|ok|complete|synced|healthy|no findings)$/i;
const BAD = /(crash|error|fail|oom|backoff|notready|evict|unknown|degraded|imagepull|forbidden|lost|denied|missing|critical|high risk)/i;

// Per-browser conveniences (pins, last cluster). Storage can be blocked, so never let it throw.
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* private mode */ } },
};
const tone = (s) => (GOOD.test(String(s)) ? 'ok' : BAD.test(String(s)) ? 'bad' : 'warn');

let reloadedAt = 0;
let refreshedAt = 0;
async function api(path, opts = {}) {
  let res;
  try {
    res = await fetch(`/api${path}`, { headers: { 'content-type': 'application/json' }, ...opts });
    // The cluster calls use your Easy Auth access token, which expires before the session cookie.
    // Refresh it once and retry before falling back to a full sign-in.
    if (res.status === 401 && Date.now() - refreshedAt > 30000) {
      refreshedAt = Date.now();
      if ((await fetch('/.auth/refresh')).ok) res = await fetch(`/api${path}`, { headers: { 'content-type': 'application/json' }, ...opts });
    }
  } catch (e) {
    // An expired Easy Auth session redirects fetches to the login page, which surfaces as a network error.
    if (Date.now() - reloadedAt > 30000) { reloadedAt = Date.now(); location.reload(); }
    throw new Error('Network error. If your session expired the page will reload to sign you in again.');
  }
  if (!res.ok) {
    if (res.status === 401 && Date.now() - reloadedAt > 30000) { reloadedAt = Date.now(); location.reload(); }
    let msg = res.statusText;
    try { msg = (await res.json()).error || msg; } catch { /* not json */ }
    throw new Error(msg);
  }
  return res.json();
}

const NAV = [
  { items: [['overview', 'Overview'], ['nodes', 'Nodes']] },
  { group: 'Workloads', items: [['pods', 'Pods'], ['deployments', 'Deployments'], ['statefulsets', 'StatefulSets'], ['daemonsets', 'DaemonSets'], ['jobs', 'Jobs'], ['cronjobs', 'CronJobs']] },
  { group: 'Network', items: [['services', 'Services'], ['ingresses', 'Ingresses']] },
  { group: 'Config and storage', items: [['configmaps', 'ConfigMaps'], ['secrets', 'Secrets'], ['persistentvolumeclaims', 'Volume claims'], ['persistentvolumes', 'Volumes']] },
  { group: 'Cluster', items: [['namespaces', 'Namespaces'], ['events', 'Events']] },
  { group: 'GitOps', items: [['kustomizations', 'Kustomizations'], ['helmreleases', 'Helm releases'], ['gitrepositories', 'Git repositories'], ['helmrepositories', 'Helm repositories'], ['applications', 'Argo CD apps']] },
  { group: 'Security', items: [['security', 'Vulnerabilities']] },
  { group: 'Governance', items: [['audit', 'Audit log']] },
];
const TITLES = Object.fromEntries(NAV.flatMap((g) => g.items));
const CLUSTER_SCOPED = new Set(['nodes', 'namespaces', 'persistentvolumes', 'audit']);
const RESTARTABLE = ['deployments', 'statefulsets', 'daemonsets'];
const SCALABLE = ['deployments', 'statefulsets'];
const DIAGNOSABLE = ['pods', 'deployments', 'statefulsets', 'daemonsets', 'jobs', 'nodes'];
const FLUX = ['kustomizations', 'helmreleases', 'gitrepositories', 'helmrepositories'];
const GITOPS = [...FLUX, 'applications'];

const state = {
  me: null, clusters: [], cluster: store.get('cluster', ''), view: 'overview',
  ns: store.get('ns', ''), filter: '', sort: null, table: null, shown: [], seq: 0, timer: null,
  drawer: null, logAbort: null, pins: store.get('pins', []),
};

// ---- navigation ------------------------------------------------------------------------------------------
function renderNav() {
  $('#nav').innerHTML = NAV.map((g) => `${g.group ? `<div class="group">${esc(g.group)}</div>` : ''}${g.items
    .filter(([id]) => id !== 'audit' || state.me.canSeeAudit)
    .map(([id, label]) => `<a href="#/${id}" ${state.view === id ? 'aria-current="page"' : ''}>${esc(label)}</a>`).join('')}`).join('');
}

function currentCluster() { return state.clusters.find((c) => c.id === state.cluster); }

function renderClusterMeta() {
  const c = currentCluster();
  $('#clusterMeta').textContent = c ? [c.kubernetesVersion && `v${c.kubernetesVersion}`, c.location, c.privateCluster && 'private'].filter(Boolean).join(' · ') : '';
  const warn = [];
  if (c && c.source === 'arm' && !c.aadEnabled) warn.push('This cluster is not Microsoft Entra ID integrated. The console signs in to clusters with an Entra token, so requests will be rejected until AAD integration is enabled.');
  if (c && c.powerState && c.powerState !== 'Running') warn.push(`The cluster is ${c.powerState}. Start it to see resources.`);
  const mock = state.me.mock ? '<div class="notice"><b>Mock data</b> · Every cluster, workload, log line and vulnerability here is fictional. Nothing connects to Azure, a cluster or an AI provider. Actions change an in-memory copy that resets when you stop the mock server.</div>' : '';
  $('#banner').innerHTML = mock + warn.map((w) => `<div class="notice warn">${esc(w)}</div>`).join('');
}

async function loadNamespaces() {
  const sel = $('#ns');
  sel.innerHTML = '<option value="">All namespaces</option>';
  try {
    const data = await api(`/clusters/${state.cluster}/resources/namespaces`);
    sel.innerHTML += data.rows.map((r) => `<option value="${esc(r.name)}">${esc(r.name)}</option>`).join('');
    if (![...sel.options].some((o) => o.value === state.ns)) state.ns = '';
    sel.value = state.ns;
  } catch { state.ns = ''; }
}

function route() {
  const id = location.hash.replace(/^#\//, '') || 'overview';
  state.view = TITLES[id] ? id : 'overview';
  state.sort = null;
  renderNav();
  $('#title').textContent = TITLES[state.view];
  $('#ns').hidden = CLUSTER_SCOPED.has(state.view);
  $('#filter').hidden = state.view === 'overview';
  load(true);
}

// ---- views ---------------------------------------------------------------------------------------------------------
async function load(showSpinner) {
  if (!state.cluster) return;
  const seq = ++state.seq;
  const view = $('#view');
  if (showSpinner) view.innerHTML = '<p class="dim">Loading…</p>';
  const nsQ = state.ns && !CLUSTER_SCOPED.has(state.view) ? `?namespace=${encodeURIComponent(state.ns)}` : '';
  try {
    if (state.view === 'overview') {
      const data = await api(`/clusters/${state.cluster}/overview${nsQ}`);
      if (seq === state.seq) renderOverview(data);
    } else if (state.view === 'audit') {
      const data = await api('/audit');
      if (seq === state.seq) setTable(data);
    } else if (state.view === 'security') {
      const force = showSpinner === 'force' ? `${nsQ ? '&' : '?'}refresh=1` : '';
      const data = await api(`/clusters/${state.cluster}/security${nsQ}${force}`);
      if (seq === state.seq) setTable({ ...data, header: securityHeader(data) });
    } else {
      const data = await api(`/clusters/${state.cluster}/resources/${state.view}${nsQ}`);
      if (seq === state.seq) setTable(data);
    }
  } catch (e) {
    // A missing CRD (Flux or Argo CD not installed) is information, not a failure.
    if (seq === state.seq) view.innerHTML = `<div class="notice ${/is not installed/.test(e.message) ? '' : 'bad'}">${esc(e.message)}</div>`;
  }
}

function setTable(data) { state.table = data; drawTable(); }

function drawTable() {
  const t = state.table;
  if (!t) return;
  const f = state.filter.trim().toLowerCase();
  let rows = t.rows.filter((r) => !f || t.columns.some((c) => String(r[c.key] ?? '').toLowerCase().includes(f)));
  if (state.sort) {
    const { key, dir } = state.sort;
    rows = [...rows].sort((a, b) => String(a[key] ?? '').localeCompare(String(b[key] ?? ''), undefined, { numeric: true }) * dir);
  }
  state.shown = rows;
  const head = t.columns.map((c) => `<th data-key="${esc(c.key)}" ${state.sort && state.sort.key === c.key ? `aria-sort="${state.sort.dir > 0 ? 'ascending' : 'descending'}"` : ''}>${esc(c.label)}</th>`).join('');
  const body = rows.map((r, i) => `<tr class="${t.detailable ? 'click' : ''}" data-i="${i}">${t.columns.map((c) => {
    const v = r[c.key];
    if (c.type === 'age') return `<td class="num" title="${esc(v)}">${esc(ago(v))}</td>`;
    if (c.type === 'status') return `<td><span class="pill ${tone(v)}">${esc(v)}</span></td>`;
    if (c.type === 'count') return `<td class="num">${v ? `<span class="${c.tone ? `pill ${c.tone}` : ''}">${esc(v)}</span>` : '<span class="dim">0</span>'}</td>`;
    return `<td class="${c.key === 'message' ? 'wrap' : ''}" title="${esc(v)}">${esc(v)}</td>`;
  }).join('')}</tr>`).join('');
  const note = t.metricsAvailable === false ? ' Usage columns are empty because metrics-server is not readable with this identity.' : '';
  $('#view').innerHTML = (t.header || '') + (rows.length
    ? `<div class="tablewrap"><table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div><div class="rowcount">${rows.length} of ${t.rows.length} shown.${esc(note)}</div>`
    : `<div class="empty"><h2>Nothing to show</h2><p class="dim">${t.rows.length ? 'No rows match the filter.' : 'There are no resources of this type in the selected scope.'}</p></div>`);
}

// ---- security ----------------------------------------------------------------------------------------------------
function securityHeader(d) {
  const s = d.summary;
  const parts = [`<div class="ledger">
    <div><div class="v ${s.vulnerable ? 'bad' : ''}">${s.vulnerable}<small>/${s.images}</small></div><div class="l">Images with critical or high CVEs</div></div>
    <div><div class="v ${s.critical ? 'bad' : ''}">${s.critical}</div><div class="l">Critical findings</div></div>
    <div><div class="v ${s.high ? 'bad' : ''}">${s.high}</div><div class="l">High findings</div></div>
    <div><div class="v">${s.fixable}</div><div class="l">Fixable by updating</div></div>
    <div><div class="v ${s.notScanned ? 'warn' : ''}">${s.notScanned}</div><div class="l">Images not scanned</div></div>
  </div>`];
  if (!s.defenderData && s.images) parts.push('<div class="notice warn">No Defender for Containers vulnerability data is visible to your account, so every image shows "No findings". Enable Defender for Containers (agentless vulnerability assessment) on the subscriptions that hold your container registries, and make sure you have Reader or Security Reader there.</div>');
  parts.push(`<p class="dim small">Findings come from Microsoft Defender for Containers, matched to running pods by image digest. Only images in Azure Container Registry are scanned. Updated ${esc(ago(d.generatedAt))} ago; Refresh re-queries.</p>`);
  return parts.join('');
}

async function openImageDrawer(row) {
  stopLogs();
  state.drawer = { kind: 'image', name: row.name, tab: 'cves', data: null };
  $('#drawer').hidden = false; $('#scrim').hidden = false;
  $('#dKind').textContent = `image · ${row.registry}`;
  $('#dName').textContent = row.name;
  $('#dPin').hidden = true;
  $('#dTabs').innerHTML = '';
  if (!row.digest) { $('#dBody').innerHTML = '<div class="notice">The kubelet did not report a digest for this image, so it cannot be matched to scan results.</div>'; return; }
  $('#dBody').innerHTML = '<p class="dim">Loading findings…</p>';
  try {
    const d = await api(`/clusters/${state.cluster}/security/images/${row.digest}`);
    const rows = d.findings.map((f) => `<tr><td><a href="https://nvd.nist.gov/vuln/detail/${encodeURIComponent(f.cve)}" target="_blank" rel="noopener">${esc(f.cve)}</a></td>
      <td><span class="pill ${/critical|high/i.test(f.severity) ? 'bad' : /medium/i.test(f.severity) ? 'warn' : ''}">${esc(f.severity)}</span></td>
      <td class="num">${esc(f.cvss ?? '')}</td><td title="${esc(f.title)}">${esc(f.package)}</td><td>${esc(f.installed)}</td><td>${f.fixed ? esc(f.fixed) : '<span class="dim">none yet</span>'}</td></tr>`).join('');
    $('#dBody').innerHTML = `<div class="dim small mono">${esc(d.digest)}</div>
      <div class="dim small">Running in ${d.pods.length} pod(s): ${esc(d.pods.slice(0, 12).join(', '))}${d.pods.length > 12 ? '…' : ''}</div>
      ${d.findings.length ? `<div class="tablewrap"><table><thead><tr><th>CVE</th><th>Severity</th><th>CVSS</th><th>Package</th><th>Installed</th><th>Fixed in</th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="dim">No findings reported for this image.</p>'}`;
  } catch (e) { $('#dBody').innerHTML = `<div class="notice bad">${esc(e.message)}</div>`; }
}

const pct = (a, b) => (b ? Math.min(100, (a / b) * 100) : 0);
const cpuFmt = (v) => (v >= 10 ? v.toFixed(1) : `${Math.round(v * 1000)}m`);
const memFmt = (b) => `${(b / 1024 ** 3).toFixed(1)}Gi`;

function renderOverview(d) {
  const parts = [];
  if (d.partial && d.partial.length) parts.push(`<div class="notice warn">Some data could not be read, usually a missing Kubernetes RBAC permission: ${esc(d.partial.join(' | '))}</div>`);

  const n = d.nodes; const p = d.pods; const dep = d.deployments;
  parts.push(`<div class="ledger">
    <div><div class="v ${n && n.ready < n.total ? 'bad' : ''}">${n ? `${n.ready}<small>/${n.total}</small>` : '–'}</div><div class="l">Nodes ready</div></div>
    <div><div class="v ${p && p.healthy < p.total ? 'warn' : ''}">${p ? `${p.healthy}<small>/${p.total}</small>` : '–'}</div><div class="l">Pods healthy</div></div>
    <div><div class="v ${dep && dep.degradedCount ? 'bad' : ''}">${dep ? dep.degradedCount : '–'}</div><div class="l">Deployments degraded</div></div>
    <div><div class="v ${d.warnings.length ? 'warn' : ''}">${d.warnings.length}</div><div class="l">Recent warnings</div></div>
    <div><div class="v">${d.namespaces ?? '–'}</div><div class="l">Namespaces</div></div>
  </div>`);

  if (p) {
    const cells = p.cells.slice(0, 1500).map((c) => `<button class="cell ${c.ok ? '' : tone(c.status)}" data-open="pods" data-ns="${esc(c.namespace)}" data-name="${esc(c.name)}" title="${esc(c.namespace)}/${esc(c.name)}: ${esc(c.status)}" aria-label="${esc(c.name)} ${esc(c.status)}"></button>`).join('');
    parts.push(`<div class="panel"><h3>Pods<span class="dim">one square per pod, select one to open it</span></h3>
      <div class="field">${cells || '<span class="dim">No pods in scope.</span>'}</div>
      <div class="legend"><span><i style="background:var(--ok);opacity:.5"></i>Healthy</span><span><i style="background:var(--warn)"></i>Starting or changing</span><span><i style="background:var(--bad)"></i>Failing</span></div></div>`);
  }

  const cols = [];
  if (d.capacity) {
    const c = d.capacity;
    const gauge = (label, use, req, alloc, fmt) => `<div class="gauge"><div class="row"><span>${label}</span><span class="dim">${use == null ? '' : `${fmt(use)} used · `}${fmt(req)} requested · ${fmt(alloc)} allocatable</span></div>
      <div class="bar"><span class="req" style="width:${pct(req, alloc)}%"></span>${use == null ? '' : `<span class="use" style="width:${pct(use, alloc)}%"></span>`}</div></div>`;
    cols.push(`<div class="panel"><h3>Capacity<span class="dim">${n ? esc(n.versions.join(', ')) : ''}</span></h3>
      ${gauge('CPU', c.cpuUsage, c.cpuRequests, c.cpuAllocatable, cpuFmt)}${gauge('Memory', c.memUsage, c.memRequests, c.memAllocatable, memFmt)}
      ${n && n.notReady.length ? `<div class="notice bad">Not ready: ${esc(n.notReady.join(', '))}</div>` : ''}</div>`);
  }
  if (p && p.unhealthy.length) {
    cols.push(`<div class="panel"><h3>Needs attention</h3><ul class="list">${p.unhealthy.map((u) => `<li><span class="pill ${tone(u.status)}">${esc(u.status)}</span><span class="grow"><button class="link" data-open="pods" data-ns="${esc(u.namespace)}" data-name="${esc(u.name)}">${esc(u.namespace)}/${esc(u.name)}</button></span><span class="dim small">${u.restarts} restarts</span></li>`).join('')}</ul></div>`);
  }
  if (dep && dep.degraded.length) {
    cols.push(`<div class="panel"><h3>Degraded deployments</h3><ul class="list">${dep.degraded.map((x) => `<li><span class="pill bad">${esc(x.ready)}</span><span class="grow"><button class="link" data-open="deployments" data-ns="${esc(x.namespace)}" data-name="${esc(x.name)}">${esc(x.namespace)}/${esc(x.name)}</button></span></li>`).join('')}</ul></div>`);
  }
  if (p && p.topCpu) {
    cols.push(`<div class="panel"><h3>Busiest pods</h3><ul class="list">${p.topCpu.map((x) => `<li><span class="grow">${esc(x.key)}</span><span class="mono">${esc(x.value)}</span></li>`).join('')}${p.topMem.map((x) => `<li><span class="grow">${esc(x.key)}</span><span class="mono">${esc(x.value)}</span></li>`).join('')}</ul></div>`);
  }
  if (cols.length) parts.push(`<div class="cols">${cols.join('')}</div>`);

  if (d.warnings.length) {
    parts.push(`<div class="panel" style="margin-top:20px"><h3>Recent warning events</h3><ul class="list">${d.warnings.map((w) => `<li><span class="pill warn">${esc(w.reason)}</span><span class="grow" title="${esc(w.message)}"><b>${esc(w.object)}</b> <span class="dim">${esc(w.message)}</span></span><span class="dim small">${esc(ago(w.last))}</span></li>`).join('')}</ul></div>`);
  }
  $('#view').innerHTML = parts.join('');
}

// ---- drawer ---------------------------------------------------------------------------------------------------------
function stopLogs() { if (state.logAbort) { state.logAbort.abort(); state.logAbort = null; } }

async function openDrawer(kind, namespace, name) {
  stopLogs();
  state.drawer = { kind, namespace, name, tab: 'yaml', data: null };
  $('#drawer').hidden = false; $('#scrim').hidden = false;
  $('#dKind').textContent = `${kind}${namespace ? ` in ${namespace}` : ''}`;
  $('#dName').textContent = name;
  $('#dPin').hidden = false;
  renderPinButton();
  $('#dTabs').innerHTML = '';
  $('#dBody').innerHTML = '<p class="dim">Loading…</p>';
  try {
    const q = namespace ? `?namespace=${encodeURIComponent(namespace)}` : '';
    state.drawer.data = await api(`/clusters/${state.cluster}/resources/${kind}/${encodeURIComponent(name)}${q}`);
    renderTabs();
    showTab('yaml');
  } catch (e) {
    $('#dBody').innerHTML = `<div class="notice bad">${esc(e.message)}</div>`;
  }
}

function closeDrawer() { stopLogs(); state.drawer = null; $('#drawer').hidden = true; $('#scrim').hidden = true; }

function renderTabs() {
  const { kind, data } = state.drawer;
  const tabs = [['yaml', 'YAML'], ['events', `Events (${data.events.length})`]];
  if (kind === 'pods' && state.me.features.logs) tabs.push(['logs', 'Logs']);
  if (state.me.features.ai && DIAGNOSABLE.includes(kind)) tabs.push(['ai', 'Diagnose']);
  if (RESTARTABLE.includes(kind) || kind === 'pods' || GITOPS.includes(kind)) tabs.push(['actions', 'Actions']);
  $('#dTabs').innerHTML = tabs.map(([id, label]) => `<button role="tab" data-tab="${id}" aria-selected="false">${esc(label)}</button>`).join('');
}

function showTab(tab) {
  stopLogs();
  const dr = state.drawer; if (!dr) return;
  dr.tab = tab;
  document.querySelectorAll('#dTabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === tab)));
  const body = $('#dBody');
  if (tab === 'yaml') body.innerHTML = `<pre class="block">${esc(dr.data.yaml)}</pre>`;
  if (tab === 'events') body.innerHTML = dr.data.events.length
    ? `<ul class="ev">${dr.data.events.map((e) => `<li><span class="pill ${tone(e.type)}">${esc(e.reason)}</span> <span class="dim small">x${e.count} · ${esc(ago(e.last))} ago</span><div>${esc(e.message)}</div></li>`).join('')}</ul>`
    : '<p class="dim">No events recorded for this resource.</p>';
  if (tab === 'logs') renderLogs();
  if (tab === 'ai') renderAi();
  if (tab === 'actions') renderActions();
}

// logs
function renderLogs() {
  const dr = state.drawer;
  $('#dBody').innerHTML = `<div class="toolbar">
    <select id="lContainer" aria-label="Container">${dr.data.containers.map((c) => `<option>${esc(c)}</option>`).join('')}</select>
    <select id="lTail" aria-label="Lines"><option value="200">Last 200</option><option value="500" selected>Last 500</option><option value="2000">Last 2000</option></select>
    <label class="auto"><input type="checkbox" id="lPrev"> Previous run</label>
    <label class="auto"><input type="checkbox" id="lFollow"> Follow</label>
    <button id="lGo" class="primary" type="button">Load logs</button><button id="lStop" type="button" hidden>Stop</button>
  </div><pre class="block" id="logOut">Choose a container and select Load logs. Log access is recorded in the audit log.</pre>`;
  $('#lGo').onclick = startLogs;
  $('#lStop').onclick = () => { stopLogs(); $('#lStop').hidden = true; };
}

async function startLogs() {
  stopLogs();
  const dr = state.drawer; const out = $('#logOut');
  const params = new URLSearchParams({ container: $('#lContainer').value, tail: $('#lTail').value, previous: $('#lPrev').checked, follow: $('#lFollow').checked });
  out.textContent = '';
  const ctrl = new AbortController(); state.logAbort = ctrl;
  $('#lStop').hidden = !$('#lFollow').checked;
  try {
    const res = await fetch(`/api/clusters/${state.cluster}/namespaces/${dr.namespace}/pods/${encodeURIComponent(dr.name)}/log?${params}`, { signal: ctrl.signal });
    if (!res.ok) { let m = res.statusText; try { m = (await res.json()).error; } catch { /* text */ } out.textContent = m; return; }
    const reader = res.body.getReader(); const dec = new TextDecoder();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      const nearBottom = out.scrollHeight - out.scrollTop - out.clientHeight < 80;
      out.textContent += dec.decode(value, { stream: true });
      if (out.textContent.length > 400000) out.textContent = out.textContent.slice(-300000);
      if (nearBottom) out.scrollTop = out.scrollHeight;
    }
    if (!out.textContent.trim()) out.textContent = '(no log output)';
    else if ($('#lFollow') && $('#lFollow').checked) out.textContent += '\n— stream ended (Azure closes idle connections after about four minutes). Select Load logs to resume —';
  } catch (e) {
    if (e.name !== 'AbortError') out.textContent += `\n${e.message}`;
  }
}

// AI
function md(text) {
  return String(text).split('```').map((chunk, i) => (i % 2
    ? `<pre class="code">${esc(chunk.replace(/^[\w-]*\n/, ''))}</pre>`
    : esc(chunk).replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>').replace(/^#{1,4}\s*(.+)$/gm, '<h4>$1</h4>').replace(/\n/g, '<br>'))).join('');
}

function renderAi() {
  const prov = state.me.mock ? 'a fake model inside the mock server' : state.me.features.ai === 'azure-openai' ? 'Azure OpenAI' : 'Anthropic';
  $('#dBody').innerHTML = `<div class="notice">The assistant is read-only. This console collects the resource status, recent events and recent logs, removes credentials it can recognise, and sends them to ${esc(prov)}. It cannot run commands or change anything. Each request is recorded in the audit log.</div>
    <div class="toolbar"><button id="aiGo" class="primary" type="button">Diagnose this ${esc(state.drawer.kind.replace(/s$/, ''))}</button></div><div id="aiOut" class="ai"></div>`;
  $('#aiGo').onclick = async () => {
    const dr = state.drawer; const btn = $('#aiGo'); btn.disabled = true; $('#aiOut').innerHTML = '<p class="dim">Collecting context and asking the model…</p>';
    try {
      const r = await api(`/clusters/${state.cluster}/diagnose`, { method: 'POST', body: JSON.stringify({ kind: dr.kind, namespace: dr.namespace, name: dr.name }) });
      $('#aiOut').innerHTML = `${md(r.answer)}<p class="dim small">Model: ${esc(r.model)} · ${r.contextChars.toLocaleString()} characters of context sent. Verify before acting.</p>`;
    } catch (e) { $('#aiOut').innerHTML = `<div class="notice bad">${esc(e.message)}</div>`; }
    btn.disabled = false;
  };
}

// actions
function renderActions() {
  const { kind, namespace, name, data } = state.drawer;
  const can = state.me.canAct;
  const why = state.me.readOnly ? 'The console is in read-only mode.' : 'Only operators can run actions.';
  const parts = [];
  if (!can) parts.push(`<div class="notice">${esc(why)} Actions are disabled.</div>`);
  if (RESTARTABLE.includes(kind)) parts.push(`<div class="action"><div><b>Rolling restart</b><p>Replaces pods gradually without downtime if the workload supports it.</p></div><button id="aRestart" type="button" ${can ? '' : 'disabled'}>Restart</button></div>`);
  if (SCALABLE.includes(kind)) parts.push(`<div class="action"><div><b>Scale</b><p>Set the number of replicas.</p></div><div class="toolbar"><input id="aReplicas" type="number" min="0" max="500" value="${esc(data.object.spec.replicas ?? 1)}" style="width:80px" ${can ? '' : 'disabled'}><button id="aScale" type="button" ${can ? '' : 'disabled'}>Scale</button></div></div>`);
  if (FLUX.includes(kind)) parts.push(`<div class="action"><div><b>Reconcile now</b><p>Asks Flux to reconcile immediately instead of waiting for the next interval, like <code>flux reconcile</code>.</p></div><button id="aReconcile" type="button" ${can ? '' : 'disabled'}>Reconcile</button></div>`);
  if (kind === 'applications') {
    parts.push(`<div class="action"><div><b>Refresh</b><p>Re-reads Git and compares it with the cluster. Changes nothing.</p></div><button id="aReconcile" type="button" ${can ? '' : 'disabled'}>Refresh</button></div>`);
    parts.push(`<div class="action"><div><b>Sync</b><p>Applies the Git state to the cluster now. Pruning is off: resources removed from Git are left in place.</p></div><button id="aSync" type="button" ${can ? '' : 'disabled'}>Sync</button></div>`);
  }
  if (kind === 'pods') parts.push(`<div class="action"><div><b>Delete pod</b><p>The controller will create a replacement. A bare pod will be gone for good.</p></div><button id="aDelete" class="danger" type="button" ${can ? '' : 'disabled'}>Delete pod</button></div>`);
  $('#dBody').innerHTML = parts.join('');

  const run = async (verb, path, extra) => {
    const reason = window.prompt(`Reason for ${verb} (recorded in the audit log):`);
    if (!reason || reason.trim().length < 3) return;
    if (!window.confirm(`${verb} ${name} in ${namespace}?`)) return;
    try {
      await api(`/clusters/${state.cluster}/actions/${path}`, { method: 'POST', body: JSON.stringify({ kind, namespace, name, reason, ...extra }) });
      window.alert('Done. The change was submitted to the cluster.');
      load(false);
    } catch (e) { window.alert(e.message); }
  };
  if ($('#aRestart')) $('#aRestart').onclick = () => run('Restart', 'restart');
  if ($('#aScale')) $('#aScale').onclick = () => run(`Scale to ${$('#aReplicas').value} replicas:`, 'scale', { replicas: Number($('#aReplicas').value) });
  if ($('#aDelete')) $('#aDelete').onclick = () => run('Delete', 'delete-pod');
  if ($('#aReconcile')) $('#aReconcile').onclick = () => run(kind === 'applications' ? 'Refresh' : 'Reconcile', 'reconcile');
  if ($('#aSync')) $('#aSync').onclick = () => run('Sync', 'sync');
}

// ---- hotbar (pinned clusters and resources, kept per browser) ------------------------------------------------
const pinKey = (p) => (p.type === 'cluster' ? `c:${p.cluster}` : `r:${p.cluster}|${p.kind}|${p.ns || ''}|${p.name}`);
const clusterName = (id) => (state.clusters.find((c) => c.id === id) || {}).name;
const isPinned = (p) => state.pins.some((x) => pinKey(x) === pinKey(p));

function togglePin(p) {
  state.pins = isPinned(p) ? state.pins.filter((x) => pinKey(x) !== pinKey(p)) : [...state.pins, p];
  store.set('pins', state.pins);
  renderPins(); renderPinButton();
}

function renderPins() {
  $('#pinCluster').textContent = isPinned({ type: 'cluster', cluster: state.cluster }) ? '★' : '☆';
  const pins = state.pins.filter((p) => clusterName(p.cluster));
  $('#pins').innerHTML = pins.length ? `<div class="group">Pinned</div>${pins.map((p) => {
    const other = p.cluster !== state.cluster ? clusterName(p.cluster) : '';
    const label = p.type === 'cluster' ? clusterName(p.cluster) : p.name;
    const hint = p.type === 'cluster' ? 'cluster' : [TITLES[p.kind] || p.kind, p.ns, other].filter(Boolean).join(' · ');
    return `<div class="pin"><button type="button" class="go" data-pin="${esc(pinKey(p))}" title="${esc(label)}"><span>${esc(label)}</span><small>${esc(hint)}</small></button><button type="button" class="unpin" data-unpin="${esc(pinKey(p))}" aria-label="Unpin ${esc(label)}">×</button></div>`;
  }).join('')}` : '';
}

function renderPinButton() {
  const dr = state.drawer;
  if (!dr || dr.kind === 'image') return;
  const on = isPinned({ type: 'resource', cluster: state.cluster, kind: dr.kind, ns: dr.namespace, name: dr.name });
  $('#dPin').textContent = on ? '★ Pinned' : '☆ Pin';
  $('#dPin').setAttribute('aria-pressed', String(on));
}

async function goPin(p) {
  if (p.cluster !== state.cluster) await switchCluster(p.cluster);
  if (p.type === 'resource') {
    if (state.view !== p.kind) location.hash = `#/${p.kind}`;
    openDrawer(p.kind, p.ns, p.name);
  }
}

// ---- quick switcher (Ctrl+K) -----------------------------------------------------------------------------------
const qs = { items: [], shown: [], active: 0 };

function openSwitcher() {
  const items = [];
  for (const p of state.pins.filter((x) => clusterName(x.cluster))) {
    items.push({ label: p.type === 'cluster' ? clusterName(p.cluster) : p.name, hint: `pinned ${p.type === 'cluster' ? 'cluster' : TITLES[p.kind] || p.kind}`, run: () => goPin(p) });
  }
  for (const [id, label] of Object.entries(TITLES)) {
    if (id !== 'audit' || state.me.canSeeAudit) items.push({ label, hint: 'go to', run: () => { location.hash = `#/${id}`; } });
  }
  for (const c of state.clusters) items.push({ label: c.name, hint: 'switch cluster', run: () => switchCluster(c.id) });
  if (state.table && state.view !== 'audit') {
    for (const r of state.table.rows.slice(0, 3000)) {
      items.push({ label: r.name, hint: [TITLES[state.view], r.namespace].filter(Boolean).join(' · '), run: () => (state.view === 'security' ? openImageDrawer(r) : openDrawer(state.view, r.namespace, r.name)) });
    }
  }
  qs.items = items;
  $('#qs').hidden = false;
  $('#qsInput').value = '';
  filterSwitcher();
  $('#qsInput').focus();
}

function closeSwitcher() { $('#qs').hidden = true; }

function filterSwitcher() {
  const terms = $('#qsInput').value.toLowerCase().split(/\s+/).filter(Boolean);
  qs.shown = qs.items.filter((i) => { const t = `${i.label} ${i.hint}`.toLowerCase(); return terms.every((w) => t.includes(w)); }).slice(0, 50);
  qs.active = 0;
  drawSwitcher();
}

function drawSwitcher() {
  $('#qsList').innerHTML = qs.shown.length
    ? qs.shown.map((i, n) => `<li role="option" data-qs="${n}" aria-selected="${n === qs.active}"><span>${esc(i.label)}</span><small>${esc(i.hint)}</small></li>`).join('')
    : '<li class="dim">No matches</li>';
  const el = $('#qsList [aria-selected=true]');
  if (el) el.scrollIntoView({ block: 'nearest' });
}

function runSwitcher(n) { const i = qs.shown[n]; closeSwitcher(); if (i) i.run(); }

$('#qsInput').addEventListener('input', filterSwitcher);
$('#qsInput').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    qs.active = (qs.active + (e.key === 'ArrowDown' ? 1 : -1) + qs.shown.length) % Math.max(qs.shown.length, 1);
    drawSwitcher();
  } else if (e.key === 'Enter') { e.preventDefault(); runSwitcher(qs.active); }
});
$('#qs').addEventListener('click', (e) => {
  const li = e.target.closest('[data-qs]');
  if (li) runSwitcher(Number(li.dataset.qs));
  else if (e.target.id === 'qs') closeSwitcher();
});
$('#qsOpen').onclick = openSwitcher;
$('#pinCluster').onclick = () => togglePin({ type: 'cluster', cluster: state.cluster });
$('#dPin').onclick = () => { const dr = state.drawer; togglePin({ type: 'resource', cluster: state.cluster, kind: dr.kind, ns: dr.namespace, name: dr.name }); };
$('#pins').addEventListener('click', (e) => {
  const un = e.target.closest('[data-unpin]');
  const go = e.target.closest('[data-pin]');
  const find = (k) => state.pins.find((p) => pinKey(p) === k);
  if (un) togglePin(find(un.dataset.unpin));
  else if (go) goPin(find(go.dataset.pin));
});

// ---- wiring ----------------------------------------------------------------------------------------------------------
document.addEventListener('click', (e) => {
  const opener = e.target.closest('[data-open]');
  if (opener) return openDrawer(opener.dataset.open, opener.dataset.ns, opener.dataset.name);
  const th = e.target.closest('th[data-key]');
  if (th) {
    const key = th.dataset.key;
    state.sort = state.sort && state.sort.key === key ? { key, dir: -state.sort.dir } : { key, dir: 1 };
    return drawTable();
  }
  const tr = e.target.closest('tr.click');
  if (tr) {
    const r = state.shown[Number(tr.dataset.i)];
    return state.view === 'security' ? openImageDrawer(r) : openDrawer(state.view, r.namespace, r.name);
  }
  const tab = e.target.closest('#dTabs button');
  if (tab) return showTab(tab.dataset.tab);
  return undefined;
});
$('#dClose').onclick = closeDrawer;
$('#scrim').onclick = closeDrawer;
document.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k' && state.me) { e.preventDefault(); openSwitcher(); return; }
  if (e.key !== 'Escape') return;
  if (!$('#qs').hidden) closeSwitcher();
  else if (state.drawer) closeDrawer();
});
window.addEventListener('hashchange', route);
$('#filter').addEventListener('input', (e) => { state.filter = e.target.value; drawTable(); });
$('#refresh').onclick = () => load(state.view === 'security' ? 'force' : true);
$('#ns').onchange = (e) => { state.ns = e.target.value; store.set('ns', state.ns); load(true); };
$('#auto').onchange = (e) => {
  clearInterval(state.timer);
  if (e.target.checked) state.timer = setInterval(() => { if (!document.hidden && !state.drawer) load(false); }, 15000);
};
async function switchCluster(id) {
  if (!state.clusters.some((c) => c.id === id)) return;
  state.cluster = id; store.set('cluster', id);
  $('#cluster').value = id;
  closeDrawer(); renderClusterMeta(); renderPins(); await loadNamespaces(); load(true);
}
$('#cluster').onchange = (e) => switchCluster(e.target.value);

async function init() {
  try {
    state.me = await api('/me');
  } catch (e) {
    $('#view').innerHTML = `<div class="notice bad">${esc(e.message)}</div>`;
    return;
  }
  $('#who').innerHTML = `<b>${esc(state.me.name)}</b><br>${esc(state.me.role)}${state.me.readOnly ? ' · read-only mode' : ''}`
    + (state.me.canSignOut ? '<br><a class="signout" href="/.auth/logout?post_logout_redirect_uri=/">Sign out</a>' : '');
  try {
    state.clusters = await api('/clusters');
  } catch (e) {
    $('#view').innerHTML = `<div class="notice bad">${esc(e.message)}</div>`;
    return;
  }
  renderNav();
  if (!state.clusters.length) {
    $('#view').innerHTML = '<div class="empty"><h2>No clusters found</h2><p class="dim">Your account needs the Reader role on the subscription or resource group that holds the AKS clusters. Check AZURE_SUBSCRIPTION_IDS and the role assignments in the README, then refresh.</p></div>';
    return;
  }
  $('#cluster').innerHTML = state.clusters.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join('');
  if (!state.clusters.some((c) => c.id === state.cluster)) state.cluster = state.clusters[0].id;
  $('#cluster').value = state.cluster;
  renderClusterMeta();
  renderPins();
  await loadNamespaces();
  route();
}
init();
