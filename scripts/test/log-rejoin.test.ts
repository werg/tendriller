// A member that never got a key joins again (session/log-rejoin.ts). Late joins against a real log: log-page-open.test.ts.
import test from 'node:test';
import assert from 'node:assert/strict';
import { joinAgainWithoutKeys } from '../../session/log-rejoin.ts';

type App = Parameters<typeof joinAgainWithoutKeys>[0];
/** A member of one group whose key it holds once `keyed` is true. */
function member() {
  const state = { keyed: false, waited: [] as number[] };
  const groups = new Map([['page', { epochs: new Map([[1, {}]]) }]]);
  const app = {
    status: { phase: 'open' }, isMember: () => true, holdsGroup: () => true, keyrings: () => [{}],
    session: { authority: { latest: () => ({ registers: { groups } }) }, getGroupKey: () => (state.keyed ? new Uint8Array(32) : null) },
  } as unknown as App;
  return { app, state, options: { waits: { central: [1, 2, 3], others: [4] }, wait: async (ms: number) => { state.waited.push(ms); } } };
}

test('a join that does not get through does not end the tries', async () => {
  const { app, state, options } = member();
  let joins = 0;
  assert.equal(await joinAgainWithoutKeys(app, async () => { if (++joins < 3) throw Object.assign(Error('no answer'), { code: 'host_unreachable' }); state.keyed = true; }, options), 3);
  assert.equal(joins, 3);
  assert.deepEqual(state.waited, [1, 2, 3]);
});

test('without a key after the last try, its failure is said', async () => {
  const { app, options } = member();
  let joins = 0;
  await assert.rejects(joinAgainWithoutKeys(app, async () => { throw Error(`refused ${++joins}`); }, options), /refused 3/u);
  const quiet = member();
  assert.equal(await joinAgainWithoutKeys(quiet.app, async () => {}, quiet.options), 3, 'a join that got through and brought nothing is no failure');
});
