// The Desktop's "paused after its step batch" notice (templates/desktop/process-views.mjs) reads
// the real coprocessor's status events.
import assert from 'node:assert/strict';
import test from 'node:test';
import { createProcessCoprocessor } from '@chronolog/wasm-os/proc-coprocessor';
import { coprocessorPaused } from '../../docs/tutorial/templates/desktop/process-views.mjs';

// Ticks once to use the single step of the budget, then once more
const lastStatus = async proc => {
  const seen = [];
  const coprocessor = createProcessCoprocessor({ pid: 'p1', peerId: 'tab', maxQuanta: 1, getProc: async () => proc,
    stepProc: async () => ({ stepped: true, yielded: false, proc }), onStatus: status => seen.push(status) });
  await coprocessor.tick();
  await coprocessor.tick();
  coprocessor.stop();
  return seen.at(-1);
};

test('a yielded process past the step budget is paused; a settled one is not', async () => {
  assert.equal(coprocessorPaused(await lastStatus({ status: 'yielded', step: 3 })), true);
  assert.equal(coprocessorPaused(await lastStatus({ status: 'waiting', step: 3 })), false);
});
