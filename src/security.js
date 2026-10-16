'use strict';
// Vulnerability report for the images running in a cluster, from Microsoft Defender for Containers.
// Defender scans registry images and publishes one sub-assessment per CVE per image digest to
// Azure Resource Graph. We read those as the signed-in user (so their Azure RBAC applies) and match
// them to pods by the manifest digest the kubelet reports, which is exact even when tags move.

const cfg = require('./config');
const { arm, userKey } = require('./azure');
const resources = require('./resources');
const k8s = require('./k8s');
const { imageDigest, registryOf } = require('./util');

const ARG = '/providers/Microsoft.ResourceGraph/resources?api-version=2022-10-01';

// Defender Vulnerability Management findings (and the older Qualys format) for registry images.
const FINDINGS = `securityresources
| where type == "microsoft.security/assessments/subassessments"
| where tostring(properties.additionalData.assessedResourceType) in~ ("AzureContainerRegistryVulnerability", "ContainerRegistryVulnerability")
| where tostring(properties.status.code) == "Unhealthy"
| extend digest = tolower(coalesce(tostring(properties.additionalData.artifactDetails.digest), tostring(properties.additionalData.imageDigest)))
| extend severity = coalesce(tostring(properties.additionalData.vulnerabilityDetails.severity), tostring(properties.status.severity))
| extend fixed = tostring(properties.additionalData.softwareDetails.fixedVersion)`;

async function query(kql) {
  const rows = [];
  let skipToken;
  do {
    const body = { query: kql, options: { resultFormat: 'objectArray', $top: 1000, ...(skipToken ? { $skipToken: skipToken } : {}) } };
    if (cfg.securitySubscriptionIds.length) body.subscriptions = cfg.securitySubscriptionIds;
    let page;
    try {
      page = await arm(ARG, { method: 'POST', body });
    } catch (e) {
      if (e.tokenError) throw e;
      throw k8s.httpError(e.status === 403 ? 403 : 502, `Could not query Azure Resource Graph for Defender findings: ${e.message}`);
    }
    rows.push(...(page.data || []));
    skipToken = page.$skipToken;
  } while (skipToken);
  return rows;
}

const kqlList = (values) => `dynamic(${JSON.stringify(values)})`;
const chunk = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));

/** Running images in scope, keyed by manifest digest. */
async function runningImages(clusterId, ns) {
  const pods = await resources.listItems(clusterId, 'pods', ns);
  const images = new Map();
  const unresolved = new Map();
  for (const p of pods) {
    if (['Succeeded', 'Failed'].includes(p.status.phase)) continue;
    const specs = new Map([...(p.spec.initContainers || []), ...(p.spec.containers || [])].map((c) => [c.name, c.image]));
    for (const s of [...(p.status.initContainerStatuses || []), ...(p.status.containerStatuses || [])]) {
      const image = specs.get(s.name) || s.image;
      const digest = imageDigest(s.imageID);
      const target = digest ? images : unresolved;
      const key = digest || image;
      if (!target.has(key)) target.set(key, { digest, image, registry: registryOf(image), pods: new Set(), namespaces: new Set() });
      const e = target.get(key);
      e.pods.add(`${p.metadata.namespace}/${p.metadata.name}`);
      e.namespaces.add(p.metadata.namespace);
    }
  }
  return { images, unresolved };
}

const cache = new Map();

async function report(clusterId, ns, { force = false } = {}) {
  const key = `${userKey()}|${clusterId}|${ns}`;
  const hit = cache.get(key);
  if (!force && hit && Date.now() - hit.at < 10 * 60_000) return hit.data;

  const { images, unresolved } = await runningImages(clusterId, ns);
  const digests = [...images.keys()];
  const counts = new Map();
  for (const batch of chunk(digests, 150)) {
    const rows = await query(`${FINDINGS}
| where digest in (${kqlList(batch)})
| summarize critical = countif(severity =~ "Critical"), high = countif(severity =~ "High"),
            medium = countif(severity =~ "Medium"), low = countif(severity =~ "Low"),
            fixable = countif(isnotempty(fixed)) by digest`);
    for (const r of rows) counts.set(r.digest, r);
  }
  // Tells "Defender is not reporting anything to this user" apart from "no findings".
  const anyData = digests.length ? (await query(`${FINDINGS} | take 1 | project digest`)).length > 0 : false;

  const covered = (registry) => registry.endsWith('.azurecr.io');
  const rows = [...images.values(), ...unresolved.values()].map((e) => {
    const c = counts.get(e.digest) || { critical: 0, high: 0, medium: 0, low: 0, fixable: 0 };
    const findings = c.critical + c.high + c.medium + c.low;
    let status = 'No findings';
    if (findings) status = c.critical ? 'Critical' : c.high ? 'High risk' : 'Low risk';
    else if (!e.digest) status = 'Unknown digest';
    else if (!covered(e.registry)) status = 'Not scanned';
    return {
      name: e.image, digest: e.digest || '', registry: e.registry, status,
      critical: c.critical, high: c.high, medium: c.medium, low: c.low, fixable: c.fixable,
      pods: e.pods.size, namespaces: [...e.namespaces].sort().join(', '),
    };
  }).sort((a, b) => b.critical - a.critical || b.high - a.high || b.medium - a.medium || a.name.localeCompare(b.name));

  const sum = (k) => rows.reduce((n, r) => n + r[k], 0);
  const data = {
    columns: [
      { key: 'name', label: 'Image' }, { key: 'status', label: 'Status', type: 'status' },
      { key: 'critical', label: 'Critical', type: 'count', tone: 'bad' }, { key: 'high', label: 'High', type: 'count', tone: 'bad' },
      { key: 'medium', label: 'Medium', type: 'count', tone: 'warn' }, { key: 'low', label: 'Low', type: 'count' },
      { key: 'fixable', label: 'Fixable', type: 'count' }, { key: 'pods', label: 'Pods' }, { key: 'namespaces', label: 'Namespaces' },
    ],
    rows,
    detailable: true,
    summary: {
      images: rows.length,
      vulnerable: rows.filter((r) => r.critical + r.high > 0).length,
      critical: sum('critical'), high: sum('high'), fixable: sum('fixable'),
      notScanned: rows.filter((r) => r.status === 'Not scanned' || r.status === 'Unknown digest').length,
      defenderData: anyData,
    },
    generatedAt: new Date().toISOString(),
  };
  cache.set(key, { at: Date.now(), data });
  return data;
}

const SEVERITY_RANK = 'case(severity =~ "Critical", 0, severity =~ "High", 1, severity =~ "Medium", 2, severity =~ "Low", 3, 4)';

/** CVE list for one running image. Only digests from this user's report can be looked up. */
async function findings(clusterId, digest) {
  const { images } = await runningImages(clusterId, '');
  if (!images.has(digest)) throw k8s.httpError(404, 'That image is not running in this cluster (or is outside the allowed namespaces).');
  const rows = await query(`${FINDINGS}
| where digest == "${digest}"
| extend rank = ${SEVERITY_RANK}, cvss = todouble(properties.additionalData.vulnerabilityDetails.cvss["3.0"].base)
| project cve = coalesce(tostring(properties.additionalData.vulnerabilityDetails.cveId), tostring(properties.id)),
          title = tostring(properties.displayName), severity, rank, cvss,
          package = tostring(properties.additionalData.softwareDetails.packageName),
          installed = tostring(properties.additionalData.softwareDetails.version), fixed
| order by rank asc, cvss desc
| take 1000`);
  const e = images.get(digest);
  return {
    image: e.image, digest, registry: e.registry, pods: [...e.pods].sort(),
    findings: rows.map(({ rank, ...r }) => r),
  };
}

module.exports = { report, findings };
