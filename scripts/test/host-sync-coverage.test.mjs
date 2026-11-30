// The host-sync snapshot coverage as a pure state machine (`coverageTransition`), no session.
import test from 'node:test';
import assert from 'node:assert/strict';
import { COVERAGE_HELD, COVERAGE_NONE, coverageTransition } from '../../session/host-sync.mjs';

const run = (state, ...events) => {
  const effects = [];
  for (const event of events) { const next = coverageTransition(state, event); state = next.state; effects.push(...next.effects); }
  return { state, effects };
};
const ids = new Set(['a', 'b']);
const covered = coverageTransition(COVERAGE_NONE, { type: 'cover', ids }).state;

test('cover: none -> covered with the ids; an empty cover is none', () => {
  assert.deepEqual(covered, { phase: 'covered', ids });
  assert.equal(coverageTransition(COVERAGE_NONE, { type: 'cover', ids: new Set() }).state, COVERAGE_NONE);
  assert.equal(coverageTransition(covered, { type: 'cover', ids: new Set() }).state, COVERAGE_NONE);
});

test('a completed round by a reader with nothing queued starts the backfill while the snapshot is verified', () => {
  const next = coverageTransition(covered, { type: 'round-ok', reader: true, queued: false, verifying: true });
  assert.deepEqual(next, { state: { phase: 'backfilling', ids }, effects: ['backfill'] });
});

test('a non-reader, a queued round or a trusted snapshot keeps the cover and starts nothing', () => {
  for (const event of [{ type: 'round-ok', reader: false, queued: false, verifying: true }, { type: 'round-ok', reader: true, queued: true, verifying: true },
    { type: 'round-ok', reader: true, queued: false, verifying: false }]) {
    assert.deepEqual(coverageTransition(covered, event), { state: covered, effects: [] });
  }
});

test('a successful backfill by a reader clears the cover (held)', () => {
  const { state, effects } = run(covered, { type: 'round-ok', reader: true, verifying: true }, { type: 'backfill-done', ids, ok: true, reader: true });
  assert.equal(state, COVERAGE_HELD);
  assert.deepEqual(effects, ['backfill']);
});

test('a failed backfill, or one ending while not a reader, returns to covered (never drops the cover)', () => {
  for (const done of [{ ok: false, reader: true }, { ok: true, reader: false }, { ok: false, reader: false }]) {
    const { state } = run(covered, { type: 'round-ok', reader: true, verifying: true }, { type: 'backfill-done', ids, ...done });
    assert.deepEqual(state, { phase: 'covered', ids });
    // ... and a later round by a reader backfills again.
    assert.deepEqual(coverageTransition(state, { type: 'round-ok', reader: true, verifying: true }).effects, ['backfill']);
  }
});

test('rounds during a backfill start no second one; a stale backfill result is ignored', () => {
  const backfilling = coverageTransition(covered, { type: 'round-ok', reader: true, verifying: true }).state;
  assert.deepEqual(coverageTransition(backfilling, { type: 'round-ok', reader: true, verifying: true }), { state: backfilling, effects: [] });
  const other = new Set(['c']);
  const recovered = coverageTransition(backfilling, { type: 'cover', ids: other }).state;
  assert.deepEqual(coverageTransition(recovered, { type: 'backfill-done', ids, ok: true, reader: true }).state, recovered);
  assert.equal(coverageTransition({ phase: 'backfilling', ids: other }, { type: 'backfill-done', ids, ok: true, reader: true }).state.phase, 'backfilling');
});

test('a rejected snapshot drops its cover and asks for a mailbox round', () => {
  assert.deepEqual(coverageTransition(covered, { type: 'rejected' }), { state: COVERAGE_NONE, effects: ['round'] });
  const backfilling = coverageTransition(covered, { type: 'round-ok', reader: true, verifying: true }).state;
  assert.deepEqual(coverageTransition(backfilling, { type: 'rejected' }), { state: COVERAGE_NONE, effects: ['round'] });
  for (const state of [COVERAGE_NONE, COVERAGE_HELD]) assert.deepEqual(coverageTransition(state, { type: 'rejected' }), { state, effects: [] });
});

test('held and none ignore rounds and backfill results', () => {
  for (const state of [COVERAGE_NONE, COVERAGE_HELD]) {
    assert.deepEqual(run(state, { type: 'round-ok', reader: true, verifying: true }, { type: 'backfill-done', ids, ok: true, reader: true }), { state, effects: [] });
  }
});

test('after the fast path: a backfill that left covered envelopes unheld keeps the cover (complete: false)', () => {
  const backfilling = coverageTransition(covered, { type: 'round-ok', reader: true, verifying: true }).state;
  const incomplete = coverageTransition(backfilling, { type: 'backfill-done', ids, ok: true, reader: true, complete: false });
  assert.deepEqual(incomplete, { state: { phase: 'covered', ids }, effects: [] });
  assert.equal(coverageTransition(backfilling, { type: 'backfill-done', ids, ok: true, reader: true, complete: true }).state, COVERAGE_HELD);
});

test('an explicit audit backfills a trusted snapshot\'s cover (a reader only, once)', () => {
  const { state, effects } = run(covered, { type: 'round-ok', reader: true, verifying: false }, { type: 'audit', reader: true });
  assert.deepEqual(state, { phase: 'backfilling', ids });
  assert.deepEqual(effects, ['backfill']);
  assert.deepEqual(coverageTransition(state, { type: 'audit', reader: true }), { state, effects: [] });
  assert.deepEqual(coverageTransition(covered, { type: 'audit', reader: false }), { state: covered, effects: [] });
  for (const other of [COVERAGE_NONE, COVERAGE_HELD]) assert.deepEqual(coverageTransition(other, { type: 'audit', reader: true }), { state: other, effects: [] });
});
