// The benchmark's large-page fixture plan (scripts/bench/large-page.mjs): deterministic, the
// requested shape, and every edit or delete aimed at a live note.
import test from 'node:test';
import assert from 'node:assert/strict';
import { backgroundAfterFirstData, largeFlagName, largeOptionsFromFlags, noteIdOf, noteText, planLargePage } from '../bench/large-page.mjs';

test('the full-size plan: 5,000 ops, ~5 MiB alive, records of 50-200 KB', () => {
  const plan = planLargePage();
  const ops = plan.steps.flatMap(step => step.ops);
  assert.ok(plan.steps.every(step => step.kind === 'ops'));
  assert.equal(ops.length, 5000);
  assert.equal(plan.totals.ops, 5000);
  assert.equal(ops.filter(op => op.action === 'deleteNote').length, 50);
  assert.deepEqual(plan.totals.largeRecordSizes, [51_200, 102_400, 153_600, 204_800]);
  assert.ok(Math.abs(plan.totals.finalTextBytes - 5 * 1024 * 1024) < 0.1 * 5 * 1024 * 1024, `alive text ${plan.totals.finalTextBytes}`);
  assert.equal(plan.expectedNotes, 3000 - 50 + 4);
});

test('every edit and delete targets a note created earlier and still alive', () => {
  const plan = planLargePage({ ops: 400, stateBytes: 200_000, largeRecords: 1, seed: 3 });
  const alive = new Set(), sizes = new Map();
  for (const op of plan.steps.flatMap(step => step.ops)) {
    if (op.action === 'deleteNote') { assert.ok(alive.delete(op.note)); continue; }
    if (op.revision === 0) { assert.ok(!sizes.has(op.note)); alive.add(op.note); sizes.set(op.note, op.bytes); }
    else { assert.ok(alive.has(op.note)); assert.equal(op.bytes, sizes.get(op.note)); }
  }
  assert.equal(alive.size, plan.expectedNotes);
  assert.equal([...alive].reduce((sum, note) => sum + sizes.get(note), 0), plan.totals.finalTextBytes);
});

test('plans, ids and text are deterministic per seed', () => {
  assert.deepEqual(planLargePage({ ops: 200, seed: 9 }), planLargePage({ ops: 200, seed: 9 }));
  assert.notDeepEqual(planLargePage({ ops: 200, seed: 1 }).steps, planLargePage({ ops: 200, seed: 2 }).steps);
  assert.match(noteIdOf(1, 7), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.notEqual(noteIdOf(1, 7), noteIdOf(1, 8));
  assert.equal(noteText(1, 7, 2, 5000).length, 5000);
  assert.equal(noteText(1, 7, 2, 300), noteText(1, 7, 2, 300));
  assert.notEqual(noteText(1, 7, 2, 300), noteText(1, 7, 3, 300));
});

test('invalid shapes are refused before anything runs', () => {
  assert.throws(() => planLargePage({ ops: 10, notes: 20 }), /ops must cover/);
  assert.throws(() => planLargePage({ ops: 10, notes: 5, deletes: 6 }), /deletes/);
  assert.throws(() => planLargePage({ seed: -1 }), /seed/);
});

test('run.mjs flags map to plan options', () => {
  assert.equal(largeFlagName('ops', 'large-'), 'large-ops');
  assert.equal(largeFlagName('large-records', 'large-'), 'large-records');
  assert.deepEqual(largeOptionsFromFlags({ 'large-ops': '300', 'large-records': '1' }, 'large-'),
    { ops: 300, notes: undefined, deletes: undefined, largeRecords: 1, stateBytes: undefined, seed: undefined });
});

test('background work after first data: requests, bytes and history spans in the window', () => {
  const timeOrigin = 1_000_000;
  const requests = [{ startWall: timeOrigin + 500, bytes: 10 }, { startWall: timeOrigin + 1_500, bytes: 2_000 }, { startWall: timeOrigin + 2_500, bytes: 3_000 }, { startWall: timeOrigin + 9_000, bytes: 1 }];
  const entries = [
    { name: 'log:sync', t: 400, ms: 80 },
    { name: 'log:sync', t: 1_200, ms: 900 },
    { name: 'history:replay', t: 1_300, ms: 40 },
    { name: 'owner:attach', t: 1_400, ms: 5 },
    { name: 'log:first-link', t: 1_500 },
  ];
  assert.deepEqual(backgroundAfterFirstData({ requests, entries, timeOrigin, dataRendered: 1_000, until: 3_000 }), {
    backgroundMs: 2_000, backgroundRequests: 2, backgroundBytes: 5_000, backgroundSpanMs: 940,
    backgroundSpans: { 'log:sync': 900, 'history:replay': 40 } });
  // History already current at first data: nothing in the background.
  assert.equal(backgroundAfterFirstData({ requests, entries, timeOrigin, dataRendered: 1_000, until: 800 }).backgroundRequests, 0);
  assert.equal(backgroundAfterFirstData({ requests, entries, timeOrigin, dataRendered: null, until: 800 }), null);
});
