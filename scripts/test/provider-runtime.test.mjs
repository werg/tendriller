import test from 'node:test';
import assert from 'node:assert/strict';
import { processScheduler, processWake } from '../../docs/tutorial/shared/helpers/process-scheduler.mjs';
import { nativeJets } from '../../docs/tutorial/shared/helpers/native-jets.mjs';
import { bundleReceipt } from '../../tools/cli/lib/page-derivation.mjs';

test('autonomous continuations sleep, fence replacements and resume exactly once on readiness', async () => {
  const proc = {
    pid: 'p',
    status: 'waiting',
    nextDeadlineMs: 50,
    incarnation: 2,
    checkpointRoot: 'head',
    pendingContinuation: { incarnation: 2, checkpointRoot: 'head', stepId: 'step' },
  };
  const calls = [];
  let now = 40,
    timer;
  const lane = processScheduler({
    dispatch: (args) => calls.push(args),
    now: () => now,
    onError: assert.fail,
    set: (cb, ms) => {
      timer = { cb, ms };
    },
    clear: () => {
      timer = null;
    },
  });
  lane.update({ p: proc });
  assert.equal(timer.ms, 10);
  assert.equal(processWake({ ...proc, httpRequest: {} }, 50), null, 'HTTP is externally owned');
  assert.equal(processWake({ ...proc, incarnation: 3 }, 50), null, 'incarnation must match');
  assert.equal(processWake({ ...proc, checkpointRoot: 'other' }, 50), null, 'checkpoint must match');
  assert.equal(processWake({ ...proc, inbox: ['wake'] }, 50).args.deadlineMs, undefined, 'inbox wins');
  now = 50;
  timer.cb();
  lane.update({});
  await Promise.resolve();
  assert.equal(calls.length, 0);
  lane.update({ p: proc });
  lane.update({ p: proc });
  await Promise.resolve();
  assert.deepEqual(calls, [
    {
      pid: 'p',
      deadlineMs: 50,
      fence: { incarnation: 2, expectedCheckpointRoot: 'head', consumedStepId: 'step' },
    },
  ]);
  lane.update({ p: { ...proc, status: 'killed' } });
  lane.close();
  assert.equal(timer, null);
});

test('native jet selection requires host configuration and pinned programs', async () => {
  assert.equal(await nativeJets({}), undefined);
  await assert.rejects(
    nativeJets({ CHRONOLOG_WASI_JET: 'app.mjs', CHRONOLOG_WASI_PROGRAMS: 'a'.repeat(64) }),
    /absolute/
  );
  await assert.rejects(
    nativeJets({
      CHRONOLOG_WASI_JET: '/local',
      CHRONOLOG_WASI_PROGRAMS: 'a'.repeat(64),
      CHRONOLOG_JET_AUDIT_RATE: '2',
    }),
    /audit rate/
  );
});

test('publisher bundle receipts bind bytes, omit timestamps and reserve their own path', async () => {
  const options = { engine: 'native-esbuild', version: '1', source: 'commit' };
  const a = { path: 'a', bytes: new TextEncoder().encode('abc') },
    b = { path: 'b', bytes: new Uint8Array() };
  const receipt = await bundleReceipt([a, b], options);
  assert.equal(receipt.authority, 'release-publisher');
  assert.equal(receipt.outputs[0].sha256, 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.deepEqual(await bundleReceipt([b, a], options), receipt);
  await assert.rejects(bundleReceipt([{ ...a, path: 'tendriller-build.json' }], options), /reserved/);
});

test('wake observations compare only an adjacent retained, effect-free continuation once per scope',async()=>{
  const {wakeObserver}=await import('../../docs/tutorial/shared/helpers/process-scheduler.mjs');
  const base={step:2,checkpointRoot:'before'}, after={step:3,checkpointRoot:'after',timeMs:45,ramRoot:'ram',frame:{count:1},stdout:'ok'};
  const proc={...base,pid:'daemon',descriptorRef:'guest',incarnation:4,status:'waiting',
    pendingContinuation:{stepId:'second',incarnation:4,checkpointRoot:'before'},nextDeadlineMs:45};
  const {args}=processWake(proc,45);
  const submission={updates:[{input:{arguments:args}}],operationId:'same',authorTimeMs:45};
  const next={...proc,...after,stepHistory:[base,after]};
  const results=[];
  let calls=0;
  const observe=wakeObserver({simulate:async(scope,input)=>{
    assert.deepEqual(input,submission);
    calls++;
    return {outcomes:[{outcome:'accepted'}],states:{procs:{procs:{daemon:next},staged:scope==='effects'?{topics:{write:true}}:null}}};
  },onResult:r=>results.push(r)});
  assert.equal(observe({...proc,incarnation:5},submission,'shared'),undefined);
  await observe(proc,submission,'shared')(next);
  assert.equal(observe(proc,submission,'shared'),undefined);
  await observe(proc,submission,'private')({...next,stepHistory:[base,{...after,stdout:'oops'}]});
  await observe(proc,submission,'effects')(next);
  await observe(proc,submission,'stale')({...next,incarnation:5});
  assert.equal(calls,4);
  assert.deepEqual(results.map(r=>r.outcome),['replayed','different']);
});
