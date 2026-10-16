'use strict';
// Governed AI diagnosis. The model never gets tools or cluster credentials: the server gathers a
// bounded, read-only snapshot, scrubs secrets, and asks for an explanation. Nothing is executed.

const cfg = require('./config');
const k8s = require('./k8s');
const resources = require('./resources');
const { getToken } = require('./azure');
const { redact, podStatus } = require('./util');
const yaml = require('yaml');

const MAX_CONTEXT_CHARS = 24_000;

const SYSTEM_PROMPT = `You are a senior Kubernetes SRE helping an engineer troubleshoot a workload on Azure Kubernetes Service (AKS).
You receive a read-only snapshot: the resource spec/status, recent events, and recent logs. Secrets have been scrubbed.
Rules:
- Work only from the snapshot. If something needed is missing, say what to check rather than guessing.
- Give: (1) what is wrong, in one or two sentences; (2) the evidence from the snapshot; (3) the most likely fixes, ordered by likelihood.
- You cannot run commands. Suggest kubectl or az commands as text for the engineer to run; never claim you executed anything.
- Be concise. Use short sections and code blocks for commands.`;

async function logsFor(clusterId, ns, pod, container, extra = {}) {
  try {
    const text = await k8s.text(clusterId, `/api/v1/namespaces/${ns}/pods/${pod}/log`, { container, tailLines: 80, timestamps: 'true', ...extra });
    return String(text).trim();
  } catch (e) {
    return `(could not read logs: ${e.message})`;
  }
}

async function gather(clusterId, kind, ns, name) {
  const object = await resources.getObject(clusterId, kind, ns, name);
  const events = await resources.eventsFor(clusterId, kind, ns, name).catch(() => []);
  const parts = [];

  parts.push(`## ${object.kind} ${ns ? `${ns}/` : ''}${name}\n${yaml.stringify({ spec: object.spec, status: object.status }, { lineWidth: 0 })}`);
  parts.push(`## Recent events\n${events.slice(0, 20).map((e) => `${e.last} ${e.type} ${e.reason} (x${e.count}): ${e.message}`).join('\n') || '(none)'}`);

  if (kind === 'pods') {
    const statuses = object.status.containerStatuses || [];
    const interesting = statuses.filter((c) => !c.ready || c.restartCount > 0).map((c) => c.name);
    const targets = (interesting.length ? interesting : (object.spec.containers || []).map((c) => c.name)).slice(0, 3);
    for (const c of targets) {
      parts.push(`## Logs: container ${c} (current)\n${await logsFor(clusterId, ns, name, c)}`);
      const st = statuses.find((s) => s.name === c);
      if (st && st.restartCount > 0) parts.push(`## Logs: container ${c} (previous run)\n${await logsFor(clusterId, ns, name, c, { previous: 'true' })}`);
    }
  }

  if (['deployments', 'statefulsets', 'daemonsets'].includes(kind) && object.spec.selector && object.spec.selector.matchLabels) {
    const selector = Object.entries(object.spec.selector.matchLabels).map(([k, v]) => `${k}=${v}`).join(',');
    const pods = (await k8s.get(clusterId, `/api/v1/namespaces/${ns}/pods`, { labelSelector: selector })).items;
    parts.push(`## Pods\n${pods.map((p) => `${p.metadata.name}: ${podStatus(p)}, restarts=${(p.status.containerStatuses || []).reduce((n, c) => n + c.restartCount, 0)}, node=${p.spec.nodeName || '-'}`).join('\n') || '(none)'}`);
    const bad = pods.find((p) => podStatus(p) !== 'Running') || pods[0];
    if (bad) {
      const c = bad.spec.containers[0].name;
      parts.push(`## Logs: ${bad.metadata.name}/${c}\n${await logsFor(clusterId, ns, bad.metadata.name, c)}`);
    }
  }

  return redact(parts.join('\n\n')).slice(0, MAX_CONTEXT_CHARS);
}

async function callModel(userContent) {
  const ai = cfg.ai;
  if (ai.provider === 'azure-openai') {
    const headers = { 'content-type': 'application/json' };
    if (ai.apiKey) headers['api-key'] = ai.apiKey;
    else headers.authorization = `Bearer ${await getToken('https://cognitiveservices.azure.com/.default')}`;
    const res = await fetch(`${ai.endpoint}/openai/deployments/${ai.deployment}/chat/completions?api-version=${ai.apiVersion}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ messages: [{ role: 'system', content: SYSTEM_PROMPT }, { role: 'user', content: userContent }], temperature: 0.2, max_tokens: 1200 }),
    });
    if (!res.ok) throw k8s.httpError(502, `Azure OpenAI returned ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const data = await res.json();
    return { answer: data.choices[0].message.content, model: ai.deployment };
  }
  if (ai.provider === 'anthropic') {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': ai.apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: ai.model, max_tokens: 1200, system: SYSTEM_PROMPT, messages: [{ role: 'user', content: userContent }] }),
    });
    if (!res.ok) throw k8s.httpError(502, `Anthropic API returned ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const data = await res.json();
    return { answer: data.content.filter((b) => b.type === 'text').map((b) => b.text).join('\n'), model: ai.model };
  }
  throw k8s.httpError(501, 'AI diagnosis is not configured on this deployment.');
}

async function diagnose(clusterId, kind, ns, name) {
  const context = await gather(clusterId, kind, ns, name);
  const result = await callModel(`Diagnose this resource.\n\n${context}`);
  return { ...result, provider: cfg.ai.provider, contextChars: context.length };
}

module.exports = { diagnose };
