import assert from 'node:assert/strict';
import test from 'node:test';
import { createAheadTrials } from '../../docs/tutorial/templates/desktop/start-ahead.ts';

test('one trial for each key while nothing changed', async () => {
  const trial = createAheadTrials();
  let runs = 0;
  const count = async () => { runs++; };
  await Promise.all([trial('python3 80x24', count), trial('python3 80x24', count)]);
  await trial('python3 80x24', count);
  assert.equal(runs, 1);
  await trial('python3 120x40', count);
  assert.equal(runs, 2, 'another size is another start');
});

test('a failed trial is told, and forgotten', async () => {
  const told: unknown[] = [];
  const trials = createAheadTrials(error => told.push(error));
  let runs = 0;
  const trial = async () => { if (runs++ === 0) throw Error('no content'); };
  await trials('k', trial);
  await trials('k', trial);
  assert.equal(runs, 2);
  assert.equal(told.length, 1);
});
