import test from 'node:test';
import { fake } from '../../../scripts/test/helpers/fake.mjs';
import assert from 'node:assert/strict';
import { qualifyFirstAppNetwork } from './first-app.mjs';

/** @typedef {Awaited<ReturnType<typeof import('./scenarios.mjs').runNetworkScenario>>} NetworkReport */
test('an initial sync failure keeps the original error, an unsuccessful report and cleans up once, reaching nothing else', async () => {
  const failure = Error('LOG_SYNC_TIMEOUT');
  const frame = {};
  let faultCleanup = 0;
  const actions = [];
  const registration = { dispose: async () => {} };
  const page = {
    url: () => 'https://example.invalid/', mainFrame: () => frame,
    evaluate: async () => null, on() {}, off() {},
    exposeBinding: async () => registration, addInitScript: async () => registration,
    context: () => ({ setOffline: async () => {}, newCDPSession: async () => ({ send: async () => {}, detach: async () => {} }) }),
  };
  const started = Date.now();
  await assert.rejects(qualifyFirstAppNetwork(fake({
    page, profile: 'offline', faults: ({ close: async () => { faultCleanup++; } }),
    // Any call beyond the initial sync wait would require the real app/UI.
    expect: () => assert.fail('must not reach scenario or application checks'),
    peer: { request: async action => { actions.push(action); if (action === 'sync-wait') throw failure; assert.fail(`unexpected ${action}`); } },
    transportCounters: async () => assert.fail('the initial wait reads no host counters'),
  })), (/** @type {Error & { networkReport: NetworkReport }} */ error) => {
    assert.equal(/** @type {unknown} */ (error), failure);
    const report = error.networkReport;
    assert.equal(report.success, false);
    assert.equal(report.syncWaits.length, 1);
    assert.ok(Date.parse(report.syncWaits[0].started) >= started - 1000);
    assert.equal(report.syncWaits[0].elapsedMs, undefined, 'the wait never completed');
    assert.ok(report.timeline.items.some(item => item.event === 'failure'));
    return true;
  });
  assert.deepEqual(actions, ['sync-wait']);
  assert.equal(faultCleanup, 1);
});
