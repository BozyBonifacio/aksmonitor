'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { qty, fmtCpu, fmtBytes, podStatus, isHealthyPod, redact, sanitizeObject, imageDigest, registryOf } = require('../src/util');

test('qty parses Kubernetes quantities', () => {
  assert.equal(qty('250m'), 0.25);
  assert.equal(qty('2'), 2);
  assert.equal(qty('128Mi'), 128 * 1024 * 1024);
  assert.equal(qty('1Gi'), 1024 ** 3);
  assert.equal(qty(undefined), 0);
});

test('formatters', () => {
  assert.equal(fmtCpu(0.25), '250m');
  assert.equal(fmtBytes(128 * 1024 * 1024), '128Mi');
});

test('podStatus surfaces waiting reasons like kubectl', () => {
  const crash = { metadata: {}, spec: { containers: [{}] }, status: { phase: 'Running', containerStatuses: [{ ready: false, restartCount: 5, state: { waiting: { reason: 'CrashLoopBackOff' } } }] } };
  assert.equal(podStatus(crash), 'CrashLoopBackOff');
  assert.equal(isHealthyPod(crash), false);
  const ok = { metadata: {}, spec: { containers: [{}] }, status: { phase: 'Running', containerStatuses: [{ ready: true, restartCount: 0, state: { running: {} } }] } };
  assert.equal(podStatus(ok), 'Running');
  assert.equal(isHealthyPod(ok), true);
  assert.equal(podStatus({ metadata: { deletionTimestamp: 'x' }, status: {} }), 'Terminating');
});

test('redact removes credentials from free text', () => {
  const text = 'Authorization: Bearer abcdefghijklmnop1234 password=hunter2 Server=x;AccountKey=abc123==;';
  const out = redact(text);
  assert.ok(!out.includes('abcdefghijklmnop1234'));
  assert.ok(!out.includes('hunter2'));
  assert.ok(!out.includes('abc123'));
});

test('sanitizeObject hides secret values, managedFields and secret-looking env vars', () => {
  const secret = sanitizeObject({ kind: 'Secret', metadata: { managedFields: [1], annotations: { 'kubectl.kubernetes.io/last-applied-configuration': '{}' } }, data: { password: 'aHVudGVyMg==' } });
  assert.equal(secret.metadata.managedFields, undefined);
  assert.equal(secret.metadata.annotations, undefined);
  assert.match(secret.data.password, /redacted/);
  const pod = sanitizeObject({ kind: 'Pod', spec: { containers: [{ env: [{ name: 'DB_PASSWORD', value: 'x' }, { name: 'MODE', value: 'prod' }] }] } });
  assert.equal(pod.spec.containers[0].env[0].value, '<redacted>');
  assert.equal(pod.spec.containers[0].env[1].value, 'prod');
});

test('imageDigest and registryOf read container image references', () => {
  const d = `sha256:${'a'.repeat(64)}`;
  assert.equal(imageDigest(`acrpreview.azurecr.io/team/api@${d}`), d);
  assert.equal(imageDigest(`docker-pullable://nginx@${d.toUpperCase()}`), d);
  assert.equal(imageDigest(`sha256:${'b'.repeat(64)}`), null); // local image id, not a manifest digest
  assert.equal(imageDigest(undefined), null);
  assert.equal(registryOf('acrpreview.azurecr.io/team/api:1.2'), 'acrpreview.azurecr.io');
  assert.equal(registryOf('mcr.microsoft.com/oss/kubernetes/coredns:v1.11'), 'mcr.microsoft.com');
  assert.equal(registryOf('nginx:1.27'), 'docker.io');
  assert.equal(registryOf('bitnami/redis:7'), 'docker.io');
  assert.equal(registryOf('localhost:5000/app'), 'localhost:5000');
});
