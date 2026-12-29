import assert from 'node:assert/strict';
import test from 'node:test';
import { createShellWarmer } from '../../docs/tutorial/templates/desktop/terminal-launcher.ts';

const session = { extensions: { call: async () => ({}) } } as unknown as Parameters<typeof createShellWarmer>[0]['session'];
const settle = () => new Promise(done => setImmediate(done));

test('a terminal runs ahead once for its branch, and again after a failure', async () => {
  const ran: unknown[] = [], errors: string[] = [];
  let fail = true;
  const warm = createShellWarmer({
    session, savesData: () => false, isHidden: () => false,
    onError: (_error, operation) => errors.push(operation),
    runAhead: async branch => { ran.push(branch); if (fail) throw new Error('no'); },
  });
  warm(null);
  warm('branch', { prefetchOnly: true });
  await settle();
  assert.deepEqual(ran, [], 'nothing runs without a branch, or where only content is to be fetched');
  warm('branch');
  await settle();
  assert.deepEqual([ran, errors], [['branch'], ['Running ahead of the terminal']]);
  fail = false;
  warm('branch');
  warm('branch');
  await settle();
  warm('branch');
  await settle();
  assert.deepEqual(ran, ['branch', 'branch']);
});

test('a page that saves data runs nothing ahead', async () => {
  let ran = 0;
  createShellWarmer({ session, savesData: () => true, isHidden: () => false, runAhead: async () => { ran++; } })('branch');
  await settle();
  assert.equal(ran, 0);
});
