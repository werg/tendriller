import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { classifyAgentReport, createAgentHealthTracker, participationReporter } from '../lib/health.mjs';

test('classifyAgentReport detects critical and warning faults across hub, grants, admission, pages, and peer links', () => {
  assert.equal(classifyAgentReport({ state: 'agent_revoked', next: 'reenroll' }).severity, 'critical');
  assert.equal(classifyAgentReport({ page: 'p1', slug: 'notes', state: 'page_failed', code: 'corrupt', message: 'boom' }).severity, 'critical');
  assert.equal(classifyAgentReport({ page: 'p1', slug: 'notes', state: 'session_ended', code: 'crash' }).severity, 'critical');
  assert.equal(classifyAgentReport({ broadcast_rejected: { reason: 'bad_sig' } }).severity, 'critical');
  assert.equal(classifyAgentReport({ state: 'grants_unavailable', code: 'page_unavailable' }).severity, 'warn');
  assert.equal(classifyAgentReport({ page: 'p1', slug: 'notes', connection: 'disconnected', error: 'advertise:invalid_response' }).severity, 'warn');
  assert.equal(classifyAgentReport({ hub: 'reconnecting', retryInMs: 16000 }).severity, 'warn');
  assert.equal(classifyAgentReport({ hub: 'reconnecting', retryInMs: 1000 }), null);
  assert.deepEqual(classifyAgentReport({ hub: 'connected' }), { kind: 'healthy', source: 'hub', page: null });
});

test('createAgentHealthTracker alerts immediately on critical faults, debounces transient warnings, persists health.json, and recovers', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tendril-health-'));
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
    tracker.observe({ page: 'p1', slug: 'notes', connection: 'disconnected', error: 'discovery:invitation_failed' });
    clock += 1000;
    tracker.observe({ state: 'grants_unavailable', code: 'page_unavailable' });
    assert.equal(alerts.length, 0);

    // 2. Third warning crosses threshold -> alerts and writes degraded health.json.
    clock += 1000;
    tracker.observe({ page: 'p1', slug: 'notes', connection: 'disconnected', error: 'discovery:invitation_failed' });
    assert.equal(alerts.length, 1);
    assert.equal(tracker.alerting, true);
    const degraded = JSON.parse(readFileSync(healthFile, 'utf8'));
    assert.equal(degraded.state, 'degraded');
    assert.match(degraded.activeAlert.summary, /discovery:invitation_failed/);

    // 3. Recovery clears alert and writes healthy health.json.
    clock += 5000;
    tracker.observe({ hub: 'connected' });
    tracker.observe({ page: 'p1', slug: 'notes', connection: 'connected' });
    tracker.observe({ page: 'p1', slug: 'notes', connection: 'connected' });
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

test('trimmed host history is a page fault that says where older history comes from', () => {
  const fault = classifyAgentReport({ page: 'p1', slug: 'notes', canAuthor: true, database: 'ready',
    hostStorage: { state: 'trimmed', trimmed: 338, bytes: 16_700_000, maxBytes: 16_777_216, items: 1800, maxItems: 4096 } });
  assert.equal(fault.kind, 'fault');
  assert.equal(fault.severity, 'critical');
  assert.equal(fault.code, 'host_history_trimmed');
  assert.equal(fault.page, 'notes');
  assert.match(fault.message, /338 oldest/);
  assert.match(fault.message, /checkpoint/);
  // Without the extension, the same report is healthy-neutral as before.
  assert.equal(classifyAgentReport({ page: 'p1', slug: 'notes', canAuthor: true, database: 'ready' }), null);
});

test('classifyAgentReport reports host refusals for good and history the host cannot serve', () => {
  const refused = classifyAgentReport({ page: 'p1', slug: 'notes', canAuthor: true,
    hostRefused: { facts: 2, control: 0, mailbox: 2, codes: { auth: 2 } } });
  assert.equal(refused.kind, 'fault');
  assert.equal(refused.severity, 'warn');
  assert.equal(refused.code, 'host_refused:auth');
  assert.match(refused.message, /refused 2 updates/);
  const unavailable = classifyAgentReport({ page: 'p1', slug: 'notes',
    hostStorage: { state: 'unavailable', trimmed: 0, unavailable: 40, bytes: 0, maxBytes: 0, items: 0, maxItems: 0 } });
  assert.equal(unavailable.code, 'host_history_unavailable');
  assert.equal(unavailable.severity, 'warn');
  assert.match(unavailable.message, /40 older updates/);
});


test('agent logs an active relay only once for repeated direct rendezvous closes, without a health fault', () => {
  const notices = [];
  const report = participationReporter(value => notices.push(value), () => 1);
  const close = { stage: 'connect', code: 'connect:rendezvous_closed', count: 1, revision: 1 };
  report({ phase: 'connected', routes: ['relay'], faults: [close] });
  report({ phase: 'connected', routes: ['relay'], faults: [close] });
  report({ phase: 'connected', routes: ['relay'], faults: [{ ...close, count: 2, revision: 2 }] });
  assert.deepEqual(notices, [{
    at: '1970-01-01T00:00:00.001Z', connection: 'connected',
    routeNotice: { path: 'direct', reason: 'rendezvous_closed', activeRoute: 'relay' },
  }]);
  assert.equal(classifyAgentReport(notices[0]), null);
  report({ phase: 'disconnected', routes: [], faults: [{ ...close, count: 2, revision: 2 }] });
  assert.equal(classifyAgentReport(notices[1]).code, 'connect:rendezvous_closed');
});

test('agent reports a real admission-path failure even when another route remains connected', () => {
  const notices = [];
  const report = participationReporter(value => notices.push(value), () => 1);
  const fault = { stage: 'invitations', code: 'discovery:invitation_failed', cause: 'socket_reset',
    count: 1, revision: 1, retryInMs: 1200, firstAt: '1970-01-01T00:00:00.001Z', lastAt: '1970-01-01T00:00:00.001Z' };
  const state = { phase: 'connected', routes: ['relay'], faults: [fault] };
  report(state);
  report(state);
  assert.equal(notices.length, 1);
  assert.deepEqual(notices[0].transportFault, fault);
  assert.equal(classifyAgentReport(notices[0]).kind, 'fault');
  report({ ...state, faults: [] });
  assert.equal(classifyAgentReport(notices[1]).kind, 'healthy');
});


test('a sustained stream of actual rendezvous failures still warns with an active peer', () => {
  const notices = [];
  const report = participationReporter(value => notices.push(value), () => 1);
  for (let count = 1; count <= 3; count++) {
    report({ phase: 'connected', routes: ['relay'], faults: [
      { stage: 'connect', code: 'connect:rendezvous_closed', count, revision: count },
    ] });
  }
  assert.equal(notices.length, 2);
  assert.equal(classifyAgentReport(notices[0]), null);
  assert.equal(classifyAgentReport(notices[1]).code, 'connect:rendezvous_closed');
  assert.equal(notices[1].transportFault.count, 3);
});

test('a quiet page recovers after observing stable participation without another event', async () => {
  const lifetime = new AbortController(), recovered = [];
  const tracker = createAgentHealthTracker({ threshold: 1, healthyToRecover: 2,
    onAlert() {}, onRecovered: notice => recovered.push(notice) });
  const events = [];
  const healthy = { phase: 'connected', faults: [] };
  const failed = { phase: 'connected', faults: [
    { stage: 'invitations', code: 'discovery:invitation_failed', count: 1, revision: 1 },
  ] };
  let status = failed;
  const observe = participationReporter(value => {
    events.push(value);
    tracker.observe({ ...value, slug: 'review' });
  }, undefined, { readStatus: () => status, signal: lifetime.signal, recoveryMs: 10 });
  try {
    observe(status);
    status = healthy;
    observe(status);
    assert.equal(recovered.length, 0, 'a single healthy transition does not recover the page');
    status = failed;
    await sleep(30);
    assert.equal(recovered.length, 0, 'the delayed check needs a genuinely healthy page');
    observe(status);
    status = healthy;
    observe(status);
    await sleep(30);
    assert.equal(recovered.length, 1);
    assert.equal(recovered[0].page, 'review');
    assert.equal(events.at(-1).connection, 'connected');
  } finally { lifetime.abort(); tracker.stop(); }
});

test('hub health and one page’s delayed recovery do not clear a fault on another page', async () => {
  const lifetime = new AbortController(), recovered = [];
  const tracker = createAgentHealthTracker({ threshold: 1, healthyToRecover: 2,
    onAlert() {}, onRecovered: notice => recovered.push(notice) });
  const healthy = { phase: 'connected', faults: [] };
  const failed = { phase: 'connected', faults: [
    { stage: 'invitations', code: 'discovery:invitation_failed', count: 1, revision: 1 },
  ] };
  let status = failed;
  const observeA = participationReporter(value => tracker.observe({ ...value, slug: 'page-a' }), undefined,
    { readStatus: () => status, signal: lifetime.signal, recoveryMs: 10 });
  try {
    observeA(status);
    status = healthy;
    observeA(status);
    tracker.observe({ slug: 'page-b', connection: 'disconnected', error: 'discovery:invitation_failed' });
    tracker.observe({ hub: 'connected' });
    await sleep(30);
    assert.equal(tracker.alerting, true, 'page A and the hub cannot recover page B');
    assert.deepEqual(recovered, []);
    tracker.observe({ slug: 'page-b', connection: 'connected' });
    assert.equal(tracker.alerting, true, 'page B still needs a second healthy observation');
    tracker.observe({ slug: 'page-b', connection: 'connected' });
    assert.equal(tracker.alerting, false);
    assert.deepEqual(recovered.map(notice => notice.page), ['page-b']);
  } finally { lifetime.abort(); tracker.stop(); }
});
