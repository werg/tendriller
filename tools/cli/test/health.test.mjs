import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { classifyAgentReport, createAgentHealthTracker, peerLinkReporter } from '../lib/health.mjs';
import { ownedTempDir } from '../../../scripts/test/helpers/temp-dir.mjs';

/** A report's severity, undefined for a healthy one. @param {Parameters<typeof classifyAgentReport>[0]} report */
const severity = report => /** @type {{ severity?: string }} */ (classifyAgentReport(report)).severity;

test('classifyAgentReport detects critical and warning faults across hub, grants, admission, pages, and peer links', () => {
  assert.equal(severity({ state: 'agent_revoked', next: 'reenroll' }), 'critical');
  assert.equal(severity({ page: 'p1', slug: 'notes', state: 'page_failed', code: 'corrupt', message: 'boom' }), 'critical');
  assert.equal(severity({ page: 'p1', slug: 'notes', state: 'session_ended', code: 'crash' }), 'critical');
  assert.equal(severity({ broadcast_rejected: { reason: 'bad_sig' } }), 'critical');
  assert.equal(severity({ state: 'grants_unavailable', code: 'page_unavailable' }), 'warn');
  assert.equal(severity({ page: 'p1', slug: 'notes', error: 'host_unreachable' }), 'warn');
  assert.equal(classifyAgentReport({ page: 'p1', slug: 'notes', peerLinks: { direct: 0, neighbours: 0, groups: 0, requested: 0 } }), null);
  assert.equal(classifyAgentReport({ page: 'p1', slug: 'recovery', state: 'awaiting_owner_init', code: 'PAGE_LOG_MISSING' }), null);
  assert.equal(classifyAgentReport({ page: 'p1', slug: 'recovery', state: 'awaiting_initialization' }), null);
  assert.equal(severity({ hub: 'reconnecting', retryInMs: 16000 }), 'warn');
  assert.equal(classifyAgentReport({ hub: 'reconnecting', retryInMs: 1000 }), null);
  assert.deepEqual(classifyAgentReport({ hub: 'connected' }), { kind: 'healthy', source: 'hub', page: null });
});

test('createAgentHealthTracker alerts immediately on critical faults, debounces transient warnings, persists health.json, and recovers', () => {
  const dir = ownedTempDir('tendril-health-');
  const healthFile = join(dir, 'health.json');
  let clock = 5_000_000;
  const alerts = [];
  const recoveries = [];
  try {
    const tracker = createAgentHealthTracker({
      label: '@atlas',
      workspaceRoot: dir,
      healthFilePath: healthFile,
      threshold: 3,
      windowMs: 60_000,
      cooldownMs: 300_000,
      healthyToRecover: 2,
      now: () => clock,
      onAlert: r => alerts.push(r),
      onRecovered: n => recoveries.push(n),
    });

    assert.equal(JSON.parse(readFileSync(healthFile, 'utf8')).state, 'healthy');

    // 1. Two transient warnings do not alert.
    tracker.observe({ page: 'p1', slug: 'notes', admission: 'error', error: 'host_unreachable' });
    clock += 1000;
    tracker.observe({ state: 'grants_unavailable', code: 'page_unavailable' });
    assert.equal(alerts.length, 0);

    // 2. Third warning crosses threshold -> alerts and writes degraded health.json.
    clock += 1000;
    tracker.observe({ page: 'p1', slug: 'notes', admission: 'error', error: 'host_unreachable' });
    assert.equal(alerts.length, 1);
    assert.equal(tracker.alerting, true);
    const degraded = JSON.parse(readFileSync(healthFile, 'utf8'));
    assert.equal(degraded.state, 'degraded');
    assert.match(degraded.activeAlert.summary, /admission:host_unreachable/);

    // 3. Recovery clears alert and writes healthy health.json.
    clock += 5000;
    tracker.observe({ hub: 'connected' });
    tracker.observe({ page: 'p1', slug: 'notes', state: 'running' });
    tracker.observe({ page: 'p1', slug: 'notes', state: 'running' });
    assert.equal(recoveries.length, 0, 'the workspace also needs its own recovery evidence');
    tracker.observe({ hub: 'connected' });
    assert.equal(recoveries.length, 1);
    assert.equal(tracker.alerting, false);
    assert.equal(JSON.parse(readFileSync(healthFile, 'utf8')).state, 'healthy');

    // 4. Critical fault alerts immediately on occurrence #1.
    clock += 5000;
    tracker.observe({ page: 'p1', slug: 'notes', state: 'page_failed', code: 'db_error', message: 'no such table' });
    assert.equal(alerts.length, 2);
    assert.equal(alerts[1].severity, 'critical');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('direct peer links are reported as counts when they change, and never as a fault', () => {
  const notices = [];
  const report = peerLinkReporter(value => notices.push(value));
  const link = (n, ...reasons) => ({ peer: String(n), since: 0, reasons, facts: {} });
  report([link(1, 'neighbour')]);
  report([link(1, 'neighbour')]);
  report([link(1, 'neighbour', 'group:window:7'), link(2, 'requested')]);
  report([]);
  assert.deepEqual(notices, [
    { peerLinks: { direct: 1, neighbours: 1, groups: 0, requested: 0 } },
    { peerLinks: { direct: 2, neighbours: 1, groups: 1, requested: 1 } },
    { peerLinks: { direct: 0, neighbours: 0, groups: 0, requested: 0 } },
  ]);
  for (const notice of notices) assert.equal(classifyAgentReport({ ...notice, slug: 'call' }), null);
});

test('hub health and another page\'s recovery do not clear a fault on a page', () => {
  const recovered = [];
  const tracker = createAgentHealthTracker({ threshold: 1, healthyToRecover: 2,
    onAlert() {}, onRecovered: notice => recovered.push(notice) });
  try {
    tracker.observe({ slug: 'page-b', admission: 'error', error: 'host_unreachable' });
    tracker.observe({ slug: 'page-a', state: 'running' });
    tracker.observe({ slug: 'page-a', state: 'running' });
    tracker.observe({ hub: 'connected' });
    assert.equal(tracker.alerting, true, 'page A and the hub cannot recover page B');
    assert.deepEqual(recovered, []);
    tracker.observe({ slug: 'page-b', state: 'running' });
    assert.equal(tracker.alerting, true, 'page B still needs a second healthy observation');
    tracker.observe({ slug: 'page-b', state: 'running' });
    assert.equal(tracker.alerting, false);
    assert.deepEqual(recovered.map(notice => notice.page), ['page-b']);
  } finally { tracker.stop(); }
});

test('createAgentHealthTracker refreshes health.json updatedAt on healthy heartbeats after 60s', () => {
  const dir = ownedTempDir('tendril-health-hb-');
  const healthFile = join(dir, 'health.json');
  let clock = 1_700_000_000_000;
  const tracker = createAgentHealthTracker({ healthFilePath: healthFile, now: () => clock });
  try {
    const initial = JSON.parse(readFileSync(healthFile, 'utf8')).updatedAt;
    clock += 10_000;
    tracker.observe({ hub: 'connected' });
    assert.equal(JSON.parse(readFileSync(healthFile, 'utf8')).updatedAt, initial, 'debounced under 60s');
    clock += 60_000;
    tracker.observe({ hub: 'connected' });
    assert.notEqual(JSON.parse(readFileSync(healthFile, 'utf8')).updatedAt, initial, 'refreshed after 60s');
  } finally {
    tracker.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

