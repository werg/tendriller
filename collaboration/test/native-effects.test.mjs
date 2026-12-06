import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, rm, lstat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { serialize } from 'node:v8';
import { NativeBytesStore } from '@chronolog/peer-session/native';
import { createEffectDispatcher } from '../effects.mjs';
import { certifiedEffect, receiptFor, uncooperativeContract } from './effects-fixture.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'effect-release-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return join(root, 'effects.sqlite');
}

test('lost provider receipts survive native reopen and reconcile without another provider action', async t => {
  const f = await certifiedEffect(t), path = await fixture(t);
  let store = await NativeBytesStore.open(path), calls = 0, providerKey;
  t.after(() => store.close());
  let effects = createEffectDispatcher({ store, owner: f.owner, sink: { contract: uncooperativeContract,
    dispatch: async request => { calls++; providerKey = request.idempotencyKey; throw Error('accepted, reply lost'); },
    lookup: async () => ({ kind: 'unknown' }) } });
  assert.equal((await effects.execute({release:f.release})).status, 'outcomeUnknown');
  assert.match(providerKey, /^[a-f0-9]{64}$/u);
  if (process.platform !== 'win32') assert.equal((await lstat(path)).mode & 0o777, 0o600);
  await store.close(); store = await NativeBytesStore.open(path);
  const sink = { contract: uncooperativeContract, dispatch: async () => { calls++; return receiptFor(f.release); },
    lookup: async request => { assert.equal(request.idempotencyKey, providerKey); return { kind: 'unknown' }; } };
  effects = createEffectDispatcher({ store, owner: f.owner, sink });
  assert.equal((await effects.execute({release:f.release})).status, 'outcomeUnknown'); assert.equal(calls, 1);
  effects = createEffectDispatcher({ store, owner: f.owner, sink: { ...sink,
    lookup: async () => ({ kind: 'found', receipt: receiptFor(f.release, { providerReceipt: 'already-sent' }) }) } });
  assert.equal((await effects.execute({release:f.release})).status, 'completed'); assert.equal(calls, 1);
  assert.equal((await effects.inspect(f.release.record.effectId)).receipt.result.providerReceipt, 'already-sent');
  assert.equal((await effects.list({ status: 'completed' })).records.length, 1);
  await assert.rejects(effects.execute({release:{...f.release,record:{...f.release.record,payload:{amount:18}}}}), {code:'EFFECT_RELEASE_NOT_VERIFIED'});
});

test('separate native workers share the atomic delivery fence and preserve terminal receipts', async t => {
  const f = await certifiedEffect(t), path = await fixture(t);
  const store = await NativeBytesStore.open(path);
  t.after(() => store.close());
  await assert.rejects(() => NativeBytesStore.open(path), { code: 'BYTES_STORE_IN_USE' });
  let calls = 0, complete, start;
  const waiting = new Promise(resolve => { complete = resolve; }), entered = new Promise(resolve => { start = resolve; });
  const sink = { contract: uncooperativeContract, lookup: async () => ({ kind: 'absent' }),
    dispatch: async () => { calls++; start(); await waiting; return receiptFor(f.release); } };
  const a = createEffectDispatcher({ store, owner: f.owner, sink });
  const b = createEffectDispatcher({ store, owner: f.owner, sink });
  const pending = a.execute({release:f.release}); await entered;
  assert.equal((await b.execute({release:f.release})).status, 'dispatching'); assert.equal(calls, 1);
  complete(); assert.equal((await pending).status, 'completed');
  assert.equal((await b.execute({release:f.release})).status, 'completed'); assert.equal(calls, 1);
  assert.throws(() => createEffectDispatcher({ store: { get() {}, put() {} }, owner: f.owner, sink }), { code: 'EFFECT_ATOMIC_STORE_REQUIRED' });
  const changed = createEffectDispatcher({ store, owner: f.owner, sink: { ...sink,
    contract: { ...uncooperativeContract, id: 'different-provider-contract' } } });
  await assert.rejects(changed.execute({release:f.release}), { code: 'EFFECT_SINK_CONTRACT_CHANGED' });
});

test('abrupt process loss retains a certified dispatch and recovers only through its original receipt', { timeout: 15_000 }, async t => {
  const f = await certifiedEffect(t), path = await fixture(t);
  const source = [
    "import { deserialize } from 'node:v8';",
    "import { readFile } from 'node:fs/promises';",
    "import { NativeBytesStore } from '@chronolog/peer-session/native';",
    "import { MemoryBytesStore } from '@chronolog/peer-session/kernel';",
    "import { createApplicationSession,openApplicationDevice } from '@chronolog/peer-session';",
    'import {createEffectDispatcher,createSessionEffects} from '+JSON.stringify(new URL('../effects.mjs',import.meta.url).href)+';',
    "const input=deserialize(await readFile(process.env.TENDRILLER_EFFECT_TEST_FILE));",
    'const device=await openApplicationDevice({store:new MemoryBytesStore(),create:true});',
    'const session=await createApplicationSession({device,genesis:input.source.genesis,casNodes:input.source.casNodes});',
    'await session.mergeFacts(input.source.facts);',
    'const sourceEffects=createSessionEffects(session),checked=await sourceEffects.release(input.effectId);',
    "if(checked.kind!=='released')throw Error(JSON.stringify(checked));",
    'const store=await NativeBytesStore.open(input.path);',
    'setInterval(()=>{},1000);',
    "await createEffectDispatcher({store,owner:sourceEffects.owner,now:()=>0,dispatchTimeoutMs:1000,sink:{contract:input.contract,lookup:async()=>({kind:'unknown'}),",
    "dispatch:async()=>{process.stdout.write('dispatching\\n');return new Promise(()=>{});}}}).execute({release:checked.release});",
  ].join('\n');
  const inputPath=path+'.source';
  await writeFile(inputPath,serialize({path,source:f.source,effectId:f.release.record.effectId,contract:uncooperativeContract}),{mode:0o600});
  const child=spawn(process.execPath,['--input-type=module','-e',source],{
    cwd:new URL('../..',import.meta.url),env:{...process.env,TENDRILLER_EFFECT_TEST_FILE:inputPath},stdio:['ignore','pipe','pipe'],
  });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); });
  let error = ''; child.stderr.on('data', data => { error += data; });
  const closed = once(child, 'close');
  await Promise.race([once(child.stdout, 'data'), closed.then(() => { throw Error(error); })]);
  child.kill('SIGKILL'); assert.equal((await closed)[1], 'SIGKILL');
  const store = await NativeBytesStore.open(path); t.after(() => store.close());
  let sends = 0;
  const effects = createEffectDispatcher({ store, owner: f.owner, now: () => 2000, sink: {
    contract: uncooperativeContract, dispatch: async () => { sends++; return receiptFor(f.release); },
    lookup: async () => ({ kind: 'found', receipt: receiptFor(f.release, { providerReceipt: 'recovered' }) }),
  } });
  assert.equal((await effects.inspect(f.release.record.effectId)).status, 'dispatching');
  assert.equal((await effects.execute({release:f.release})).status, 'completed'); assert.equal(sends, 0);
});
