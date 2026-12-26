import assert from 'node:assert/strict';
import test from 'node:test';
import { createHealthAlertMonitor, type AlertReport, type RecoveryNotice } from '../../docs/tutorial/shared/helpers/daemon-health.ts';

test('createHealthAlertMonitor ignores transient blips, alerts on sustained faults with cooldown, and reports recovery', () => {
  let clock = 1_000_000;
  const alerts: AlertReport[] = [];
  const recoveries: RecoveryNotice[] = [];
  const monitor = createHealthAlertMonitor({
    label: 'copy-editor',
    threshold: 3,
    windowMs: 60_000,
    cooldownMs: 300_000,
    healthyToRecover: 2,
    now: () => clock,
    onAlert: (r: AlertReport) => alerts.push(r),
    onRecovered: (n: RecoveryNotice) => recoveries.push(n),
  });

  // 2 transient blips do NOT trigger an alert.
  monitor.recordLine('{"page":"p1","slug":"copy-editor-v2","connection":"disconnected","error":"discovery:invitation_failed"}');
  clock += 1000;
  monitor.recordLine('{"page":"p1","slug":"copy-editor-v2","connection":"disconnected","error":"advertise:invalid_response"}');
  assert.equal(alerts.length, 0);

  // 3rd fault within window triggers exactly 1 alert.
  clock += 1000;
  monitor.recordLine('{"page":"p1","slug":"copy-editor-v2","connection":"disconnected","error":"discovery:invitation_failed"}');
  assert.equal(alerts.length, 1);
  assert.equal(monitor.alerting, true);
  assert.equal(alerts[0].totalFaults, 3);
  assert.deepEqual(alerts[0].pages, ['copy-editor-v2']);
  assert.match(alerts[0].summary, /discovery:invitation_failed \(×2\)/);

  // Additional faults with the same signature during cooldown are suppressed (no storm).
  clock += 5000;
  monitor.recordLine('{"page":"p1","slug":"copy-editor-v2","connection":"disconnected","error":"discovery:invitation_failed"}');
  assert.equal(alerts.length, 1);

  // Recovery after 2 healthy signals emits one recovery notice and re-arms alerting.
  clock += 10_000;
  monitor.recordLine('{"hub":"connected"}');
  assert.equal(recoveries.length, 0);
  clock += 1000;
  monitor.recordLine('{"page":"p1","slug":"copy-editor-v2","connection":"connected"}');
  assert.equal(recoveries.length, 0);
  monitor.recordLine('{"page":"p1","slug":"copy-editor-v2","connection":"connected"}');
  assert.equal(recoveries.length, 1);
  assert.equal(monitor.alerting, false);
  assert.match(recoveries[0].summary, /recovered/i);
});

test('createHealthAlertMonitor alerts immediately on unexpected exit and stays silent after graceful stop', () => {
  const alerts: AlertReport[] = [];
  const monitor = createHealthAlertMonitor({ label: 'copy-editor', onAlert: (r: AlertReport) => alerts.push(r) });
  monitor.reportExit(1, null);
  assert.equal(alerts.length, 1);
  assert.match(alerts[0].summary, /exited unexpectedly/);

  const graceful = createHealthAlertMonitor({ label: 'copy-editor', onAlert: (r: AlertReport) => alerts.push(r) });
  graceful.stop();
  graceful.reportExit(1, 'SIGTERM');
  assert.equal(alerts.length, 1);
});
