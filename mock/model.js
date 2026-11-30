'use strict';
// Stand-in for the AI model in the mock console (see run.js). It receives the request the console
// sends to the Anthropic Messages API, holding the read-only snapshot src/ai.js gathered and
// redacted, and answers from a few rules about what that snapshot shows. The evidence it quotes is
// copied from the snapshot, so redacted values appear as <redacted>. It never calls a real model.

const prompts = []; // the last few snapshots received, so the test can check what would have left the app

function diagnose(snapshot) {
  const [, kind = 'resource', ns = '', name = ''] = /^## (\S+) (?:(\S+)\/)?(\S+)$/m.exec(snapshot) || [];
  const lines = snapshot.split('\n');
  const find = (re) => { const l = lines.find((x) => re.test(x)); return l && l.trim().replace(/^- /, '').slice(0, 220); };
  const findLast = (re) => { const l = [...lines].reverse().find((x) => re.test(x)); return l && l.trim().slice(0, 220); };
  const evidence = (...found) => found.filter(Boolean).map((l) => `- \`${l.replace(/`/g, "'")}\``).join('\n');
  const sh = (...cmds) => `\`\`\`bash\n${cmds.join('\n')}\n\`\`\``;
  const n = ns ? `-n ${ns} ` : '';
  const target = `${kind.toLowerCase()}/${name}`;
  // For a pod, its Deployment is the name without the ReplicaSet hash and pod suffix.
  const owner = kind === 'Pod' ? name.replace(/-[a-z0-9]{8,10}-[a-z0-9]{5}$/, '') : name;
  const answer = (what, found, fixes) => `## What is wrong\n${what}\n\n## Evidence\n${found || '- (nothing specific in the snapshot)'}\n\n## Most likely fixes\n${fixes}`;

  if (/password authentication failed/.test(snapshot)) {
    const secret = (/secretKeyRef:\s*\n\s*key: \S+\n\s*name: (\S+)/.exec(snapshot) || /secretKeyRef:\s*\n\s*name: (\S+)/.exec(snapshot) || [])[1] || 'the database credentials secret';
    return answer(
      `\`${name}\` cannot log in to PostgreSQL. Every start fails with SQLSTATE 28P01 (password authentication failed for user "payments"), the process exits, and Kubernetes restarts it with growing back-off (CrashLoopBackOff). The network path works: the database answered and rejected the password.`,
      evidence(find(/password authentication failed/), find(/connecting to database/), find(/CrashLoopBackOff|BackoffLimitExceeded/)),
      `1. The password in \`${secret}\` no longer matches the role in Postgres. If the secret was rotated recently, set the same password on the role (or roll the secret back), then restart the workload. Older pods that are still running may only be working because their connections were opened before the change.\n${sh(`kubectl ${n}get secret ${secret} -o jsonpath='{.metadata.managedFields[*].time}'`, `kubectl ${n}rollout restart deployment/${owner}`)}\n2. If the secret is right, check that the role exists and is allowed to log in (\`\\du\` in psql).\n3. Separately: the startup log prints the full connection string, password included. This console removed it before sending the snapshot, but the value is in your log store. Stop logging the DSN and rotate the password.`,
    );
  }
  if (/OOMKilled/.test(snapshot)) {
    const restarts = (/restartCount: (\d+)/.exec(snapshot) || [])[1];
    const limit = (/limits:\s*\n\s*memory: (\S+)/.exec(snapshot) || [])[1] || 'its';
    return answer(
      `The container was killed by the kernel for exceeding its ${limit} memory limit (OOMKilled, exit code 137)${restarts ? ` and has restarted ${restarts} times` : ''}. It is running again, but memory grows steadily until it reaches the limit, so it will be killed again.`,
      evidence(find(/reason: OOMKilled/), find(/exitCode: 137/), find(/page cache max entries: unlimited/), findLast(/\[cache\] entries=/)),
      `1. The page cache has no size limit and grows with traffic. Set a maximum number of entries (or a byte budget) and evict.\n2. As a stopgap, raise the limit so the pod survives a busy period:\n${sh(`kubectl ${n}set resources deployment/${owner} --limits=memory=1Gi`)}\n3. Compare the memory of the replicas: if only one grows, uneven traffic (sticky sessions) is concentrating the cache on it.`,
    );
  }
  if (/ImagePullBackOff|ErrImagePull/.test(snapshot)) {
    const image = (/(?:Back-off pulling image|Failed to pull image) "([^"]+)"/.exec(snapshot) || /image: (\S+)/.exec(snapshot) || [])[1] || 'the image';
    const [repo, tag] = image.split(/:(?=[^:/]+$)/);
    const registry = repo.split('/')[0];
    return answer(
      `The node cannot pull \`${image}\`: the registry says the reference does not exist (\`not found\`), so the pod stays in ImagePullBackOff. ${kind === 'Deployment' ? 'The rollout has stalled: the new ReplicaSet never becomes ready, so the old pods keep serving.' : 'If this pod belongs to a rolling update, the old pods keep serving until this is fixed.'}`,
      evidence(find(/Failed to pull image/), find(/ImagePullBackOff/), find(/image: /)),
      `1. Check that the tag \`${tag}\` was pushed. It is usually a typo or a build that never published:\n${sh(`az acr repository show-tags -n ${registry.split('.')[0]} --repository ${repo.split('/').slice(1).join('/')} --orderby time_desc --top 5`)}\n2. Point the deployment at a tag that exists (in Git, if GitOps manages it), or roll back:\n${sh(`kubectl ${n}rollout undo deployment/${owner}`)}\n3. If the tag does exist, check that the cluster can pull from the registry: \`az aks check-acr --acr ${registry}\`.`,
    );
  }
  if (/FailedScheduling|Unschedulable|does not have a host assigned/.test(snapshot)) {
    const memory = (/requests:\s*\n(?:\s*cpu: \S+\n)?\s*memory: (\S+)/.exec(snapshot) || [])[1];
    return answer(
      `The scheduler cannot place the pod. ${memory ? `It requests ${memory} of memory and ` : ''}no node that accepts it has that much free; the system nodes only take critical add-ons${/unreachable/.test(snapshot) ? ', and one node is unreachable' : ''}.`,
      evidence(find(/nodes are available/), find(/memory: \d+Gi/)),
      `1. Check what the workload really needs and lower the request.\n2. If it needs that much, add a node pool with larger VMs and let it schedule there:\n${sh('az aks nodepool add -g <resource-group> --cluster-name <cluster> -n bigmem --node-vm-size Standard_E8ds_v5 --node-count 1')}\n3. Bring back the unreachable node, if there is one: it may have been the only one with room.`,
    );
  }
  if (/Kubelet stopped posting node status|Node is not ready|no route to host/.test(snapshot)) {
    return answer(
      kind === 'Node'
        ? `\`${name}\` stopped reporting to the control plane. Its conditions are Unknown and it carries the \`node.kubernetes.io/unreachable\` taint, so nothing new is scheduled there and its pods are marked not ready.`
        : `The pod runs on a node that stopped reporting to the control plane, so it is marked not ready and its logs cannot be read (the API server cannot reach the kubelet). A DaemonSet pod there cannot be replaced until the node is back.`,
      evidence(find(/Kubelet stopped posting node status/), find(/Node is not ready|NodeNotReady/), find(/no route to host/)),
      `1. Check the VM behind the node in the scale set (it may be stopped, out of memory or disconnected):\n${sh('az vmss list-instances -g <node-resource-group> -n <scale-set> -o table')}\n2. Restart or reimage that instance. If it does not come back, cordon and drain it and let the pool replace it.\n3. Check whether other nodes in the pool show the same symptoms: then look at the subnet or network security rules instead.`,
    );
  }
  if (/BackoffLimitExceeded/.test(snapshot)) {
    return answer(
      `The Job failed: its pods exited with errors until it reached its backoff limit, so it will not retry. The next scheduled run will start a new Job.`,
      evidence(find(/BackoffLimitExceeded/), find(/failed: \d+/)),
      `1. Read the failed pods' logs for the actual error:\n${sh(`kubectl ${n}logs job/${name}`)}\n2. Fix the cause before the next scheduled run, or run it once by hand when ready:\n${sh(`kubectl ${n}create job --from=cronjob/<cronjob> ${name}-manual`)}`,
    );
  }
  if (/Readiness probe failed/.test(snapshot)) {
    return answer(
      `The container is running but its readiness probe returns HTTP 503, so the Service sends it no traffic. ${/no active copy/.test(snapshot) ? 'The logs say a search shard has no active copy, so the instance reports itself not ready.' : 'Something it depends on is not available yet.'}`,
      evidence(find(/Readiness probe failed/), find(/no active copy|503/)),
      `1. Look at what the readiness endpoint checks and why it fails (see the logs).\n2. If the instance is stuck, deleting the pod gives it a fresh start; the other replicas keep serving:\n${sh(`kubectl ${n}delete pod ${name}`)}`,
    );
  }
  if (/MinimumReplicasUnavailable|unavailableReplicas: [1-9]/.test(snapshot)) {
    return answer(
      `Not all replicas of \`${name}\` are ready. The snapshot has no events at this level; the reason is on the pods that are not ready.`,
      evidence(find(/unavailableReplicas/), find(/readyReplicas/)),
      `1. Open the pod that is not ready and run Diagnose on it.\n${sh(`kubectl ${n}get pods -l app=${name}`)}`,
    );
  }
  if (/ContainerCreating/.test(snapshot)) {
    return answer(`The pod is still starting. Its containers have not started yet.`, evidence(find(/ContainerCreating/)), '1. Check again in a minute. If it stays in this state, look at its events for volume or image problems.');
  }
  return answer(
    `Nothing in this snapshot points to a problem: \`${target}\` is running and ready, and there are no warning events.`,
    evidence(find(/phase: Running|status: "True"/), find(/readyReplicas: \d+/)),
    '1. No action needed. If users report a problem, check the services this one depends on.',
  );
}

/** A response in the shape of the Anthropic Messages API. */
function respond(body) {
  const snapshot = (body.messages || []).map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n');
  prompts.push(`${body.system || ''}\n${snapshot}`);
  if (prompts.length > 20) prompts.shift();
  const text = diagnose(snapshot);
  return {
    id: `msg_mock_${Date.now().toString(36)}`, type: 'message', role: 'assistant', model: body.model,
    content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null,
    usage: { input_tokens: Math.ceil(snapshot.length / 4), output_tokens: Math.ceil(text.length / 4) },
  };
}

module.exports = { respond, prompts };
