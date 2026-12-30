import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.DB_PATH = ':memory:';
const { nextOutage } = await import('../src/agents/services.js');
const { mergeLines, toService } = await import('../src/workloads.js');
const { alertTarget } = await import('../src/rules/engine.js');

const MIN = 60000;

// Feeds one health check per minute; each check is [healthy, silenced]
function simulate(checks) {
  let outage = null;
  const announced = [];
  checks.forEach(([healthy, silenced], minute) => {
    const next = nextOutage(outage, healthy, minute * MIN, silenced);
    outage = next.outage;
    if (next.announce) announced.push(`${minute}:${next.announce}`);
  });
  return announced;
}
const up = [true, false], down = [false, false], upQuiet = [true, true], downQuiet = [false, true];

test('a short restart is not announced', () => {
  assert.deepEqual(simulate([up, down, up, up, up]), []);
});

test('an outage is announced once, then its recovery', () => {
  assert.deepEqual(simulate([down, down, down, down, up, up, up]), ['2:down', '5:recovered']);
});

test('a crash loop is one outage', () => {
  assert.deepEqual(simulate([down, down, down, up, down, up, down, up, up]), ['2:down', '8:recovered']);
});

test('an outage during a silence window is announced afterwards if it continues', () => {
  assert.deepEqual(simulate([downQuiet, downQuiet, downQuiet, downQuiet, down]), ['4:down']);
  assert.deepEqual(simulate([downQuiet, downQuiet, downQuiet, upQuiet, upQuiet, up]), []);
});

test('a recovery during a silence window is announced afterwards', () => {
  assert.deepEqual(simulate([down, down, down, upQuiet, upQuiet, upQuiet, up]), ['2:down', '6:recovered']);
});

test('a service that was just restarted is restarting, not down', () => {
  const state = (secondsAgo, readyReplicas) => toService('deployments', {
    metadata: { name: 'a', namespace: 'n', generation: 1 },
    spec: { replicas: 1, template: { metadata: { annotations: {
      'kubectl.kubernetes.io/restartedAt': new Date(Date.now() - secondsAgo * 1000).toISOString()
    } } } },
    status: { observedGeneration: 1, updatedReplicas: 1, replicas: 1, readyReplicas }
  }).state;
  assert.equal(state(30, 0), 'restarting');
  assert.equal(state(30, 1), 'running');
  assert.equal(state(300, 0), 'down');
});

test('saved and live log lines merge without duplicates, in time order', () => {
  const a = { t: 1, text: 'a' }, b = { t: 2, text: 'b' }, c = { t: 3, text: 'c' };
  assert.deepEqual(mergeLines([b, c], [a, { ...b }, { t: null, text: 'notice' }]), [a, b, c]);
});

test('repeat alerts are limited per target, not per source', () => {
  const event = metadata => ({ title: 'x', metadata });
  assert.notEqual(alertTarget(event({ url: 'https://a' })), alertTarget(event({ url: 'https://b' })));
  assert.equal(alertTarget(event({ namespace: 'n', name: 'p' })), 'n/p');
  assert.equal(alertTarget(event({})), 'x');
});
