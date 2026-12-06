import test from 'node:test';
import assert from 'node:assert/strict';
import { createEffectDispatcher } from '../effects.mjs';
import { certifiedEffect, receiptFor, uncooperativeContract, MemoryBytesStore } from './effects-fixture.mjs';

test('only an explicitly verified release can authorize provider work; inclusion and provisional flags do not', async t => {
  const f = await certifiedEffect(t), store = new MemoryBytesStore(); let calls = 0;
  const effects = createEffectDispatcher({ store, owner: f.owner, sink: { contract: uncooperativeContract,
    dispatch: async () => { calls++; return receiptFor(f.release); }, lookup: async () => ({ kind: 'absent' }) } });
  for (const release of [structuredClone(f.release), { finalized: true, materialized: { outcome: 'accepted' } }, { allowProvisionalEffects: true }])
    await assert.rejects(effects.execute({release}), { code: 'EFFECT_RELEASE_NOT_VERIFIED' });
  assert.equal(calls, 0); assert.equal((await effects.list()).records.length, 0);
  assert.equal((await effects.execute({release:f.release})).status, 'completed'); assert.equal(calls, 1);
});

test('a completed provider receipt wins a concurrent late dispatch failure and is never replaced', async t => {
  const f = await certifiedEffect(t), store = new MemoryBytesStore();
  let rejectDispatch, started, clock = 0;
  const entered = new Promise(resolve => { started = resolve; });
  const effects = createEffectDispatcher({ store, owner: f.owner, now: () => clock, sink: {
    contract: uncooperativeContract,
    dispatch: async request => { assert.equal(request.effectId, f.release.record.effectId); started();
      return new Promise((_, reject) => { rejectDispatch = reject; }); },
    lookup: async () => ({ kind: 'found', receipt: receiptFor(f.release, { receiptId: 'retained' }) }),
  } });
  const pending = effects.execute({release:f.release}); await entered;
  clock = 40_000;
  const recovered = await effects.execute({release:f.release}); rejectDispatch(Error('late transport failure'));
  const original = await pending;
  assert.equal(original.status, 'completed'); assert.deepEqual(original.receipt, recovered.receipt);
  assert.equal((await effects.inspect(original.effectId)).status, 'completed');
});

test('uncertain uncooperative delivery remains reviewable, retains its identity and never silently redispatches', async t => {
  const f = await certifiedEffect(t); let sends = 0;
  const effects = createEffectDispatcher({ store: new MemoryBytesStore(), owner: f.owner, sink: {
    contract: uncooperativeContract, dispatch: async () => { sends++; throw Error('provider accepted but receipt was lost'); },
    lookup: async () => ({ kind: 'unknown' }),
  } });
  assert.equal((await effects.execute({release:f.release})).status, 'outcomeUnknown');
  assert.equal((await effects.execute({release:f.release})).status, 'outcomeUnknown'); assert.equal(sends, 1);
  const page = await effects.list({ status: 'outcomeUnknown', limit: 1 });
  assert.equal(page.records.length, 1); assert.equal(page.records[0].effectId, f.release.record.effectId);
  await assert.rejects(effects.execute({release:{...f.release,record:{...f.release.record,payload:{amount:99}}}}), {code:'EFFECT_RELEASE_NOT_VERIFIED'});
  assert.equal(sends, 1);
});
