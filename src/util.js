'use strict';
// Pure helpers (no I/O) so they can be unit-tested without Azure credentials.

const MULT = {
  '': 1, n: 1e-9, u: 1e-6, m: 1e-3, k: 1e3, K: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15,
  Ki: 1024, Mi: 1024 ** 2, Gi: 1024 ** 3, Ti: 1024 ** 4, Pi: 1024 ** 5,
};

/** Parse a Kubernetes quantity ("250m", "128Mi", "2") into a plain number (cores / bytes). */
function qty(s) {
  if (s === undefined || s === null || s === '') return 0;
  const m = String(s).match(/^([0-9.]+)([a-zA-Z]*)$/);
  if (!m) return 0;
  return parseFloat(m[1]) * (MULT[m[2]] ?? 1);
}

const fmtCpu = (cores) => (cores >= 10 ? `${cores.toFixed(1)}` : `${Math.round(cores * 1000)}m`);

function fmtBytes(b) {
  if (!b) return '0';
  const units = ['B', 'Ki', 'Mi', 'Gi', 'Ti'];
  let i = 0;
  let v = b;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v >= 100 || i === 0 ? Math.round(v) : v.toFixed(1)}${units[i]}`;
}

/** Roughly what `kubectl get pods` prints in the STATUS column. */
function podStatus(p) {
  const st = p.status || {};
  if (p.metadata && p.metadata.deletionTimestamp) return 'Terminating';
  let reason = st.reason || st.phase || 'Unknown';
  for (const c of st.initContainerStatuses || []) {
    const s = c.state || {};
    if (s.terminated && s.terminated.exitCode === 0) continue;
    if (s.terminated) return `Init:${s.terminated.reason || 'Error'}`;
    if (s.waiting && s.waiting.reason && s.waiting.reason !== 'PodInitializing') return `Init:${s.waiting.reason}`;
    if (s.waiting || s.running) return 'Init';
  }
  for (const c of st.containerStatuses || []) {
    const s = c.state || {};
    if (s.waiting && s.waiting.reason) reason = s.waiting.reason;
    else if (s.terminated && s.terminated.reason) reason = s.terminated.reason;
    else if (s.terminated) reason = 'Error';
  }
  return reason;
}

function podReady(p) {
  const cs = (p.status && p.status.containerStatuses) || [];
  const total = (p.spec && p.spec.containers ? p.spec.containers.length : cs.length) || 0;
  return { ready: cs.filter((c) => c.ready).length, total };
}

function podRestarts(p) {
  return ((p.status && p.status.containerStatuses) || []).reduce((n, c) => n + (c.restartCount || 0), 0);
}

const isHealthyPod = (p) => {
  const s = podStatus(p);
  if (s === 'Completed' || s === 'Succeeded') return true;
  if (s !== 'Running') return false;
  const { ready, total } = podReady(p);
  return ready === total;
};

// ---- Redaction -------------------------------------------------------------------------------

const SECRET_NAME = /(pass(word|wd)?|pwd|secret|token|api[-_]?key|access[-_]?key|account[-_]?key|conn(ection)?[-_]?str|credential|private[-_]?key|sas)/i;

const PATTERNS = [
  [/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '<jwt-redacted>'],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1<redacted>'],
  [/(AccountKey=|SharedAccessKey=|Password=|Pwd=|SharedAccessSignature=)[^;\s"']+/gi, '$1<redacted>'],
  [/((?:password|passwd|pwd|secret|token|api[-_]?key|client[-_]?secret)["']?\s*[:=]\s*["']?)[^\s"';,&]{3,}/gi, '$1<redacted>'],
  [/(https?:\/\/)[^\s/:@]+:[^\s/@]+@/g, '$1<redacted>@'],
  [/\bsig=[A-Za-z0-9%+/=]{10,}/g, 'sig=<redacted>'],
];

/** Best-effort scrub of credentials from free text before it leaves the app (AI prompts). */
function redact(text) {
  let out = String(text ?? '');
  for (const [re, rep] of PATTERNS) out = out.replace(re, rep);
  return out;
}

/** Remove noise and secrets from a Kubernetes object before it is shown or sent anywhere. */
function sanitizeObject(obj) {
  const o = JSON.parse(JSON.stringify(obj));
  if (o.metadata) {
    delete o.metadata.managedFields;
    if (o.metadata.annotations) {
      delete o.metadata.annotations['kubectl.kubernetes.io/last-applied-configuration'];
      if (!Object.keys(o.metadata.annotations).length) delete o.metadata.annotations;
    }
  }
  if (o.kind === 'Secret') {
    for (const key of ['data', 'stringData']) {
      if (o[key]) {
        for (const k of Object.keys(o[key])) {
          o[key][k] = `<redacted ${Buffer.from(String(o[key][k]), 'base64').length} bytes>`;
        }
      }
    }
  }
  const walk = (node) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (node && typeof node === 'object') {
      if (typeof node.name === 'string' && typeof node.value === 'string' && SECRET_NAME.test(node.name)) {
        node.value = '<redacted>';
      }
      Object.values(node).forEach(walk);
    }
    return undefined;
  };
  walk(o);
  return o;
}

// ---- Container images ----------------------------------------------------------------------

/** Manifest digest from a container status imageID ("repo@sha256:…", "docker-pullable://repo@sha256:…"). */
function imageDigest(imageID) {
  const m = /@(sha256:[a-f0-9]{64})$/i.exec(String(imageID || ''));
  return m ? m[1].toLowerCase() : null;
}

/** Registry host of an image reference, with Docker Hub's implicit default. */
function registryOf(image) {
  const first = String(image || '').split('/')[0];
  return String(image).includes('/') && /[.:]|^localhost$/.test(first) ? first.toLowerCase() : 'docker.io';
}

module.exports = {
  qty, fmtCpu, fmtBytes, podStatus, podReady, podRestarts, isHealthyPod, redact, sanitizeObject, SECRET_NAME,
  imageDigest, registryOf,
};
