import db from '../db/index.js';
import { k8sConfigured } from '../k8s.js';
import { isInSilenceWindow } from '../rules/engine.js';
import { describeProblem, excludedNamespaces, listServices, saveLogs } from '../workloads.js';

const DOWN_MS = parseInt(process.env.SERVICE_DOWN_SECONDS || '120', 10) * 1000;
const RECOVERED_MS = parseInt(process.env.SERVICE_RECOVERED_SECONDS || '60', 10) * 1000;

/**
 * Next state of one service. `outage` is null while all is well.
 * A service counts as recovered only after staying healthy for a while, so a crash loop is one
 * outage and not a stream of messages. Nothing is announced while silenced: it waits, and is
 * sent afterwards if it still applies.
 * Returns { outage, announce }, where announce is 'down', 'recovered' or null.
 */
export function nextOutage(outage, healthy, now, silenced) {
  if (!healthy) {
    const current = { downSince: outage?.downSince ?? now, healthySince: null, announced: outage?.announced ?? false };
    if (current.announced || silenced || now - current.downSince < DOWN_MS) return { outage: current, announce: null };
    return { outage: { ...current, announced: true }, announce: 'down' };
  }

  if (!outage) return { outage: null, announce: null };
  const healthySince = outage.healthySince ?? now;
  if (now - healthySince < RECOVERED_MS || (outage.announced && silenced)) {
    return { outage: { ...outage, healthySince }, announce: null };
  }
  return { outage: null, announce: outage.announced ? 'recovered' : null };
}

// Stored in the database so that an outage survives a restart of Homelert itself
const loadOutages = () => new Map(
  db.prepare('SELECT * FROM outages').all().map(row => [row.service, {
    downSince: row.down_since, healthySince: row.healthy_since, announced: Boolean(row.announced)
  }]));

const saveOutages = db.transaction(outages => {
  db.prepare('DELETE FROM outages').run();
  const insert = db.prepare('INSERT INTO outages (service, down_since, healthy_since, announced) VALUES (?, ?, ?, ?)');
  for (const [service, o] of outages) insert.run(service, o.downSince, o.healthySince, o.announced ? 1 : 0);
});

function formatDuration(ms) {
  const minutes = Math.max(1, Math.round(ms / 60000));
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

// One message for everything that changed together, e.g. when a whole node fails
function buildPayload(state, changes) {
  const names = changes.map(c => c.service.name);
  const verb = state === 'down' ? 'down' : 'working again';
  const lines = changes.map(c => `${c.service.namespace}/${c.service.name}: ${c.detail}`);
  if (process.env.DASHBOARD_URL) lines.push(process.env.DASHBOARD_URL);
  return {
    state,
    services: changes.map(c => `${c.service.namespace}/${c.service.name}`),
    title: names.length === 1
      ? `${names[0]} is ${verb}`
      : `${names.length} services are ${verb}: ${names.slice(0, 5).join(', ')}${names.length > 5 ? '…' : ''}`,
    body: lines.join('\n'),
    severity: state === 'down' ? 'critical' : 'info'
  };
}

async function runServicesAgent(setStatus, ingestAgentEvent) {
  if (!k8sConfigured()) {
    setStatus('services', 'disabled', 'Kubernetes access is not configured');
    return;
  }

  try {
    const services = await listServices();
    const now = Date.now();
    const silenced = isInSilenceWindow();
    const before = loadOutages();
    const after = new Map(); // services that no longer exist drop out here
    const down = [];
    const recovered = [];

    for (const service of services) {
      const key = `${service.kind}/${service.namespace}/${service.name}`;
      const outage = before.get(key) ?? null;
      const { outage: next, announce } = nextOutage(outage, service.ready >= service.desired, now, silenced);
      if (next) after.set(key, next);
      if (announce === 'down') down.push({ service, outage: next });
      if (announce === 'recovered') recovered.push({ service, detail: `was down for ${formatDuration((outage.healthySince ?? now) - outage.downSince)}` });
    }

    await Promise.all(down.map(async change => {
      const { service, outage } = change;
      const reason = await describeProblem(service).catch(() => 'reason unknown');
      change.detail = `${reason} (${service.ready}/${service.desired} ready for ${formatDuration(now - outage.downSince)})`;
      if (!excludedNamespaces.has(service.namespace)) {
        await saveLogs(service, 'down').catch(err => console.error(`[services] Could not save logs of ${service.name}: ${err.message}`));
      }
    }));

    if (down.length) ingestAgentEvent('service', buildPayload('down', down));
    if (recovered.length) ingestAgentEvent('service', buildPayload('up', recovered));
    saveOutages(after);

    const unhealthy = services.filter(s => s.ready < s.desired).length;
    setStatus('services', unhealthy ? 'warning' : 'ok', `Checked ${services.length} service(s), ${unhealthy} not ready`);
  } catch (err) {
    setStatus('services', 'error', err.message);
  }
}

export function startServicesAgent(interval, setStatus, ingestAgentEvent) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    await runServicesAgent(setStatus, ingestAgentEvent);
    running = false;
  };
  setStatus('services', 'starting');
  run();
  setInterval(run, interval);
}
