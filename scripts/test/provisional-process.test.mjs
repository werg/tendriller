import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createBuiltinRuntime, machineProvider, LogApplicationSession, LogService, MemoryBytesStore, createLog, createLogIdentity } from '@chronolog/peer-session/log-service';
import {
  putWasmContinuationProgram, putWasiProcV3Descriptor,
  seedStandardModules, WASI_PROC_V3_DESCRIPTOR_FORMAT, WASI_PROC_V3_PROFILE,
} from '@chronolog/peer-session/kernel';
import { resolveWasmArtifact } from '../../tools/cli/lib/wasm-os-runtime.mjs';
import { putProcTreeProgram } from '@chronolog/wasm-os/proc-tree';
import { createProvisionalProcController, buildProcUpdates, PROVISIONAL_SIGNAL_FORMAT } from '../../docs/tutorial/shared/helpers/provisional-proc.mjs';
import { createProcOutbox, planProcOperation, procBasis } from '../../docs/tutorial/shared/helpers/proc-operation.mjs';
import { localSandboxExtensions } from '../../docs/tutorial/shared/helpers/local-sandbox.mjs';

const pid = 'term';
const key = 'process:tab:term';
const frozenNow = 1_755_000_000_000;
const build = (data) => buildProcUpdates(pid, [{ opKind: 'stdin', data }]);

function webStorage() {
  const values = new Map();
  return { getItem: key => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
}

async function makeLog(t, { kilo = false, others = {} } = {}) {
  const identity = createLogIdentity();
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const genesis = await createLog(host, {
    creator: identity, watermarkLagMs: 10,
    domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['procs', 'vfs'], order: 'arrival' }],
  });
  const store = new MemoryBytesStore();
  const open = async (principal = identity, storage = store, policy = { mode: 'execute' }) => {
    const app = await LogApplicationSession.open({
      host, genesis, identity: principal, store: storage, syncIntervalMs: 0,
      builtins: createBuiltinRuntime({ providers: [machineProvider()] }),
      derive: { policy, attest: true },
    });
    t.after(() => app.close());
    await app.sync();
    return app;
  };
  const app = await open();
  const imports = await seedStandardModules(app.cas);
  assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'vfs', module: imports['chronolog/vfs'], imports })).ok, true);
  if (kilo) {
    const bytes = await readFile(resolveWasmArtifact('kilo.continuation.wasm'));
    const manifest = JSON.parse(await readFile(resolveWasmArtifact('kilo.continuation.json'), 'utf8'));
    const program = await putWasmContinuationProgram(app.cas, { ...manifest, bytes }, 'public');
    const descriptorRef = await putWasiProcV3Descriptor(app.cas, {
      format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program,
      maxMemoryBytes: 4 * 1024 * 1024, maxFuel: 8_000_000,
    });
    const binding = await app.session.bindTopic({
      domain: 'os', topic: 'procs', module: await putProcTreeProgram(app.cas), imports,
      config: { derive: { descriptors: [descriptorRef] } },
    });
    assert.equal(binding.ok, true, binding.code);
    await app.sync();
    const launch = await app.write('procs', 'spawn', { command: 'spawn', arguments: {
      pid, descriptorRef, lifecycle: 'resident', wasi: true, entry: '_start',
      argv: ['kilo', '/mnt/saved.txt'], tty: { cols: 60, rows: 20, raw: true },
      halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 8_000_000, quantumFuel: 6_000_000 },
    } }, { operationId: 'launch-kilo', attest: true });
    await app.sync();
    const receipt = await launch.finalized();
    assert.equal(receipt.outcome, 'accepted', receipt.rejectionCode);
  } else {
    const source = `export default {
      reduce(state, tx) {
        const { pid, data, step } = tx.payload.arguments;
        const proc = state.procs[pid];
        const count = proc.step + Number(step);
        const next = { ...proc, step: count, checkpointRoot: 'checkpoint-' + count, stdout: proc.stdout + data };
        const commands = [{ command: 'writeFile', arguments: { path: '/saved.txt', text: next.stdout } }];
        return { ok: true, state: { procs: { ...state.procs, [pid]: next },
          driveOutput: step ? { opId: tx.opId, commands } : null } };
      },
      query(state, query) { return state.procs[query.arguments?.pid ?? query.pid] ?? null; },
    };`;
    const bytes = new TextEncoder().encode(source);
    const module = 'cas:sha256-' + await app.cas.put(bytes, [], 'public');
    assert.equal((await app.session.bindTopic({ domain: 'os', topic: 'procs', module,
      initialState: { procs: { term: { incarnation: 1, step: 0, checkpointRoot: 'checkpoint-0', stdout: '' }, ...others } },
    })).ok, true);
    await app.sync();
  }
  return { app, open, identity, store };
}

async function read(app) {
  const view = await app.readView();
  try {
    return { proc: await view.query('procs', { query: 'get', arguments: { pid } }),
      reads: { procs: view.topicLastOpId('procs'), vfs: view.topicLastOpId('vfs') } };
  } finally { await view.release(); }
}

function outbox(app, storage, submit, onSettled) {
  return createProcOutbox({
    storage, key, scope: app.applicationId, pid, author: app.publicKeyHex,
    lookup: id => app.operations.get(id), retry: id => app.operations.retry(id), submit, onSettled,
  });
}

test('an atomic terminal save survives a lost reply and a reopened log without running Enter twice', async t => {
  const log = await makeLog(t);
  const { app } = log;
  const storage = webStorage();
  const first = await read(app);
  const simulations = [];
  const task = await planProcOperation({
    id: 'proc.enter', scope: app.applicationId, pid, expected: procBasis(first.proc),
    updates: build('hello\n'), authorTimeMs: frozenNow, ordered: true, read: () => read(app),
    simulate: async submission => {
      simulations.push(structuredClone(submission));
      return app.simulate(submission);
    },
  });
  assert.equal(simulations.length, 2);
  assert.deepEqual(simulations.at(-1), task.intent.submission);
  assert.deepEqual(task.intent.submission.updates.map(({ topic, command }) => [topic, command]),
    [['procs', 'deliver'], ['vfs', 'applyFrom']]);
  assert.deepEqual(task.intent.submission.assumes, [
    { topic: 'procs', lastOpId: null }, { topic: 'vfs', lastOpId: null },
  ]);

  const queue = createProcOutbox({
    storage, key, scope: app.applicationId, pid, author: app.publicKeyHex,
    lookup: async () => { throw Error('owner disconnected'); },
    async submit(submission) {
      await app.submit({ ...submission, attest: true });
      throw Error('reply was lost');
    },
  });
  await assert.rejects(queue.send(task), /Process receipt is pending/);
  assert.equal(queue.status().unknown, true);
  assert.equal(storage.getItem(key).includes('hello'), true, 'the exact intent survives an unavailable owner');
  await app.close();

  const reopened = await log.open();
  const settled = [];
  const recovered = outbox(reopened, storage, async () => assert.fail('must use the original signed receipt'), event => settled.push(event));
  await reopened.sync();
  // The retained write may have reached the notary only during this reopen.
  const original = await reopened.operations.get(task.intent.submission.operationId);
  assert.equal((await original.finalized({ signal: AbortSignal.timeout(5000) })).outcome, 'accepted');
  await recovered.recover({ resend: true });
  assert.deepEqual(settled.map(({ id, status }) => [id, status]), [['proc.enter', 'accepted']]);
  assert.equal(recovered.status().pending, 0);
  assert.equal(storage.getItem(key).includes('hello'), false);
  const getSaved = app => app.query('vfs', { query: 'readRange', arguments: { path: '/saved.txt', encoding: 'utf8' } });
  assert.equal((await read(reopened)).proc.step, 1);
  assert.equal((await read(reopened)).proc.stdout, 'hello\n');
  assert.equal((await getSaved(reopened)).text, 'hello\n');
  const replica = await log.open(createLogIdentity(), new MemoryBytesStore());
  assert.deepEqual((await read(replica)).proc, (await read(reopened)).proc);
  assert.deepEqual(await getSaved(replica), await getSaved(reopened));
});

test('missing receipt retries the identical prepared submission and excludes a terminal command at a changed prompt', async t => {
  const { app } = await makeLog(t);
  const storage = webStorage();
  const before = await read(app);
  const options = { scope: app.applicationId, pid, expected: procBasis(before.proc), authorTimeMs: frozenNow,
    ordered: true, read: () => read(app), simulate: submission => app.simulate(submission) };
  const first = await planProcOperation({ ...options, id: 'proc.old', updates: build('original\n') });
  const lost = outbox(app, storage, async () => { throw Error('offline before store'); });
  await assert.rejects(lost.send(first), /Process receipt is pending/);
  assert.equal(lost.status().unknown, true);

  const unrelated = await app.submit({ operationId: 'proc.unrelated', updates: build('peer advanced\n') });
  await app.sync();
  assert.equal((await unrelated.finalized()).outcome, 'accepted');
  let submitted;
  const outcomes = [];
  const recovered = outbox(app, storage, async submission => {
    submitted = structuredClone(submission);
    const ref = await app.submit(submission);
    await app.sync();
    const receipt = await ref.finalized();
    if (receipt.outcome !== 'accepted') throw Error(receipt.rejectionCode);
    return receipt;
  }, event => outcomes.push(event.status));
  await assert.rejects(recovered.recover({ resend: true }), /ASSUMPTION_FAILED|assumption_failed/iu);
  assert.deepEqual(submitted, first.intent.submission);
  assert.deepEqual(outcomes, ['rejected']);
  assert.equal((await read(app)).proc.stdout, 'peer advanced\n');
  await assert.rejects(planProcOperation({ ...options, id: 'proc.changed', updates: build('unsafe suffix\n') }), /proc:prompt_changed/);
});

test('partial probing keeps one continuation step and skips dependencies of rejected input', async () => {
  const observed = [];
  const scratch = localSandboxExtensions({ app: { can: () => true, branch: async () => ({
    async simulate({ updates }) {
      observed.push(updates.map(update => ({ ...update.input.arguments })));
      return { outcomes: updates.map(update => ({ outcome: update.input.arguments.data === 'reject' ? 'rejected' : 'accepted', reason: 'refused' })) };
    },
    async close() {},
  }) } });
  const result = await scratch.methods['sandbox.resolveConflict']({
    pid, authorTimeMs: frozenNow, dependencies: [[], [], [1], [0]],
    opUpdates: ['first', 'reject', 'dependent', 'last'].map(build),
  });
  assert.deepEqual(result.acceptedIndices, [0, 3]);
  assert.equal(result.rejected[1].reason, 'proc:predecessor_refused');
  assert.deepEqual(observed.at(-1).map(({ data, step }) => [data, step]), [['first', false], ['last', true]]);
  assert.ok(observed.every(updates => updates.filter(update => update.step).length === 1));
  assert.ok(observed.every(updates => !updates.some(update => update.data === 'dependent')));
});

test('prompt drafts wait for Enter and can be discarded without a history entry', async t => {
  const events = [];
  const proc = { step: 1, checkpointRoot: 'one' };
  const ctrl = createProvisionalProcController({
    pid, authorId: 'tab', holdForBarrier: true, orderedInput: true,
    debounceMs: 3, maxWaitMs: 5, getCommittedProc: () => proc,
    previewProvisional: async () => ({ proc }),
    commitUpdates: async ({ updates }) => { events.push(updates.map(update => update.input.arguments)); },
  });
  t.after(() => ctrl.destroy());
  ctrl.enqueue({ opKind: 'stdin', data: 'discard this' });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.deepEqual(events, []);
  assert.equal(ctrl.discardDraft(), true);
  ctrl.enqueue({ opKind: 'stdin', data: 'keep' });
  ctrl.enqueue({ opKind: 'resize', cols: 80, rows: 24 });
  ctrl.enqueue({ opKind: 'stdin', data: '\r', barrier: true });
  await ctrl.flush();
  assert.deepEqual(events[0].map(({ data, step }) => [data, step]), [['keep', false], [undefined, false], ['\r', true]]);
});

test('a preview transport failure retains the unsent draft and retries its original identity', async t => {
  const basis = { step: 0, checkpointRoot: 'before' };
  const events = [];
  const plans = [];
  const statuses = [];
  const ctrl = createProvisionalProcController({
    pid, authorId: 'tab', orderedInput: true, getCommittedProc: () => basis,
    previewProvisional: async () => ({ proc: basis }),
    onStatus: status => statuses.push(status),
    async prepareOperation(input) {
      plans.push(structuredClone(input));
      if (plans.length === 1) throw Error('worker went away before simulation');
      return { intent: { submission: input } };
    },
    commitUpdates: async input => events.push(input),
  });
  t.after(() => ctrl.destroy());
  ctrl.enqueue({ opKind: 'stdin', data: 'one\r', barrier: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.length, 0);
  assert.equal(statuses.at(-1).text, 'Input unsent · retry send');
  await ctrl.flush();
  assert.equal(events.length, 1);
  assert.deepEqual(plans[0], plans[1]);
});

test('a rejected predecessor prevents replaying the prepared dependent after reopen', async () => {
  const storage = webStorage();
  const scope = 'private-room';
  const proc = { step: 0, checkpointRoot: 'at-prompt' };
  const options = { scope, pid, ordered: true, authorTimeMs: frozenNow,
    expected: procBasis(proc), read: async () => ({ proc, reads: { procs: null } }) };
  const one = await planProcOperation({ ...options, id: 'proc.one', updates: build('hello\r') });
  const two = await planProcOperation({ ...options, id: 'proc.two', updates: build('dependent\r'), dependsOn: [one.id] });
  const signed = new Map();
  const init = { storage, key, scope, pid, lookup: async id => signed.get(id) ?? null };
  const before = createProcOutbox({ ...init, submit: async () => { throw Error('interrupted'); } });
  await assert.rejects(before.send(one), /Process receipt is pending/);
  await assert.rejects(before.send(two), /Process receipt is pending/);
  signed.set(one.id, { id: 'signed-one', inspect: async () => ({
    applicationId: scope, operationId: one.id, opId: 'signed-one',
    finalized: true, materialized: { outcome: 'rejected', rejectionCode: 'ASSUMPTION_FAILED' },
  }) });
  const observed = [];
  const after = createProcOutbox({ ...init, submit: async () => assert.fail('refused predecessor forbids replay'),
    onSettled: event => observed.push([event.id, event.status, event.affected]) });
  await after.recover({ resend: true });
  assert.deepEqual(observed, [
    [one.id, 'rejected', [one.id, two.id]],
    [two.id, 'rejected', [two.id]],
  ]);
  assert.equal(after.status().pending, 0);
});

test('Kilo atomically stages its real Wasm save and replay preserves checkpoint and fuel', { timeout: 30_000 }, async t => {
  const { app, open } = await makeLog(t, { kilo: true });
  const first = await read(app);
  const simulations = [];
  const task = await planProcOperation({
    id: 'proc.kilo-save', scope: app.applicationId, pid, ordered: true, expected: procBasis(first.proc),
    updates: build('hello from kilo\x13'), authorTimeMs: frozenNow, read: () => read(app),
    simulate: async submission => {
      const result = await app.simulate(submission);
      simulations.push(result);
      return result;
    },
  });
  assert.equal(simulations.length, 2);
  assert.deepEqual(task.intent.submission.updates.map(update => update.command), ['deliver', 'applyFrom']);
  const before = await app.query('vfs', { query: 'stat', arguments: { path: '/saved.txt' } });
  assert.equal(before, null);
  const ref = await app.submit({ ...task.intent.submission, attest: true });
  await app.sync();
  const outcome = await ref.finalized();
  assert.equal(outcome.outcome, 'accepted', outcome.rejectionCode);
  const preview = simulations.at(-1).states.procs.procs[pid];
  const final = (await read(app)).proc;
  for (const field of ['step', 'checkpointRoot', 'ramRoot', 'stateRoot', 'fuelUsed']) assert.equal(preview[field], final[field], field);
  const file = instance => instance.query('vfs', { query: 'readRange', arguments: { path: '/saved.txt', encoding: 'utf8' } });
  assert.equal((await file(app)).text, 'hello from kilo');
  for (const policy of [{ mode: 'execute' }, { mode: 'claims-only', trustedSigners: new Set([app.publicKeyHex]), threshold: 1 }]) {
    const replica = await open(createLogIdentity(), new MemoryBytesStore(), policy);
    assert.deepEqual((await read(replica)).proc, final);
    assert.deepEqual(await file(replica), await file(app));
  }
});

test('late receipt writes preserve another mounted controller’s pending operation', async () => {
  const storage = webStorage();
  const scope = 'private-room';
  const proc = { step: 0 };
  const make = id => planProcOperation({ scope, pid, id, updates: build(id), expected: procBasis(proc),
    ordered: false, authorTimeMs: frozenNow, read: async () => ({ proc }) });
  const first = await make('proc.first');
  const second = await make('proc.second');
  const signed = new Map();
  const init = { scope, pid, storage, key, lookup: async id => signed.get(id) ?? null };
  const gate = Promise.withResolvers();
  const earlier = createProcOutbox({ ...init, submit: async () => gate.promise });
  const firstSend = earlier.send(first);
  const later = createProcOutbox({ ...init, submit: async () => { throw Error('offline'); } });
  await assert.rejects(later.send(second), /Process receipt is pending/);
  gate.resolve({ outcome: 'accepted' });
  await firstSend;
  const records = JSON.parse(storage.getItem(key));
  assert.deepEqual(records.map(({ task, phase }) => [task.id, phase]), [
    [first.id, 'stored'], [second.id, 'prepared'],
  ]);
});

test('a process close can wait for delayed finality without resending the input', async t=>{
  let pending=0, attempts=0, unknown=false;
  const ctrl=createProvisionalProcController({pid,authorId:'tab',getCommittedProc:()=>({step:1}),
    operationJournal:{status:()=>({pending,unknown}),async recover(opts){
      assert.ok(!opts?.resend);
      if(!pending)return;
      if(++attempts===12)pending=0;
      if(attempts===13)unknown=true;
    }}});
  t.after(()=>ctrl.destroy());
  await new Promise(resolve=>setImmediate(resolve)); // finish mount recovery
  pending=1;
  await ctrl.flush({requireReceipt:true});
  assert.equal(attempts,12);
  pending=1;
  await assert.rejects(ctrl.flush({requireReceipt:true}),/settle before continuing/);
  assert.equal(pending,1);
});

test('high trust retries printable typing once at a retained cursor and holds prompt submission',async t=>{
  for(const [text,enabled,expected] of [['z',true,1],['z',false,0],['z\r',true,0]]){
    const base={step:1,incarnation:3,checkpointRoot:'start'};
    let current=base;
    const sends=[];
    const controller=createProvisionalProcController({pid,authorId:'user',orderedInput:true,
      allowOrdered:()=>enabled,getCommittedProc:()=>current,previewProvisional:async()=>({batchResults:[{accepted:true}]}),
      prepareOperation:async input=>{
        assert.equal(input.effectFree,true);
        assert.equal(input.expected.step,2);
        return {intent:{submission:input}};
      },commitUpdates:async input=>sends.push(input)});
    t.after(()=>controller.destroy());
    controller.enqueue({opKind:'stdin',data:text});
    current={...base,step:2,checkpointRoot:'latest',stepHistory:[base]};
    await controller.flush();
    assert.equal(sends.length,expected);
    assert.equal(controller.getState().staleDraft,!expected);
  }
  const proc={incarnation:3,step:2,checkpointRoot:'latest'};
  for(const state of [{driveOutput:{commands:[{}]}},{staged:{topics:{}}},{procs:{[pid]:{...proc,httpRequest:{}}}}]){
    await assert.rejects(planProcOperation({id:'trial',scope:'log',pid,ordered:true,expected:procBasis(proc),
      effectFree:true,read:async()=>({proc}),updates:build('x'),simulate:async()=>({
        outcomes:[{outcome:'accepted'}],states:{procs:{procs:{[pid]:proc},...state}}})}),/effect_boundary/);
  }
});

test('a quiet process waits for finality once without resending the signed input', async () => {
  const scope = 'room';
  const task = await planProcOperation({scope,pid,id:'proc.idle',updates:build('42'),
    ordered:false,authorTimeMs:frozenNow,read:async()=>({proc:{step:0}})});
  const gate = Promise.withResolvers();
  let calls = 0, waits = 0, finalized = false;
  const settled = [];
  const ref = {
    id:'signed-idle',
    inspect:async()=>({applicationId:scope,operationId:task.id,opId:'signed-idle',
      finalized,materialized:{outcome:finalized?'rejected':'accepted'}}),
    async finalized() { waits++; await gate.promise; finalized=true; },
  };
  const outbox = createProcOutbox({scope,pid,storage:webStorage(),key,
    submit:async()=>{calls++;return {outcome:'accepted'};},lookup:async()=>ref,
    onSettled:r=>settled.push(r.status)});
  await outbox.send(task);
  await outbox.recover();
  await outbox.recover();
  assert.equal(waits,1);
  assert.deepEqual(settled,[]);
  gate.resolve();
  await new Promise(resolve=>setImmediate(resolve));
  await outbox.recover();
  assert.equal(calls,1);
  assert.deepEqual(settled,['rejected']);
  assert.equal(outbox.status().pending,0);
});

test('unsettled input asks for a sync each pass and settles as soon as its receipt is final', async () => {
  const scope = 'room';
  const task = await planProcOperation({scope,pid,id:'proc.fork-draw',updates:build('7'),
    ordered:false,authorTimeMs:frozenNow,read:async()=>({proc:{step:0}})});
  const gate = Promise.withResolvers(), sync = Promise.withResolvers();
  let finalized = false, syncs = 0, inspections = 0;
  const settled = [];
  const ref = {
    id:'signed-fork-draw',
    inspect:async()=>{inspections++;return {applicationId:scope,operationId:task.id,opId:'signed-fork-draw',
      finalized,materialized:{outcome:'accepted'}};},
    async finalized() { await gate.promise; finalized=true; },
  };
  const outbox = createProcOutbox({scope,pid,storage:webStorage(),key,
    submit:async()=>({outcome:'accepted'}),lookup:async()=>ref,
    refresh:async()=>{syncs++;await sync.promise;},
    onSettled:r=>settled.push(r.status)});
  await outbox.send(task);
  await outbox.recover();
  await outbox.recover();
  assert.equal(syncs,1,'one sync at a time');
  sync.resolve();
  await new Promise(resolve=>setImmediate(resolve));
  await outbox.recover();
  assert.equal(syncs,2,'a later pass that still sees provisional input asks again');
  assert.deepEqual(settled,[]);
  // The session reports finality: the journal settles without waiting for another pass.
  const before = inspections;
  gate.resolve();
  for (let i = 0; i < 5 && !settled.length; i++) await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(settled,['accepted']);
  assert.equal(inspections,before+1);
  assert.equal(outbox.status().pending,0);
});

test('room controls follow process input admission while signals and forks stay with writers', async () => {
  const {roomProcessPermissions} = await import('../../docs/tutorial/shared/helpers/proc-operation.mjs');
  const writers = {compute:'writers',deliver:'writers',signal:'writers',fork:'writers'};
  for (const guests of [null,{who:'signed-in',topics:['wm']},{who:'anyone',topics:[]}])
    assert.deepEqual(roomProcessPermissions(guests),writers);
  for (const guests of [{who:'signed-in',topics:['procs']},{who:'anyone',topics:null}]) {
    assert.deepEqual(roomProcessPermissions(guests),{...writers,compute:'anyone',deliver:'anyone'});
    const restricted={...writers,compute:'admins',deliver:{principals:['one']}};
    assert.deepEqual(roomProcessPermissions(guests,restricted),restricted);
  }
});

test('a gesture over a peer preview waits for its signed base and cancels cleanly on close', { timeout: 5000 }, async () => {
  for (const outcome of ['arrived','closed','expired']) {
    const ready=Promise.withResolvers(), stopped=Promise.withResolvers();
    const sent=[], notices=[];
    let current={step:1,checkpointRoot:'one'};
    const next={step:2,checkpointRoot:'two'};
    const ctrl=createProvisionalProcController({
      pid,authorId:'local',getCommittedProc:()=>current,
      remoteTtlMs:outcome==='expired'?100:8000,
      onStatus:({text})=>notices.push(text),
      signals:{available:true,async send(){},async *subscribe(){
        yield {authorId:'other-device',payload:{pid,authorId:'other',batchId:'other-action',
          format:PROVISIONAL_SIGNAL_FORMAT,rev:1,baseStep:1,status:'committing',
          ops:[{opKind:'message',data:{type:'rect'}}]}};
        yield {authorId:'other-device',payload:{pid,authorId:'other',batchId:'other-action',
          format:PROVISIONAL_SIGNAL_FORMAT,rev:2,status:'committed',committedStep:2,ops:[]}};
        await stopped.promise;
      }},
      onDisplayProc(proc,meta){if(meta.remoteCount)ready.resolve();},
      previewProvisional:async ({batches})=>({proc:next,batchResults:batches.map(b=>({batchId:b.batchId,accepted:true}))}),
      commitUpdates:async()=>sent.push(current.step),
    });
    try {
      await ready.promise;
      await new Promise(resolve=>setImmediate(resolve)); // receive the terminal revision too
      ctrl.enqueue({opKind:'message',data:{type:'circle'},barrier:true});
      await new Promise(resolve=>setImmediate(resolve));
      assert.deepEqual(sent,[],'never sign against the pre-preview checkpoint');
      assert.ok(notices.includes('Waiting for the previous edit to sync…'));
      if(outcome==='expired') {
        await new Promise(resolve=>setTimeout(resolve,150));
        assert.deepEqual(sent,[1],'an abandoned preview cannot stall local work');
        continue;
      }
      if(outcome==='closed')ctrl.destroy();
      current=next;
      ctrl.onCommittedProc(next);
      await new Promise(resolve=>setImmediate(resolve));
      assert.deepEqual(sent,outcome==='closed'?[]:[2]);
    } finally {stopped.resolve(); ctrl.destroy();}
  }
});

// The Desktop wiring (templates/desktop/process-views.mjs) on a real log: one
// ordered terminal, its journal and a second device of the same member.
async function sharedTerminal(t, { interleave = null } = {}) {
  const log = await makeLog(t, { others: { other: { incarnation: 1, step: 0, checkpointRoot: 'other-0', stdout: '' } } });
  const { app } = log;
  const peer = await log.open(log.identity, new MemoryBytesStore());
  let committed = (await read(app)).proc;
  let autoSync = false;
  const submitted = [];
  const statuses = [];
  const settled = [];
  let ctrl;
  const journal = outbox(app, webStorage(), async submission => {
    submitted.push(submission.operationId);
    const ref = await app.submit({ ...submission, attest: true });
    const done = await ref.materialized();
    if (done.outcome !== 'accepted') throw Object.assign(Error(done.rejectionCode), { outcome: done.outcome });
    if (autoSync) await app.sync();
    return done;
  }, event => {
    settled.push([event.id, event.status, event.reason]);
    ctrl.onOperationSettled(event);
  });
  let plans = 0;
  ctrl = createProvisionalProcController({
    pid, authorId: 'tab', orderedInput: true, operationJournal: journal,
    getCommittedProc: () => committed,
    refreshCommitted: async () => (committed = (await read(app)).proc),
    previewProvisional: async ({ batches }) => ({ proc: committed,
      batchResults: batches.map(batch => ({ batchId: batch.batchId, accepted: true })) }),
    async prepareOperation({ operationId: id, ...attempt }) {
      const task = await planProcOperation({ ...attempt, id, scope: app.applicationId, pid,
        read: () => read(app), simulate: submission => app.simulate(submission) });
      if (plans++ === 0) await interleave?.();
      return task;
    },
    onStatus: status => statuses.push(status.text),
  });
  t.after(() => ctrl.destroy());
  // The peer's write lands at the log service ahead of ours.
  let peerWrites = 0;
  const peerWrite = async (target, data) => {
    const ref = await peer.write('procs', 'deliver', { command: 'deliver', arguments: { pid: target, data, step: true } },
      { operationId: `peer.${target}.${++peerWrites}`, attest: true });
    await peer.sync();
    assert.equal((await ref.finalized()).outcome, 'accepted');
  };
  const procOf = async (instance, target) => instance.query('procs', { query: 'get', arguments: { pid: target } });
  return { log, app, peer, ctrl, journal, submitted, statuses, settled, peerWrite, procOf,
    sync: async () => { autoSync = true; await app.sync(); } };
}

const until = async (check, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw Error('condition not reached');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
};

test('terminal input refused at settlement because another process moved the topic is planned again and runs once', { timeout: 60_000 }, async t => {
  const { log, app, ctrl, journal, submitted, statuses, settled, peerWrite, procOf, sync } = await sharedTerminal(t);
  ctrl.enqueue({ opKind: 'stdin', data: 'calc 6 * 7\r', barrier: true });
  await until(() => journal.status().pending === 1);
  const [original] = submitted;
  // A different process steps meanwhile. Its write reaches the log service first.
  await peerWrite('other', 'unrelated\r');
  await sync();
  await ctrl.flush({ requireReceipt: true });

  assert.deepEqual(submitted, [original, original + '.a1']);
  assert.deepEqual(settled.map(([id, status]) => [id, status]), [[original, 'rejected'], [original + '.a1', 'accepted']]);
  assert.match(settled[0][2], /ASSUMPTION_FAILED/u);
  assert.ok(statuses.includes('↻ Resending input after a concurrent change…'));
  assert.equal(ctrl.getState().staleDraft, false);
  assert.equal(journal.status().pending, 0);
  const term = await procOf(app, pid);
  assert.equal(term.stdout, 'calc 6 * 7\r', 'the input runs exactly once');
  assert.equal(term.step, 1);
  assert.equal((await procOf(app, 'other')).stdout, 'unrelated\r');
  assert.equal((await app.query('vfs', { query: 'readRange', arguments: { path: '/saved.txt', encoding: 'utf8' } })).text, 'calc 6 * 7\r');
  // An executing replica that never saw the refused attempt folds the same state.
  const replica = await log.open(createLogIdentity(), new MemoryBytesStore());
  assert.deepEqual(await procOf(replica, pid), term);
});

test('a dependent terminal batch follows its replanned predecessor in typing order', { timeout: 60_000 }, async t => {
  const { app, ctrl, journal, submitted, settled, peerWrite, procOf, sync } = await sharedTerminal(t);
  ctrl.enqueue({ opKind: 'stdin', data: 'set city Paris\r', barrier: true });
  await until(() => journal.status().pending === 1);
  ctrl.enqueue({ opKind: 'stdin', data: 'calc 6 * 7\r', barrier: true });
  await until(() => journal.status().pending === 2);
  const [first, second] = submitted;
  await peerWrite('other', 'unrelated\r');
  await sync();
  await ctrl.flush({ requireReceipt: true });

  assert.deepEqual(submitted, [first, second, first + '.a1', second + '.a1']);
  assert.deepEqual(settled.filter(([, status]) => status === 'accepted').map(([id]) => id), [first + '.a1', second + '.a1']);
  assert.equal((await procOf(app, pid)).stdout, 'set city Paris\rcalc 6 * 7\r');
  assert.equal(ctrl.getState().staleDraft, false);
});

test('a write the session refuses locally after the topic moved waits for settlement, then is planned again', { timeout: 60_000 }, async t => {
  let env;
  const shared = await sharedTerminal(t, { interleave: async () => {
    await env.peerWrite('other', 'unrelated\r');
    await env.sync();
  } });
  env = shared;
  const { app, ctrl, journal, submitted, statuses, settled, procOf } = shared;
  ctrl.enqueue({ opKind: 'stdin', data: 'calc 6 * 7\r', barrier: true });
  await until(() => submitted.length === 1 && !ctrl.getState().committingBatch);
  // Custody is established; the input is not reported as an unknown receipt.
  assert.equal(journal.status().unknown, false);
  assert.ok(!statuses.includes('Receipt unknown · retry delivery'));
  // Input typed meanwhile is not signed ahead of the refused attempt. The
  // journal settles a receipt as soon as it is final, so the replanned
  // attempt may already be signed: always before the later input.
  ctrl.enqueue({ opKind: 'stdin', data: 'two\r', barrier: true });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok(submitted.length === 1 || submitted[1] === submitted[0] + '.a1', 'later input waits for the replanned attempt');
  await ctrl.flush({ requireReceipt: true });
  const [original, , next] = submitted;
  assert.deepEqual(submitted, [original, original + '.a1', next]);
  assert.deepEqual(settled.map(([id, status]) => [id, status]),
    [[original, 'rejected'], [original + '.a1', 'accepted'], [next, 'accepted']]);
  assert.equal((await procOf(app, pid)).stdout, 'calc 6 * 7\rtwo\r');
  assert.equal(ctrl.getState().staleDraft, false);
});

test('input refused because its own terminal changed is held for review, never replanned', { timeout: 60_000 }, async t => {
  const { app, ctrl, journal, submitted, statuses, peerWrite, procOf, sync } = await sharedTerminal(t);
  ctrl.enqueue({ opKind: 'stdin', data: 'rm -rf build\r', barrier: true });
  await until(() => journal.status().pending === 1);
  await peerWrite(pid, 'cd /\r');
  await sync();
  // The refusal settles as soon as its receipt is final, without a flush.
  await until(() => journal.status().pending === 0);
  await assert.rejects(ctrl.flush({ requireReceipt: true }), /Resolve the pending process input/u);
  assert.equal(submitted.length, 1, 'a changed prompt is not signed again');
  assert.equal((await procOf(app, pid)).stdout, 'cd /\r');
  assert.equal(ctrl.getState().staleDraft, true);
  assert.equal(statuses.at(-1), 'Prompt changed · discard the pending input');
  assert.equal(journal.status().pending, 0);
});
