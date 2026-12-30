import { randomUUID } from 'crypto';
import db from '../db/index.js';
import { k8sConfigured, k8sFetch } from '../k8s.js';
import { sendTelegramAlert } from '../notifiers/telegram.js';

const KINDS = ['deployments', 'statefulsets'];
const LOG_LINES = 200;
const MAX_LOG_PODS = 5;
const NAME_REGEX = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;

// Cluster plumbing: hidden from the list and refused by the restart endpoint
const excludedNamespaces = new Set(
  (process.env.RESTART_EXCLUDE_NAMESPACES ?? 'kube-system,metallb-system,cert-manager,traefik,argocd')
    .split(',').map(s => s.trim()).filter(Boolean)
);

function toService(kind, { metadata, spec, status = {} }) {
  const desired = spec.replicas ?? 1;
  const ready = status.readyReplicas || 0;
  const rollingOut =
    (status.observedGeneration || 0) < metadata.generation ||
    (status.updatedReplicas || 0) < desired ||
    (status.replicas || 0) > desired;

  const restartedAt = spec.template.metadata?.annotations?.['kubectl.kubernetes.io/restartedAt'];

  let state = 'running';
  if (desired === 0) state = 'stopped';
  else if (rollingOut) state = 'restarting';
  else if (ready < desired) state = 'down';

  return {
    kind,
    namespace: metadata.namespace,
    name: metadata.name,
    desired,
    ready,
    state,
    restartedAt: Number.isNaN(Date.parse(restartedAt)) ? null : restartedAt
  };
}

// Returns an error response body, or null if the service may be accessed
function checkService({ kind, namespace, name }) {
  if (!KINDS.includes(kind) || !NAME_REGEX.test(namespace) || !NAME_REGEX.test(name)) {
    return { code: 400, error: 'Invalid service' };
  }
  if (excludedNamespaces.has(namespace)) {
    return { code: 403, error: `Services in ${namespace} are not managed by Homelert` };
  }
  return null;
}

function toLabelSelector({ matchLabels = {}, matchExpressions = [] }) {
  return [
    ...Object.entries(matchLabels).map(([key, value]) => `${key}=${value}`),
    ...matchExpressions.map(({ key, operator, values = [] }) => ({
      In: `${key} in (${values.join(',')})`,
      NotIn: `${key} notin (${values.join(',')})`,
      Exists: key,
      DoesNotExist: `!${key}`
    })[operator])
  ].join(',');
}

// Record the restart and send it to Telegram. Bypasses the rules engine so that silence
// windows never hide it: someone asked for this restart just now.
function reportRestart({ kind, namespace, name }) {
  const event = {
    id: randomUUID(),
    title: `Restarting ${name}`,
    body: `Namespace: ${namespace} | Requested from the dashboard`,
    timestamp: Date.now()
  };
  db.prepare(`
    INSERT INTO events (id, source, title, body, severity, timestamp, raw_payload)
    VALUES (?, 'homelert', ?, ?, 'info', ?, ?)
  `).run(event.id, event.title, event.body, event.timestamp, JSON.stringify({ kind, namespace, name }));

  const alert = {
    source: 'homelert', rule_name: 'Service restart', severity: 'info',
    title: event.title, body: event.body, timestamp: event.timestamp
  };
  const { lastInsertRowid } = db.prepare(`
    INSERT INTO alerts (event_id, rule_name, severity, source, title, body, timestamp)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(event.id, alert.rule_name, alert.severity, alert.source, alert.title, alert.body, alert.timestamp);

  sendTelegramAlert({ ...alert, id: lastInsertRowid });
}

export default async function serviceRoutes(fastify) {
  fastify.addHook('onRequest', async (request, reply) => {
    if (!k8sConfigured()) {
      return reply.code(503).send({ error: 'Kubernetes access is not configured' });
    }
  });

  fastify.get('/', async (request, reply) => {
    try {
      const lists = await Promise.all(KINDS.map(async kind => {
        const { items } = await k8sFetch(`/apis/apps/v1/${kind}`);
        return items.map(item => toService(kind, item));
      }));
      return lists.flat()
        .filter(s => !excludedNamespaces.has(s.namespace))
        .sort((a, b) =>
          (a.state === 'running') - (b.state === 'running') ||
          a.namespace.localeCompare(b.namespace) ||
          a.name.localeCompare(b.name));
    } catch (err) {
      request.log.error(err);
      return reply.code(502).send({ error: err.message });
    }
  });

  // Latest log lines of every container; ?previous=1 returns the run before the last crash
  fastify.get('/:kind/:namespace/:name/logs', async (request, reply) => {
    const denied = checkService(request.params);
    if (denied) return reply.code(denied.code).send({ error: denied.error });

    const { kind, namespace, name } = request.params;
    const previous = request.query.previous === '1';

    try {
      const { spec } = await k8sFetch(`/apis/apps/v1/namespaces/${namespace}/${kind}/${name}`);
      const selector = encodeURIComponent(toLabelSelector(spec.selector));
      const { items: pods } = await k8sFetch(`/api/v1/namespaces/${namespace}/pods?labelSelector=${selector}`);
      pods.sort((a, b) => b.metadata.creationTimestamp.localeCompare(a.metadata.creationTimestamp));

      const targets = pods.slice(0, MAX_LOG_PODS).flatMap(pod => pod.spec.containers
        .filter(({ name: container }) => !previous ||
          pod.status.containerStatuses?.some(s => s.name === container && s.restartCount > 0))
        .map(({ name: container }) => ({ pod: pod.metadata.name, container })));

      return await Promise.all(targets.map(async target => {
        const query = new URLSearchParams({
          container: target.container, tailLines: LOG_LINES, timestamps: 'true', previous
        });
        try {
          const log = await k8sFetch(
            `/api/v1/namespaces/${namespace}/pods/${target.pod}/log?${query}`, { text: true });
          return { ...target, log };
        } catch (err) {
          // e.g. the container has not started yet; the message says why
          return { ...target, error: err.message };
        }
      }));
    } catch (err) {
      request.log.error(err);
      return reply.code(err.statusCode === 404 ? 404 : 502).send({ error: err.message });
    }
  });

  // Same as `kubectl rollout restart`, so each workload's own update strategy is respected
  fastify.post('/:kind/:namespace/:name/restart', async (request, reply) => {
    // Block other websites from triggering restarts through the user's browser: a custom header forces a CORS preflight, which this server never approves.
    if (request.headers['x-homelert'] !== '1') {
      return reply.code(403).send({ error: 'Missing X-Homelert: 1 header' });
    }

    const { kind, namespace, name } = request.params;
    const denied = checkService(request.params);
    if (denied) return reply.code(denied.code).send({ error: denied.error });

    try {
      await k8sFetch(`/apis/apps/v1/namespaces/${namespace}/${kind}/${name}`, {
        method: 'PATCH',
        contentType: 'application/strategic-merge-patch+json',
        body: {
          spec: { template: { metadata: { annotations: {
            'kubectl.kubernetes.io/restartedAt': new Date().toISOString()
          } } } }
        }
      });
    } catch (err) {
      request.log.error(err);
      return reply.code(err.statusCode === 404 ? 404 : 502).send({ error: err.message });
    }

    reportRestart(request.params);
    request.log.info({ kind, namespace, name }, 'Service restart requested');

    return reply.code(202).send({ ok: true });
  });
}
