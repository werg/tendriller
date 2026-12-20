import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { awake, pageCost, reachesObject } from '../bench/cost-model.mjs';
import { checkDesktop, checkMesh, desktopBudgetsFrom, meshBudgetsFrom, meshMetrics } from '../bench/gate.mjs';
import { checkFinality, finalityCallSites } from '../bench/finality-guard.mjs';
import { aggregateRoutes, desktopScenarios } from '../bench/stats.mjs';

test('an object hibernates after 10 s without events; each wake starts a new awake stretch', () => {
  assert.deepEqual(awake([]), { wakeups: 0, awakeMs: 0 });
  // Two events 5 s apart: one wake, awake until 10 s after the last.
  assert.deepEqual(awake([0, 5_000]), { wakeups: 1, awakeMs: 15_000 });
  // 30 s apart: two wakes of 10 s each.
  assert.deepEqual(awake([0, 30_000]), { wakeups: 2, awakeMs: 20_000 });
  // The window's end cuts the last stretch.
  assert.deepEqual(awake([0], { until: 4_000 }), { wakeups: 1, awakeMs: 4_000 });
});

test('page cost counts Worker and object requests, incoming socket messages and prices a month', () => {
  assert.equal(reachesObject({ serverTiming: 'object;dur=1, host;dur=2, do;dur=1' }), true);
  assert.equal(reachesObject({ serverTiming: 'host;dur=2, route;dur=0' }), false);
  assert.equal(reachesObject({ ws: true }), true);
  const items = [
    { t: 1_000, method: 'POST', route: 'page /s/:id/_tendril/log/pullAfter', serverTiming: 'host;dur=1', bytes: 100, requestBytes: 50 },
    { t: 2_000, method: 'POST', route: 'page /s/:id/_tendril/log/relaySignalFrame', serverTiming: 'object;dur=1, do;dur=1', bytes: 10 },
  ];
  const sockets = {
    start: { open: 2, routes: { a: { messagesIn: 1, messagesOut: 0 } } },
    end: { open: 2, routes: { a: { messagesIn: 21, messagesOut: 5 } }, incoming: [{ t: 40_000, route: 'a' }] },
  };
  const cost = pageCost({ items, sockets, members: 2, windowMs: 60_000, startMs: 0 });
  assert.equal(cost.workerRequests, 2);
  assert.equal(cost.objectRequests, 1);
  assert.equal(cost.messagesIn, 20);
  assert.equal(cost.messagesOut, 5);
  assert.equal(cost.requestsPerMemberMinute, 1);
  assert.equal(cost.socketsPerMember, 1);
  assert.equal(cost.bytesDown, 110);
  assert.equal(cost.bytesUp, 50);
  // The object request at 2 s and the message at 40 s are 38 s apart: two wakes.
  assert.equal(cost.wakeups, 2);
  // 2 Worker requests + (1 object request + 20/20 messages) a minute, priced for a 30-day month.
  const month = 30 * 24 * 60;
  const expected = (2 * 0.30 / 1e6 + 2 * 0.15 / 1e6 + 20 * 0.128 * 12.5 / 1e6) * month;
  assert.ok(Math.abs(cost.usdPerPageMonth - Math.round(expected * 1e4) / 1e4) < 1e-4, `${cost.usdPerPageMonth} vs ${expected}`);
});

test('socket pushes count as calls into the object, one per burst, and keep it awake', () => {
  // A write the Worker handles alone, then the object pushes a change notice to two sockets.
  const items = [{ t: 1_000, method: 'POST', route: 'page /s/:id/_tendril/log/submitEntries', serverTiming: 'host;dur=1' }];
  const sockets = {
    start: { open: 2, routes: {} },
    end: { open: 2, routes: {}, incoming: [], outgoing: [{ t: 1_010, route: 'a' }, { t: 1_030, route: 'a' }, { t: 30_000, route: 'a' }] },
  };
  const cost = pageCost({ items, sockets, members: 2, windowMs: 60_000, startMs: 0 });
  assert.equal(cost.pushCalls, 2);
  assert.equal(cost.objectRequests, 2);
  // Pushes at ~1 s and 30 s: two wakes, each awake until it hibernates 10 s later.
  assert.equal(cost.wakeups, 2);
  assert.ok(cost.awakeMs >= 20_000 && cost.awakeMs < 21_000, String(cost.awakeMs));
});

const meshEntry = overrides => ({
  formation: { membersShort: 0, allExpectedLinksMs: 4_000 }, join: { firstLinkMs: { median: 2_000 } },
  write: { missed: 0, hostRequestsPerWrite: 6, remoteMs: { p90: 900 } }, signal: { missed: 0, ms: { median: 40 } }, presence: { missed: 0, ms: { median: 80 } },
  idle: { requestsPerMemberMinute: 0.5, socketsPerMember: 1, usdPerPageMonth: 0.01 }, active: { requestsPerMemberMinute: 2, usdPerPageMonth: 0.1 },
  ...overrides,
});

test('mesh budgets fail on a missed delivery, a link shortfall or more requests, and gate times only on request', () => {
  const baseline = { format: 'tendriller-bench-mesh-v1', options: { sizes: [6] }, environment: {}, sizes: { 6: meshEntry({}) } };
  const budgets = { mesh: meshBudgetsFrom(baseline) };
  assert.equal(budgets.mesh.sizes[6].counts['write.missed'], 0);
  assert.equal(budgets.mesh.sizes[6].counts['idle.socketsPerMember'], 2);
  assert.ok(checkMesh(baseline, budgets).every(row => row.ok));
  const worse = { ...baseline, sizes: { 6: meshEntry({ write: { missed: 1, hostRequestsPerWrite: 20, remoteMs: { p90: 9_000 } }, formation: { membersShort: 2, allExpectedLinksMs: null } }) } };
  const failed = checkMesh(worse, budgets).filter(row => !row.ok && row.enforced).map(row => row.metric).sort();
  assert.deepEqual(failed, ['formation.membersShort', 'write.hostRequestsPerWrite', 'write.missed']);
  assert.ok(checkMesh(worse, budgets, { enforceTimes: true }).some(row => row.metric === 'write.remoteMs.p90' && !row.ok && row.enforced));
  // A size the run measured but the result lacks fails; one it did not measure is skipped.
  assert.ok(checkMesh({ ...baseline, sizes: {} }, budgets).some(row => row.metric === 'present' && !row.ok && row.enforced));
  assert.ok(checkMesh({ ...baseline, options: { sizes: [2] }, sizes: {} }, budgets).every(row => row.ok));
  assert.deepEqual(Object.keys(meshMetrics({}).counts), []);
});

test('desktop budgets fail on a failed step or more host requests, and gate times only on request', () => {
  const sample = (name, extra) => ({ name, ms: 500, hostRequests: 2, ...extra });
  const result = (localRequests, failed = false, appMs = 500) => ({
    format: 'tendriller-bench-desktop-os-v1',
    runs: [{ samples: [sample('local echo', { roundTripMs: 300, hostRequests: localRequests }), sample('shared app window', { ms: appMs, ...(failed ? { ms: null, error: 'Timeout' } : {}) })] }],
    summary: {
      'local echo': { hostRequests: { median: localRequests }, roundTripMs: { median: 300 } },
      'shared app window': { hostRequests: { median: 2 }, ...(failed ? {} : { ms: { median: appMs } }) },
    },
  });
  const budgets = { desktop: desktopBudgetsFrom(result(0)) };
  assert.deepEqual(budgets.desktop.counts, { failedSamples: 0, 'local echo.hostRequests': 2, 'shared app window.hostRequests': 4 });
  assert.deepEqual(budgets.desktop.times, { 'local echo.roundTripMs': 1300, 'shared app window.ms': 1500 });
  assert.ok(checkDesktop(result(2), budgets).every(row => row.ok));
  const more = checkDesktop(result(3), budgets).filter(row => !row.ok);
  assert.deepEqual(more.map(row => [row.metric, row.enforced]), [['local echo.hostRequests', true]]);
  const broken = checkDesktop(result(0, true), budgets).filter(row => !row.ok);
  assert.deepEqual(broken.map(row => row.metric).sort(), ['failedSamples', 'shared app window.ms']);
  const slow = checkDesktop(result(0, false, 9000), budgets).filter(row => !row.ok);
  assert.deepEqual(slow.map(row => [row.metric, row.enforced]), [['shared app window.ms', false]]);
  assert.equal(checkDesktop(result(0, false, 9000), budgets, { enforceTimes: true }).filter(row => !row.ok && row.enforced).length, 1);
});

test('the finality guard fails an unlisted finalized() call and counts listed debt', t => {
  const root = mkdtempSync(join(tmpdir(), 'finality-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'session/test'), { recursive: true });
  writeFileSync(join(root, 'session/a.mjs'), 'export async function f(op) {\n  // await op.finalized() in a comment\n  return op.finalized();\n}\nexport const g = op => op.finalized();\nexport const h = op => op.finalized();\n');
  writeFileSync(join(root, 'session/test/a.test.mjs'), 'await op.finalized();\n');
  const sites = finalityCallSites(root);
  assert.deepEqual(sites.map(site => site.key), ['session/a.mjs: return op.finalized();', 'session/a.mjs: export const g = op => op.finalized();', 'session/a.mjs: export const h = op => op.finalized();']);
  const budgets = { finalityWaits: { maxDebt: 1, sites: { [sites[0].key]: { kind: 'debt', why: 'x' }, [sites[1].key]: { kind: 'opt-in', why: 'y' }, 'session/gone.mjs: op.finalized()': { kind: 'debt', why: 'z' } } } };
  const rows = checkFinality(root, budgets);
  assert.deepEqual(rows.filter(row => !row.ok).map(row => row.metric), ['session/a.mjs:6']);
  assert.ok(rows.some(row => row.kind === 'gone' && row.ok));
  assert.ok(rows.some(row => row.kind === 'count' && row.value === 1 && row.ok));
  budgets.finalityWaits.maxDebt = 0;
  assert.ok(checkFinality(root, budgets).some(row => row.kind === 'count' && !row.ok));
});

test('the finality guard also sees whenFinal and queryFinal, the other ways a flow reads or waits for finality', t => {
  const root = mkdtempSync(join(tmpdir(), 'finality-guard-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'session'), { recursive: true });
  writeFileSync(join(root, 'session/b.mjs'), 'export const a = app => app.whenFinal(opId);\nexport const b = async app => (await app.session.queryFinal(domain, topic, {})).kind;\nexport const c = app => app.session.finality(domain).finalThroughMs;\n');
  const sites = finalityCallSites(root);
  assert.deepEqual(sites.map(site => site.line), [1, 2], 'a finality read of the cut (finality(domain)) is no wait and is not listed');
  const rows = checkFinality(root, { finalityWaits: { maxDebt: 0, sites: { [sites[1].key]: { kind: 'opt-in', why: 'x' } } } });
  assert.deepEqual(rows.filter(row => !row.ok).map(row => row.metric), ['session/b.mjs:1']);
});

test('route summaries count refusal reasons per endpoint, and leave them out when nothing was refused', () => {
  const items = [
    { method: 'POST', route: 'log/relaySignalFrame', status: 200 },
    { method: 'POST', route: 'log/relaySignalFrame', status: 400, errorBody: 'SIGNAL_REPLAYED' },
    { method: 'POST', route: 'log/relaySignalFrame', status: 400, errorBody: 'SIGNAL_REPLAYED' },
    { method: 'POST', route: 'log/relaySignalFrame', status: 400, errorBody: 'SIGNAL_EXPIRED' },
    { method: 'GET', route: 'log/pullAfter', status: 200 },
  ];
  const [signals, pulls] = aggregateRoutes(items);
  assert.equal(signals.endpoint, 'POST log/relaySignalFrame');
  assert.deepEqual(signals.statuses, { 200: 1, 400: 3 });
  assert.deepEqual(signals.errors, { '400 SIGNAL_REPLAYED': 2, '400 SIGNAL_EXPIRED': 1 });
  assert.equal('errors' in pulls, false);
});

test('a desktop result compares as one scenario per step and one run per sample', () => {
  const result = { format: 'tendriller-bench-desktop-os-v1', runs: [
    { samples: [{ name: 'local echo', ms: 80, hostRequests: 0, roundTripMs: 30, routes: [] }, { name: 'warm reload', ms: 7000, hostRequests: 120, marks: { 'desktop.session-ready': 6900 } }] },
    { samples: [{ name: 'local echo', ms: 90, hostRequests: 2, roundTripMs: 31 }] },
  ] };
  assert.deepEqual(desktopScenarios(result), {
    'local echo': { runs: [{ metrics: { ms: 80, hostRequests: 0, roundTripMs: 30 } }, { metrics: { ms: 90, hostRequests: 2, roundTripMs: 31 } }] },
    'warm reload': { runs: [{ metrics: { ms: 7000, hostRequests: 120, 'desktop.session-ready': 6900 } }] },
  });
});
