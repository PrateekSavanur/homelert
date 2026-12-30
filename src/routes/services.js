import { randomUUID } from 'crypto';
import db from '../db/index.js';
import { k8sConfigured, k8sFetch } from '../k8s.js';
import { sendTelegramAlert } from '../notifiers/telegram.js';
import { KINDS, excludedNamespaces, latestLogs, listServices, logsBetween, saveLogs } from '../workloads.js';

const NAME_REGEX = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/;
const SAVE_LOGS_TIMEOUT_MS = 8000;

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

  const fail = (request, reply, err) => {
    request.log.error(err);
    return reply.code(err.statusCode === 404 ? 404 : 502).send({ error: err.message });
  };

  fastify.get('/', async (request, reply) => {
    try {
      return (await listServices())
        .filter(s => !excludedNamespaces.has(s.namespace))
        .sort((a, b) =>
          (a.state === 'running') - (b.state === 'running') ||
          a.namespace.localeCompare(b.namespace) ||
          a.name.localeCompare(b.name));
    } catch (err) {
      return fail(request, reply, err);
    }
  });

  // ?from=&to= (ISO times): that period, including saved logs. ?previous=1: the run before the
  // last crash. Neither: the latest lines. ?search= keeps only matching lines.
  fastify.get('/:kind/:namespace/:name/logs', async (request, reply) => {
    const denied = checkService(request.params);
    if (denied) return reply.code(denied.code).send({ error: denied.error });

    const search = String(request.query.search || '');
    try {
      if (request.query.from === undefined) {
        return await latestLogs(request.params, { previous: request.query.previous === '1', search });
      }
      const from = Date.parse(request.query.from);
      const to = request.query.to === undefined ? Date.now() : Date.parse(request.query.to);
      if (!(from < to)) return reply.code(400).send({ error: 'The start must be before the end' });
      return await logsBetween(request.params, { from, to, search });
    } catch (err) {
      return fail(request, reply, err);
    }
  });

  // Same as `kubectl rollout restart`, so each workload's own update strategy is respected
  fastify.post('/:kind/:namespace/:name/restart', async (request, reply) => {
    // Block other websites from triggering restarts through the user's browser: a custom
    // header forces a CORS preflight, which this server never approves.
    if (request.headers['x-homelert'] !== '1') {
      return reply.code(403).send({ error: 'Missing X-Homelert: 1 header' });
    }

    const denied = checkService(request.params);
    if (denied) return reply.code(denied.code).send({ error: denied.error });
    const { kind, namespace, name } = request.params;

    // The restart deletes the logs, so save them first, but never let that block the restart
    await Promise.race([
      saveLogs(request.params, 'restart').catch(err => request.log.warn(err, 'Could not save logs')),
      new Promise(resolve => setTimeout(resolve, SAVE_LOGS_TIMEOUT_MS))
    ]);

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
      return fail(request, reply, err);
    }

    reportRestart(request.params);
    request.log.info({ kind, namespace, name }, 'Service restart requested');
    return reply.code(202).send({ ok: true });
  });
}
