// A notebook asks the Desktop for each cell's trust badge, and the answer reads what this browser has
// checked. When that changes (a Verify, a proof check, a step this browser ran or checked) the Desktop says so in the
// status it pushes (`trustEpoch`), and the notebook asks again; a claimed step or a fold changes no badge, so it says nothing.
import assert from 'node:assert/strict';
import test from 'node:test';
import { notebookKernels } from '../../docs/tutorial/templates/desktop/notebook-host.ts';

type KernelHostOptions = Parameters<typeof notebookKernels>[0];

interface KernelStatus {
  trustEpoch?: number;
}

const tick = (ms = 0): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));
const refuse = async (): Promise<never> => { throw Error('not used'); };
const hostOf = (extra: Partial<KernelHostOptions> = {}) =>
  notebookKernels({ programs: () => ({}), read: async () => ({ proc: null }), simulate: refuse, submit: refuse, ...extra });

test('what this browser checked changing reaches a notebook window as a higher trustEpoch in the status it holds', async () => {
  const kernelFor = hostOf();
  const statuses: KernelStatus[] = [];
  const byKernel: KernelStatus[] = [];
  kernelFor.subscribeStatus('shared', { winId: 'w1' }, (status: KernelStatus) => statuses.push(status));
  kernelFor.subscribeStatus('private', 'nb-w1-1', (status: KernelStatus) => byKernel.push(status));
  await tick(5);
  assert.deepEqual([statuses.at(-1)?.trustEpoch, byKernel.at(-1)?.trustEpoch], [0, 0], 'a window with no kernel yet is told the epoch too');
  statuses.length = 0;
  byKernel.length = 0;

  kernelFor.trustChanged();
  await tick(5);
  assert.equal(statuses.at(-1)?.trustEpoch, 1, 'a window is told what this browser checked has changed');
  assert.equal(byKernel.at(-1)?.trustEpoch, 1, 'so is one that follows a kernel');
  kernelFor.trustChanged();
  await tick(5);
  assert.equal(statuses.at(-1)?.trustEpoch, 2, 'each change is a higher epoch');
  const asked = await kernelFor({ id: 'w1', kind: 'notebook' }, 'private')({ op: 'status', pid: 'nb-w1-1' }) as { trustEpoch: number };
  assert.equal(asked.trustEpoch, 2, 'a status asked for says it too');
});

test('a Verify or proof check ending, or a folded step this browser ran or checked, tells the notebook; a claimed step does not', async () => {
  let counters = { executedSteps: 0, verifiedSteps: 0, provenSteps: 0, overturnedSteps: 0, pendingSteps: 0, trustedSteps: 0, foldedFacts: 0 };
  let ended: () => void = () => {};
  const kernelFor = hostOf({
    checks: { costs: async () => counters, delayMs: 5, onChecked: (fn: () => void) => { ended = fn; return () => {}; } },
  });
  const seen: (number | undefined)[] = [];
  kernelFor.subscribeStatus('shared', { winId: 'w1' }, (status: KernelStatus) => seen.push(status.trustEpoch));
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
});
