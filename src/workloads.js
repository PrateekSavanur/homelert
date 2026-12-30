import db from './db/index.js';
import { k8sFetch } from './k8s.js';

export const KINDS = ['deployments', 'statefulsets'];

// After a restart, "not ready" is expected for this long: apps may take 30 s to stop, then start
const RESTART_GRACE_MS = 2 * 60 * 1000;

const TAIL_LINES = 200;
const SAVED_TAIL_LINES = 1000;
const MAX_LINES = 5000;
const MAX_LINE_LENGTH = 2000;
const MAX_PODS = 5;
const SAVED_LOG_DAYS = 30;
const SAVED_LOGS_PER_CONTAINER = 20;

// Cluster plumbing: monitored, but its logs and restarts are not available in the dashboard
export const excludedNamespaces = new Set(
  (process.env.RESTART_EXCLUDE_NAMESPACES ?? 'kube-system,metallb-system,cert-manager,traefik,argocd')
    .split(',').map(s => s.trim()).filter(Boolean)
);

export function toService(kind, { metadata, spec, status = {} }) {
  const desired = spec.replicas ?? 1;
  const ready = status.readyReplicas || 0;
  const rollingOut =
    (status.observedGeneration || 0) < metadata.generation ||
    (status.updatedReplicas || 0) < desired ||
    (status.replicas || 0) > desired;

  const restartedAt = spec.template.metadata?.annotations?.['kubectl.kubernetes.io/restartedAt'];

  const justRestarted = ready < desired && Date.now() - Date.parse(restartedAt) < RESTART_GRACE_MS;

  let state = 'running';
  if (desired === 0) state = 'stopped';
  else if (rollingOut || justRestarted) state = 'restarting';
  else if (ready < desired) state = 'down';

  return {
    kind,
    namespace: metadata.namespace,
    name: metadata.name,
    desired,
    ready,
    state,
    justRestarted,
    restartedAt: Number.isNaN(Date.parse(restartedAt)) ? null : restartedAt
  };
}

export async function listServices() {
  const lists = await Promise.all(KINDS.map(async kind => {
    const { items } = await k8sFetch(`/apis/apps/v1/${kind}`);
    return items.map(item => toService(kind, item));
  }));
  return lists.flat();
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

// Newest first
async function listPods({ kind, namespace, name }) {
  const { spec } = await k8sFetch(`/apis/apps/v1/namespaces/${namespace}/${kind}/${name}`);
  const selector = encodeURIComponent(toLabelSelector(spec.selector));
  const { items } = await k8sFetch(`/api/v1/namespaces/${namespace}/pods?labelSelector=${selector}`);
  return items
    .sort((a, b) => b.metadata.creationTimestamp.localeCompare(a.metadata.creationTimestamp))
    .slice(0, MAX_PODS);
}

// Short reason why a service is not ready, for the alert text
export async function describeProblem(service) {
  const pods = await listPods(service);
  if (!pods.length) return 'No pods exist';

  for (const pod of pods) {
    const statuses = [...(pod.status.initContainerStatuses || []), ...(pod.status.containerStatuses || [])];
    for (const { state = {}, lastState = {} } of statuses) {
      const exit = state.terminated || lastState.terminated;
      const exited = exit?.exitCode ? `last exit: ${exit.reason}, code ${exit.exitCode}` : '';
      const waiting = state.waiting?.reason;
      if (waiting && !['ContainerCreating', 'PodInitializing'].includes(waiting)) {
        return [waiting, exited].filter(Boolean).join(', ');
      }
      if (exited) return exited;
    }
    const unscheduled = pod.status.conditions?.find(c => c.type === 'PodScheduled' && c.status === 'False');
    if (unscheduled) return `Cannot be scheduled: ${(unscheduled.message || unscheduled.reason).slice(0, 200)}`;
  }
  return 'Pod is not ready';
}

// ─── Logs ──────────────────────────────────────────────────────────────────────
// A log line is { t, text }: t in ms, or null for a line without a timestamp.

function parseLine(raw) {
  const space = raw.indexOf(' ');
  const t = Date.parse(space === -1 ? raw : raw.slice(0, space));
  if (Number.isNaN(t)) return { t: null, text: raw.slice(0, MAX_LINE_LENGTH) };
  return { t, text: space === -1 ? '' : raw.slice(space + 1, space + 1 + MAX_LINE_LENGTH) };
}

// Streams the log so that a long period never has to fit in memory; keeps the newest lines
async function readLog(namespace, { pod, container }, { tail, from, to, previous = false, search }) {
  const query = new URLSearchParams({ container, timestamps: 'true', previous });
  if (tail) query.set('tailLines', tail);
  if (from) query.set('sinceTime', new Date(from).toISOString());

  const res = await k8sFetch(`/api/v1/namespaces/${namespace}/pods/${pod}/log?${query}`, { raw: true, timeout: 20000 });
  const needle = search?.toLowerCase();
  const decoder = new TextDecoder();
  let lines = [];
  let rest = '';
  let truncated = false;

  const add = raw => {
    const line = parseLine(raw);
    if (needle && !line.text.toLowerCase().includes(needle)) return;
    lines.push(line);
    if (lines.length >= MAX_LINES * 2) {
      lines = lines.slice(-MAX_LINES);
      truncated = true;
    }
  };

  reading: for await (const chunk of res.body) {
    const parts = (rest + decoder.decode(chunk, { stream: true })).split('\n');
    rest = parts.pop();
    for (const raw of parts) {
      if (to && parseLine(raw).t > to) { rest = ''; break reading; }
      add(raw);
    }
  }
  if (rest && !(to && parseLine(rest).t > to)) add(rest);

  if (lines.length > MAX_LINES) truncated = true;
  return { lines: lines.slice(-MAX_LINES), truncated };
}

function containersOf(pods) {
  return pods.flatMap(pod => pod.spec.containers.map(({ name: container }) => ({
    pod: pod.metadata.name,
    container,
    restarted: Boolean(pod.status.containerStatuses?.some(s => s.name === container && s.restartCount > 0))
  })));
}

export function mergeLines(...lists) {
  const seen = new Set();
  return lists.flat()
    .filter(({ t, text }) => {
      const key = `${t} ${text}`;
      return t !== null && !seen.has(key) && seen.add(key);
    })
    .sort((a, b) => a.t - b.t);
}

export async function latestLogs(service, { previous, search }) {
  const targets = containersOf(await listPods(service)).filter(c => !previous || c.restarted);
  return Promise.all(targets.map(async ({ pod, container }) => {
    try {
      return { pod, container, ...await readLog(service.namespace, { pod, container }, { tail: TAIL_LINES, previous, search }) };
    } catch (err) {
      // e.g. the container has not started yet; the message says why
      return { pod, container, lines: [], error: err.message };
    }
  }));
}

// Everything between two times: running pods, their previous run, and logs saved earlier
export async function logsBetween(service, { from, to, search }) {
  const { kind, namespace, name } = service;
  const groups = new Map();
  const group = (pod, container) => {
    const key = `${pod}/${container}`;
    if (!groups.has(key)) groups.set(key, { pod, container, lines: [], truncated: false });
    return groups.get(key);
  };

  const needle = search?.toLowerCase();
  const saved = db.prepare(`
    SELECT pod, container, lines FROM saved_logs
    WHERE kind = ? AND namespace = ? AND name = ? AND last_time >= ? AND first_time <= ?
  `).all(kind, namespace, name, from, to);
  for (const row of saved) {
    const target = group(row.pod, row.container);
    target.saved = true;
    target.lines.push(...JSON.parse(row.lines).filter(({ t, text }) =>
      t >= from && t <= to && (!needle || text.toLowerCase().includes(needle))));
  }

  await Promise.all(containersOf(await listPods(service)).map(async ({ pod, container, restarted }) => {
    const target = group(pod, container);
    target.saved = false;
    const runs = restarted ? [true, false] : [false];
    const results = await Promise.allSettled(runs.map(previous =>
      readLog(namespace, { pod, container }, { from, to, previous, search })));
    for (const result of results) {
      if (result.status === 'fulfilled') {
        target.lines.push(...result.value.lines);
        target.truncated ||= result.value.truncated;
      }
    }
    const current = results.at(-1);
    if (current.status === 'rejected') target.error = current.reason.message;
  }));

  return [...groups.values()].map(g => {
    const lines = mergeLines(g.lines);
    return { ...g, lines: lines.slice(-MAX_LINES), truncated: g.truncated || lines.length > MAX_LINES };
  }).filter(g => g.lines.length || g.error);
}

// Kubernetes deletes a pod's logs with the pod, so keep a copy before that happens
export async function saveLogs(service, reason) {
  const { kind, namespace, name } = service;
  const insert = db.prepare(`
    INSERT INTO saved_logs (kind, namespace, name, pod, container, reason, first_time, last_time, lines, saved_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const prune = db.prepare(`
    DELETE FROM saved_logs WHERE kind = ? AND namespace = ? AND name = ? AND container = ? AND id NOT IN (
      SELECT id FROM saved_logs WHERE kind = ? AND namespace = ? AND name = ? AND container = ?
      ORDER BY id DESC LIMIT ${SAVED_LOGS_PER_CONTAINER})
  `);

  await Promise.all(containersOf(await listPods(service)).map(async ({ pod, container, restarted }) => {
    const runs = restarted ? [true, false] : [false];
    const results = await Promise.allSettled(runs.map(previous =>
      readLog(namespace, { pod, container }, { tail: SAVED_TAIL_LINES, previous })));
    const lines = mergeLines(...results.filter(r => r.status === 'fulfilled').map(r => r.value.lines));
    if (!lines.length) return;

    insert.run(kind, namespace, name, pod, container, reason,
      lines[0].t, lines.at(-1).t, JSON.stringify(lines), Date.now());
    prune.run(kind, namespace, name, container, kind, namespace, name, container);
  }));

  db.prepare('DELETE FROM saved_logs WHERE saved_at < ?').run(Date.now() - SAVED_LOG_DAYS * 24 * 60 * 60 * 1000);
}
