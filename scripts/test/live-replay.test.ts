// A live game played back from the log (docs/tutorial/templates/desktop/live-replay.ts): which
// stretch a moment is in, and the part of its inputs that leads there.
import assert from 'node:assert/strict';
import test from 'node:test';
import { gameClock, rowsBetween, stretchAt } from '../../docs/tutorial/templates/desktop/live-replay.ts';
import type { Stretch } from '../../docs/tutorial/templates/desktop/live-runs.ts';

const stretch = (from: number, to: number): Stretch => ({ from, to, runs: [], digest: '', atMs: 0, author: null, id: String(from), before: null, root: null, frame: null });

test('the inputs between two ticks are cut out of a stretch, and nothing is there outside it', () => {
  const runs = [[3, ['a', '-']], [2, ['b', '-']], [5, ['-', 'c']]] as const;
  assert.deepEqual(rowsBetween(runs, 100, 100, 110), runs);
  assert.deepEqual(rowsBetween(runs, 100, 102, 106), [[1, ['a', '-']], [2, ['b', '-']], [1, ['-', 'c']]]);
  assert.deepEqual(rowsBetween(runs, 100, 104, 104), []);
  assert.deepEqual(rowsBetween(runs, 100, 110, 120), []);
});

test("a moment is in the stretch that leads to it; the run's first tick is in the first one, a tick past the log in none", () => {
  const all = [stretch(0, 240), stretch(240, 480)];
  assert.equal(stretchAt(all, 0), all[0]);
  assert.equal(stretchAt(all, 240), all[0], 'the end of a stretch, checked against its digest');
  assert.equal(stretchAt(all, 241), all[1]);
  assert.equal(stretchAt(all, 481), null);
});

test('time is told in minutes and seconds', () => {
  assert.deepEqual([gameClock(0, 35), gameClock(35 * 65, 35), gameClock(-3, 35)], ['0:00', '1:05', '0:00']);
});
