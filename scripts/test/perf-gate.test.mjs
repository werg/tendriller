// The performance gate (scripts/bench/gate.mjs) fails on a counter regression on any machine,
// and on a slower page only when time budgets are enforced.
import test from 'node:test';
import assert from 'node:assert/strict';
import { budgetsFrom, byCounterKey, check, checkCheckpointCost, counterKey, mergeBudgets } from '../bench/gate.mjs';
import { readFileSync } from 'node:fs';

const stat = (median, max = median, p90 = max) => ({ median, max, p90, min: median });
const scenario = (counters, data = 3000) => ({
  summary: { tendrilReady: stat(2000, 2100, 2100), dataRendered: stat(data, data + 100, data + 100) },
  counters: Object.fromEntries(Object.entries(counters).map(([key, value]) => [key, stat(value)])),
});
// solo-join is measured until the device can author, and counts its page-log requests until then
const solo = (counters, writable = 1500, logRequests = 12) => {
  const value = scenario(counters);
  value.summary = { ...value.summary, jsHeapUsedMiB: stat(10), hostHeapUsedAfterGcMiB: stat(80), hostArrayBuffersAfterGcMiB: stat(5), canAuthor: stat(writable, writable + 100, writable + 100), logRequestsUntilWritable: stat(logRequests) };
  return value;
};
const result = (counters = { 'vm.native.call': 18, 'cbor.encode': 464, 'kernel.materialize.ms': 300 }, data) =>
  ({ scenarios: { cold: scenario(counters, data), warm: scenario(counters, 250), 'fresh-large': scenario(counters, data), 'cold-agent': scenario(counters, data), 'solo-join': solo(counters) } });

test('a baseline passes its own budgets; totals in ms are not counted', () => {
  const budgets = budgetsFrom(result());
  assert.equal(budgets.scenarios.cold.counters['kernel.materialize.ms'], undefined);
  assert.deepEqual(check(result(), budgets).filter(row => !row.ok), []);
});

test('per-kind byte sizes are not counted, while their call counts are', () => {
  // Chronolog counts a signed signal as `signal.sign:<topic>` and its size as `signal.bytes:<topic>`
  const budgets = budgetsFrom(result());
  const rows = check(result(/** @type {any} */ ({ 'vm.native.call': 18, 'cbor.encode': 464, 'signal.bytes:rtc': 11_390, 'signal.sign:rtc': 120 })), budgets);
  assert.equal(rows.some(row => row.metric === 'signal.bytes:rtc'), false);
  assert.deepEqual(rows.filter(row => !row.ok && row.enforced).map(row => `${row.scenario} ${row.metric}`),
    ['cold signal.sign:rtc', 'warm signal.sign:rtc', 'fresh-large signal.sign:rtc', 'cold-agent signal.sign:rtc', 'solo-join signal.sign:rtc']);
});

test('a new hot path fails at once, whatever the machine: the 70,835 view-bridge calls', () => {
  const budgets = budgetsFrom(result());
  const failed = check(result(/** @type {any} */ ({ 'vm.native.call': 18, 'cbor.encode': 464, 'vm.bridge.view': 70_835 })), budgets).filter(row => !row.ok && row.enforced);
  assert.deepEqual(failed.map(row => `${row.scenario} ${row.metric}`), ['cold vm.bridge.view', 'warm vm.bridge.view', 'fresh-large vm.bridge.view', 'cold-agent vm.bridge.view', 'solo-join vm.bridge.view']);
});

test('a known counter fails past 1.35x its baseline worst run plus 15 slack', () => {
  const budgets = budgetsFrom(result());
  const expected = Math.ceil(464 * 1.35 + 15);
  assert.equal(budgets.scenarios.cold.counters['cbor.encode'], expected);
  assert.ok(check(result(/** @type {any} */ ({ 'vm.native.call': 18, 'cbor.encode': expected })), budgets).every(row => row.ok));
  assert.ok(check(result(/** @type {any} */ ({ 'vm.native.call': 18, 'cbor.encode': expected + 1 })), budgets).some(row => !row.ok && row.metric === 'cbor.encode'));
});

test('memory ceilings (jsHeapUsedMiB, the host heap and ArrayBuffers after a full collection) are always enforced; host RSS is only reported', () => {
  const base = result();
  Object.assign(base.scenarios.cold.summary, { jsHeapUsedMiB: stat(60, 64, 64), hostHeapUsedAfterGcMiB: stat(120, 130, 130),
    hostArrayBuffersAfterGcMiB: stat(20, 25, 25), hostRssMiB: stat(700, 744, 744), hostFrontFromHostMiB: stat(300, 320, 320) });
  const budgets = budgetsFrom(base);
  assert.deepEqual(budgets.scenarios.cold.memory, { jsHeapUsedMiB: Math.ceil(Math.max(64 * 1.5, 64 + 32)),
    hostHeapUsedAfterGcMiB: Math.ceil(130 * 1.5), hostArrayBuffersAfterGcMiB: Math.ceil(25 + 32) });
  assert.ok(check(base, budgets).every(row => row.ok));
  // RSS that stayed at the high-water mark of the traffic the front carried is reported, not failed
  const busy = structuredClone(base);
  Object.assign(busy.scenarios.cold.summary, { hostRssMiB: stat(1400, 1500, 1500), hostFrontFromHostMiB: stat(900, 950, 950) });
  const rows = check(busy, budgets);
  assert.ok(rows.every(row => row.ok));
  assert.deepEqual(rows.filter((/** @type {any} */ row) => row.reported).map(row => `${row.scenario} ${row.metric} ${row.value}`),
    ['cold hostRssMiB 1500', 'cold hostFrontFromHostMiB 950']);
  // What the process still holds after a collection fails, as the page's heap does
  const leaked = structuredClone(base);
  Object.assign(leaked.scenarios.cold.summary, { jsHeapUsedMiB: stat(120, 140, 140), hostArrayBuffersAfterGcMiB: stat(150, 160, 160) });
  const failed = check(leaked, budgets).filter(row => !row.ok && row.enforced);
  assert.deepEqual(failed.map(row => `${row.scenario} ${row.kind} ${row.metric}`), ['cold memory jsHeapUsedMiB', 'cold memory hostArrayBuffersAfterGcMiB']);
  // A budget file that still budgets RSS keeps enforcing it until the budgets are rewritten
  const old = structuredClone(budgets); old.scenarios.cold.memory.hostRssMiB = 803;
  assert.deepEqual(check(busy, old).filter(row => !row.ok).map(row => `${row.kind} ${row.metric}`), ['memory hostRssMiB']);
});

test('a slower page only warns until time budgets are enforced; missing counters or scenarios always fail', () => {
  const budgets = budgetsFrom(result());
  const slow = result(undefined, 3000 * 4);
  assert.ok(check(slow, budgets).some(row => !row.ok && !row.enforced && row.metric === 'dataRendered'));
  assert.ok(check(slow, budgets).every(row => row.ok || !row.enforced));
  assert.ok(check(slow, budgets, { enforceTimes: true }).some(row => !row.ok && row.enforced && row.metric === 'dataRendered'));
  const noCounters = result(); delete noCounters.scenarios.cold.counters;
  assert.ok(check(noCounters, budgets).some(row => !row.ok && row.enforced && row.metric === 'worker:perf-counters'));
  const missing = result(); delete missing.scenarios.warm;
  assert.ok(check(missing, budgets).some(row => !row.ok && row.enforced && row.scenario === 'warm'));
});

// The opt-in large-page scenarios: optional, pinned to their fixture, tighter time budgets.
const fixture = { ops: 5000, seed: 1, runs: 5 };
const largeResult = (data = 20_000, options = fixture) => ({ ...result(), options: { large: options }, scenarios: { ...result().scenarios,
  large: { summary: { ...scenario({}).summary, dataRendered: stat(data, data + 500, data + 500), historyCurrent: stat(data + 2000) },
    counters: { 'vm.native.call': stat(400) } },
  'large-warm': scenario({ 'vm.native.call': 200 }, 800) } });

test('large-page budgets are optional, pinned to their fixture, and +20% with a 1 s floor', () => {
  const budgets = budgetsFrom(largeResult());
  assert.deepEqual(Object.keys(budgets.scenarios), ['cold', 'warm', 'fresh-large', 'cold-agent', 'solo-join', 'large', 'large-warm']);
  assert.equal(budgets.scenarios.large.optional, true);
  assert.equal(budgets.scenarios.large.times.dataRendered, 24_000);
  assert.equal(budgets.scenarios.large.times.historyCurrent, 26_400);
  // The page log has no snapshot to verify, so a large page budgets no background replay.
  assert.equal(Object.hasOwn(budgets.scenarios.large.times, 'backgroundReplayMs'), false);
  assert.equal(budgets.scenarios['large-warm'].times.dataRendered, 1_800);
  assert.equal(budgets.scenarios.large.counters['vm.native.call'], Math.ceil(400 * 1.35 + 15));
  assert.deepEqual(check(largeResult(), budgets).filter(row => !row.ok), []);
  // A result without the large scenarios fails: a skipped scenario gives no evidence. A slower large page only warns.
  const skipped = check(result(), budgets).filter(row => !row.ok && row.enforced);
  assert.deepEqual(skipped.map(row => `${row.scenario} ${row.metric}`), ['large skipped', 'large-warm skipped']);
  assert.ok(check(largeResult(24_001), budgets).some(row => !row.ok && !row.enforced && row.scenario === 'large' && row.metric === 'dataRendered'));
  // Another number of runs is the same page; another page shape fails.
  assert.ok(check(largeResult(20_000, { ...fixture, runs: 1 }), budgets).every(row => row.ok));
  const other = check(largeResult(20_000, { ...fixture, ops: 300 }), budgets).filter(row => !row.ok && row.enforced);
  assert.deepEqual(other.map(row => `${row.scenario} ${row.kind}`), ['large fixture', 'large-warm fixture']);
});

test('writing only the large-page budgets keeps every other budget', () => {
  const existing = budgetsFrom(result());
  const fresh = budgetsFrom(largeResult(), { scenarios: ['large', 'large-warm'] });
  assert.deepEqual(Object.keys(fresh.scenarios), ['large', 'large-warm']);
  const merged = mergeBudgets(existing, fresh);
  assert.deepEqual(merged.scenarios.cold, existing.scenarios.cold);
  assert.deepEqual(merged.scenarios.large, fresh.scenarios.large);
  assert.throws(() => budgetsFrom(result(), { scenarios: ['large'] }), /no large scenario/);
});

test('reducer counters are budgeted by export, not module hash: a standard-module edit keeps its budget', () => {
  assert.equal(counterKey('reducer.metered.9ffe46c1:attestedAdmission.fuel'), 'reducer.metered.attestedAdmission.fuel');
  assert.equal(counterKey('cbor.encode'), 'cbor.encode');
  const before = result(/** @type {any} */ ({ 'cbor.encode': 464, 'reducer.metered.9ffe46c1:attestedAdmission.fuel': 312, 'reducer.metered.1111aaaa:default.calls': 4, 'reducer.metered.2222bbbb:default.calls': 6 }));
  const budgets = budgetsFrom(before);
  assert.equal(budgets.scenarios.cold.counters['reducer.metered.attestedAdmission.fuel'], Math.ceil(312 * 1.35 + 15));
  assert.equal(budgets.scenarios.cold.counters['reducer.metered.default.calls'], Math.ceil(10 * 1.35 + 15));
  // The admission module re-hashed (53b32974): same budget, no new-counter allowance.
  const after = result(/** @type {any} */ ({ 'cbor.encode': 464, 'reducer.metered.53b32974:attestedAdmission.fuel': 312, 'reducer.metered.3333cccc:default.calls': 10 }));
  assert.deepEqual(check(after, budgets).filter(row => !row.ok), []);
  const hot = result(/** @type {any} */ ({ 'cbor.encode': 464, 'reducer.metered.53b32974:attestedAdmission.fuel': Math.ceil(312 * 1.35 + 15) + 1, 'reducer.metered.3333cccc:default.calls': 10 }));
  assert.deepEqual(check(hot, budgets).filter(row => !row.ok).map(row => row.metric), Array(5).fill('reducer.metered.attestedAdmission.fuel'));
});

test('live messages of other devices are not in the signature total; an extra check of the page\'s own is', () => {
  const total = (live, own) => byCounterKey({
    'mldsa65.verify': { n: 1, max: live + own }, 'mldsa65.verify.ms': { n: 1, max: 9 },
    'mldsa65.verify:chronolog/log-signal/v1': { n: 1, max: live },
    'mldsa65.verify:chronolog/join-attestation/v4': { n: 1, max: own }, 'mldsa65.verify:chronolog/join-attestation/v4.ms': { n: 1, max: 4 },
  })['mldsa65.verify'].max;
  assert.equal(total(17, 2), 2);
  assert.equal(total(40, 2), 2);
  assert.equal(total(17, 3), 3);
});

test('hostRoutes ceilings catch endpoint storms (e.g. redundant GET _tendril/forks during page load)', () => {
  const base = result();
  base.scenarios.cold.runs = [{ hostRoutes: [{ endpoint: 'GET page /s/:id/_tendril/log/page', count: 1 }] }];
  const budgets = budgetsFrom(base);
  budgets.scenarios.cold.hostRoutes = { 'GET page /s/:id/_tendril/forks': 0 };
  assert.deepEqual(check(base, budgets).filter(row => !row.ok), []);
  const stormy = result();
  stormy.scenarios.cold.runs = [{ hostRoutes: [{ endpoint: 'GET page /s/:id/_tendril/forks', count: 7 }] }];
  const failed = check(stormy, budgets).filter(row => !row.ok && row.enforced);
  assert.deepEqual(failed.map(row => `${row.scenario} ${row.kind} ${row.metric}`), ['cold route GET page /s/:id/_tendril/forks']);
});

test('pinned counters hold whatever the baseline: a warm open that refolds an unchanged page fails', () => {
  // The 10-note page's warm reload ran its reducer 10 times while a device kept no fold below 32
  // facts; a baseline written from that run would have allowed it (10 x 1.35 + 15).
  const refolding = result(/** @type {any} */ ({ 'cbor.encode': 464, 'vm.reduce': 10, 'session.live-fold.refolded': 10 }));
  const budgets = { ...budgetsFrom(refolding), pinnedCounters: { warm: { 'vm.reduce': 0, 'session.live-fold.refolded': 0 } } };
  const failed = check(refolding, budgets).filter(row => !row.ok && row.enforced);
  assert.deepEqual(failed.map(row => `${row.scenario} ${row.metric}`), ['warm vm.reduce', 'warm session.live-fold.refolded']);
  // Absent counters are 0: a warm open that restores its fold passes
  assert.deepEqual(check(result(/** @type {any} */ ({ 'cbor.encode': 464 })), budgets).filter(row => !row.ok), []);
});

test('the committed budgets pin warm opens at no reducer call and fresh devices at the checkpoint tail', () => {
  const committed = JSON.parse(readFileSync(new URL('../bench/budgets.json', import.meta.url), 'utf8'));
  assert.equal(committed.pinnedCounters.warm['vm.reduce'], 0);
  assert.equal(committed.pinnedCounters.warm['session.live-fold.refolded'], 0);
  // A fresh device on the 200-note page folds and checks no more than about one cadence step
  for (const metric of ['vm.reduce', 'session.live-fold.refolded', 'mldsa65.verify:chronolog/enc-fact-outer/v1'])
    assert.ok(committed.pinnedCounters['fresh-large'][metric] < 100, metric);
  const replaying = result(/** @type {any} */ ({ 'cbor.encode': 464, 'vm.reduce': 200, 'mldsa65.verify:chronolog/enc-fact-outer/v1': 200, 'mldsa65.verify:chronolog/fact/v1': 209 }));
  const failed = check(replaying, committed).filter((/** @type {any} */ row) => row.pinned && !row.ok).map(row => `${row.scenario} ${row.metric}`);
  for (const metric of ['vm.reduce', 'mldsa65.verify:chronolog/enc-fact-outer/v1', 'mldsa65.verify:chronolog/fact/v1'])
    assert.ok(failed.includes(`fresh-large ${metric}`), `fresh-large ${metric}`);
});

test('checkpoint publication cost: missing, absent or too eager publications fail', () => {
  const budgets = { checkpoints: { large: { publications: [1, 4], requestsPerPublication: 4, bytesPerPublication: 200_000 } } };
  const measured = (large) => ({ ...result(), ...(large ? { checkpoints: { large } } : {}) });
  assert.deepEqual(checkCheckpointCost(measured({ publications: 2, requestsPerPublication: 2, bytesPerPublication: 60_000 }), budgets).filter(row => !row.ok), []);
  assert.deepEqual(checkCheckpointCost(measured(null), budgets).map(row => `${row.metric} ${row.ok}`), ['present false']);
  // None published: new devices replay the page from its genesis
  assert.ok(checkCheckpointCost(measured({ publications: 0, requestsPerPublication: null, bytesPerPublication: null }), budgets).some(row => row.metric === 'publications' && !row.ok));
  // A publication per write, or a bundle that grew
  assert.ok(checkCheckpointCost(measured({ publications: 40, requestsPerPublication: 2, bytesPerPublication: 60_000 }), budgets).some(row => row.metric === 'publications' && !row.ok));
  assert.ok(checkCheckpointCost(measured({ publications: 2, requestsPerPublication: 2, bytesPerPublication: 900_000 }), budgets).some(row => row.metric === 'bytesPerPublication' && !row.ok));
  // Only results with the fresh-large scenario carry it
  const noFresh = result(); delete noFresh.scenarios['fresh-large'];
  assert.deepEqual(checkCheckpointCost(noFresh, budgets), []);
});

test('a write of the device\'s own refused for good fails at once: on the seeding owner and on any visitor', () => {
  // The owner's seeded writes (the page's checkpoint entry): none refused, and unreadable counters fail
  const budgets = { checkpoints: { large: { ownWritesRefused: 0 } } };
  const measured = (large) => ({ ...result(), checkpoints: { large } });
  assert.deepEqual(checkCheckpointCost(measured({ ownWritesRefused: 0, ownWritesRewritten: 3 }), budgets).filter(row => !row.ok), []);
  assert.ok(checkCheckpointCost(measured({ ownWritesRefused: 1 }), budgets).some(row => row.metric === 'ownWritesRefused' && !row.ok));
  assert.ok(checkCheckpointCost(measured({}), budgets).some(row => row.metric === 'ownWritesRefused' && !row.ok));
  // A visitor's own write refused (Chronolog's `session.ownWrite.refused:<code>`): budget 0, whatever a baseline saw
  const baseline = budgetsFrom(result(/** @type {any} */ ({ 'vm.native.call': 18, 'session.ownWrite.refused:late': 2 })));
  const failed = check(result(/** @type {any} */ ({ 'vm.native.call': 18, 'session.ownWrite.refused:late': 1 })), baseline).filter(row => !row.ok && row.enforced);
  assert.deepEqual(failed.map(row => `${row.scenario} ${row.metric} ${row.budget}`), ['cold session.ownWrite.refused:late 0', 'warm session.ownWrite.refused:late 0', 'fresh-large session.ownWrite.refused:late 0', 'cold-agent session.ownWrite.refused:late 0', 'solo-join session.ownWrite.refused:late 0']);
});

test('solo-join: a lone device\'s page-log requests until it authors are pinned (always), its time to author warns', () => {
  const counters = { 'vm.native.call': 18, 'cbor.encode': 464 };
  // A baseline budgets its time to author, not the load milestones it was not measured to
  assert.deepEqual(Object.keys(budgetsFrom(result(/** @type {any} */ (counters))).scenarios['solo-join'].times), ['canAuthor']);
  // The measured baseline includes work counters alongside the pinned request limit
  const committed = JSON.parse(readFileSync(new URL('../bench/budgets.json', import.meta.url), 'utf8'));
  assert.ok(committed.scenarios['solo-join'].counters['cbor.encode'] > 0);
  const limit = committed.pinnedCounts['solo-join'].logRequestsUntilWritable;
  const budgets = { ...committed, scenarios: { 'solo-join': committed.scenarios['solo-join'] } };
  const rows = (writable, logRequests, options) => check({ scenarios: { 'solo-join': solo(counters, writable, logRequests) } }, budgets, options);
  assert.deepEqual(rows(1500, limit).filter(row => !row.ok), []);
  // One more round trip before a lone device can author fails, on any machine
  assert.deepEqual(rows(1500, limit + 1).filter(row => !row.ok && row.enforced).map(row => `${row.kind} ${row.metric}`), ['count logRequestsUntilWritable']);
  // A slower join only warns, until time budgets are enforced
  const slow = committed.scenarios['solo-join'].times.canAuthor + 1;
  assert.deepEqual(rows(slow, limit).filter(row => !row.ok).map(row => `${row.metric} ${row.enforced}`), ['canAuthor false']);
  assert.deepEqual(rows(slow, limit, { enforceTimes: true }).filter(row => !row.ok).map(row => `${row.metric} ${row.enforced}`), ['canAuthor true']);
  // A run that never became writable has no count: it fails, as does a missing scenario
  const stuck = solo(counters); delete stuck.summary.logRequestsUntilWritable;
  assert.ok(check({ scenarios: { 'solo-join': stuck } }, budgets).some(row => row.metric === 'logRequestsUntilWritable' && !row.ok && row.enforced));
  assert.ok(check({ scenarios: {} }, budgets).some(row => row.scenario === 'solo-join' && row.metric === 'present' && !row.ok));
  // A rewrite keeps the pinned counts: they are decisions, not measurements
  assert.deepEqual(mergeBudgets(committed, budgetsFrom(result(/** @type {any} */ (counters)), { scenarios: ['solo-join'] })).pinnedCounts, committed.pinnedCounts);
});
