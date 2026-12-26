import assert from 'node:assert/strict';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createAgentHealthTracker } from '../lib/health.ts';
import { ownedTempDir } from '../../../scripts/test/helpers/temp-dir.ts';

test('createAgentHealthTracker alerts immediately on critical faults, debounces transient warnings, persists health.json, and recovers', () => {
  const dir = ownedTempDir('tendril-health-');
  const healthFile = join(dir, 'health.json');
  let clock = 5_000_000;
  const alerts: { severity?: string }[] = [];
  const recoveries: { page?: string | null }[] = [];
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
      onAlert: (r) => alerts.push(r),
      onRecovered: (n) => recoveries.push(n),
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

test('hub health and another page\'s recovery do not clear a fault on a page', () => {
  const recovered: { page?: string | null }[] = [];
  const tracker = createAgentHealthTracker({
    threshold: 1,
    healthyToRecover: 2,
    onAlert() {},
    onRecovered: (notice) => recovered.push(notice),
  });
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
    assert.deepEqual(recovered.map((notice: { page?: string | null }) => notice.page), ['page-b']);
  } finally {
    tracker.stop();
  }
});
