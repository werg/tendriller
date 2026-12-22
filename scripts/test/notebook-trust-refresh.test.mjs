// A notebook asks the Desktop for each cell's trust badge, and the answer reads what this browser has
// checked. When that changes (a Verify, a proof check, a step this browser ran or checked) the Desktop says so in the
// status it pushes (`trustEpoch`), and the notebook asks again; a claimed step or a fold changes no badge, so it says nothing.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createTrustWatch, notebookKernels } from '../../docs/tutorial/templates/desktop/notebook-host.mjs';

const tick = (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
const refuse = async () => { throw Error('not used'); };
const hostOf = extra => notebookKernels({ programs: () => ({}), read: async () => ({ proc: null }), simulate: refuse, submit: refuse, ...extra });

/** A clock of our own: `fire()` runs the one timer that is set. */
function timers() {
  let pending = null;
  return {
    setTimer: fn => { pending = fn; return fn; },
    clearTimer: timer => { if (pending === timer) pending = null; },
    get set() { return pending !== null; },
    async fire() { const fn = pending; pending = null; fn(); await tick(); },
  };
}

test('what this browser checked changing reaches a notebook window as a higher trustEpoch in the status it holds', async () => {
  const kernelFor = hostOf();
  const statuses = [], byKernel = [];
  kernelFor.subscribeStatus('shared', { winId: 'w1' }, status => statuses.push(status));
  kernelFor.subscribeStatus('private', 'nb-w1-1', status => byKernel.push(status));
  await tick(5);
  assert.deepEqual([statuses.at(-1).trustEpoch, byKernel.at(-1).trustEpoch], [0, 0], 'a window with no kernel yet is told the epoch too');
  statuses.length = 0;
  byKernel.length = 0;

  kernelFor.trustChanged();
  await tick(5);
  assert.equal(statuses.at(-1)?.trustEpoch, 1, 'a window is told what this browser checked has changed');
  assert.equal(byKernel.at(-1)?.trustEpoch, 1, 'so is one that follows a kernel');
  kernelFor.trustChanged();
  await tick(5);
  assert.equal(statuses.at(-1).trustEpoch, 2, 'each change is a higher epoch');
  const asked = await kernelFor({ id: 'w1' }, 'private')({ op: 'status', pid: 'nb-w1-1' });
  assert.equal(asked.trustEpoch, 2, 'a status asked for says it too');
});

test('a Verify or proof check ending, or a folded step this browser ran or checked, tells the notebook; a claimed step does not', async () => {
  let counters = { executedSteps: 0, verifiedSteps: 0, provenSteps: 0, overturnedSteps: 0, pendingSteps: 0, trustedSteps: 0, foldedFacts: 0 };
  let ended = () => {};
  const kernelFor = hostOf({ checks: { costs: async () => counters, delayMs: 5, onChecked: fn => { ended = fn; return () => {}; } } });
  const seen = [];
  kernelFor.subscribeStatus('shared', { winId: 'w1' }, status => seen.push(status.trustEpoch));
  await tick(10);
  const epoch = () => seen.at(-1);
  assert.equal(epoch(), 0);

  // The log changed and the first look only sets what later ones are compared with
  kernelFor.notifyProcessChange();
  await tick(30);
  assert.equal(epoch(), 0, 'the first look is no change');
  counters = { ...counters, trustedSteps: 4, foldedFacts: 9 };
  kernelFor.notifyProcessChange();
  await tick(30);
  assert.equal(epoch(), 0, 'steps trusted and facts folded change no badge');
  counters = { ...counters, verifiedSteps: 1 };
  kernelFor.notifyProcessChange();
  await tick(30);
  assert.equal(epoch(), 1, 'a step this browser ran again changes the badges that read it');
  kernelFor.notifyProcessChange();
  await tick(30);
  assert.equal(epoch(), 1, 'the same counters are no news');

  // A Verify or proof check that ended: whatever it found
  ended();
  await tick(30);
  assert.equal(epoch(), 2, 'a Verify that ends tells the notebook, found or not');

  // The page gives the host what this browser checked and when a check ends (demand.mjs onChecked)
  const page = readFileSync(new URL('../../docs/tutorial/templates/desktop/page.mjs', import.meta.url), 'utf8');
  assert.match(page, /checks: \{ costs: \(\) => demand\.costs\(\), onChecked: fn => demand\.onChecked\(fn\) \}/u, 'the page hands the notebook host its checks');
});

test('the watch looks once the log has been quiet, only at what a badge reads, and never before it has a baseline', async () => {
  const clock = timers();
  let counters = { executedSteps: 1, verifiedSteps: 0, provenSteps: 0, overturnedSteps: 0, pendingSteps: 0, trustedSteps: 0 };
  let reads = 0, changes = 0;
  const watch = createTrustWatch({ costs: async () => { reads++; return counters; }, onChange: () => { changes++; }, ...clock });

  watch.poke();
  watch.poke();
  assert.equal(clock.set, true);
  await clock.fire();
  assert.deepEqual([reads, changes], [1, 0], 'pokes while the log changes are one look, and the first look is a baseline');
  assert.equal(clock.set, false);

  for (const [name, news] of [['trustedSteps', false], ['foldedFacts', false], ['executedSteps', true], ['verifiedSteps', true], ['provenSteps', true],
    ['overturnedSteps', true], ['pendingSteps', true]]) {
    changes = 0;
    counters = { ...counters, [/** @type {any} */ (name)]: (counters[/** @type {any} */ (name)] ?? 0) + 1 };
    watch.poke();
    await clock.fire();
    assert.equal(changes, news ? 1 : 0, `${name}: ${news ? 'a badge reads it' : 'no badge reads it'}`);
  }

  // Ending a check tells at once, whatever the counters say, and what it changed is not news at the next look
  changes = 0;
  counters = { ...counters, verifiedSteps: counters.verifiedSteps + 5 }; // what the Verify did
  watch.checked();
  assert.equal(changes, 1, 'a check that ended tells at once');
  await tick(5);
  watch.poke();
  await clock.fire();
  assert.equal(changes, 1, 'what the check changed is read once, not told again');

  // A counter that cannot be read tells nothing, and a stopped watch nothing at all
  const broken = createTrustWatch({ costs: async () => { throw Error('gone'); }, onChange: () => { changes++; }, ...clock });
  changes = 0;
  broken.poke();
  await clock.fire();
  assert.equal(changes, 0, 'an unreadable counter is no change');
  watch.stop();
  watch.poke();
  watch.checked();
  assert.deepEqual([clock.set, changes], [false, 0], 'a stopped watch looks at and tells nothing');
});
