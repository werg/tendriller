import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createBuiltinRuntime, machineProvider, LogApplicationSession, LogService, MemoryBytesStore, createLog, createLogIdentity, notaryPolicy } from '@chronolog/peer-session/log-service';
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

async function makeLog(t, { piAgent = false, others = {} } = {}) {
  const identity = createLogIdentity();
  const hostIdentity = createLogIdentity();
  const host = new LogService({ identity: hostIdentity, store: new MemoryBytesStore() });
  const genesis = await createLog(host, {
    // Anchored by its host, as a page log is. Nothing here waits for finality, so the window only
    // bounds how late a write may reach the host: wide enough for a real Wasm step to run first
    creator: identity, finality: notaryPolicy(hostIdentity.publicKeyHex, { slackMs: 60_000, intervalMs: 20 }),
    domains: [{ domain: 'os', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['procs', 'vfs'] }],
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
  if (piAgent) {
    const bytes = await readFile(resolveWasmArtifact('pi.continuation.wasm'));
    const manifest = JSON.parse(await readFile(resolveWasmArtifact('pi.continuation.json'), 'utf8'));
    const program = await putWasmContinuationProgram(app.cas, { ...manifest, bytes }, 'public');
    const descriptorRef = await putWasiProcV3Descriptor(app.cas, {
      format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program,
      maxMemoryBytes: manifest.maxMemoryBytes, maxFuel: 30_000_000,
    });
    const binding = await app.session.bindTopic({
      domain: 'os', topic: 'procs', module: await putProcTreeProgram(app.cas), imports,
      config: { derive: { descriptors: [descriptorRef] } },
    });
    assert.equal(binding.ok, true, binding.code);
    await app.sync();
    const launch = await app.write('procs', 'spawn', { command: 'spawn', arguments: {
      pid, descriptorRef, lifecycle: 'resident', wasi: true, entry: '_start',
      argv: ['pi', '/mnt/shared'], tty: { cols: 80, rows: 24, raw: true },
      halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 30_000_000, quantumFuel: 20_000_000 },
    } }, { operationId: 'launch-pi', attest: true });
    const receipt = await launch.materialized();
    await app.sync();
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
    updates: build('hello\n'), authorTimeMs: Date.now(), ordered: true, read: () => read(app),
    simulate: async submission => {
      simulations.push(structuredClone(submission));
      return app.simulate(submission);
    },
  });
  assert.equal(simulations.length, 2);
  assert.deepEqual(simulations.at(-1), task.intent.submission);
  assert.deepEqual(task.intent.submission.updates.map(({ topic, command }) => [topic, command]),
    [['procs', 'deliver'], ['vfs', 'applyFrom']]);
  // Typed input is an append and assumes no topic's last write (Chronolog bc14fd9c, TerminalInput.tla)
  assert.deepEqual(task.intent.submission.assumes, []);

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
  // The retained write may have reached the host only during this reopen; its local outcome
  // is the receipt (nothing waits for finality)
  const original = await reopened.operations.get(task.intent.submission.operationId);
  assert.equal((await original.materialized()).outcome, 'accepted');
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

test('missing receipt retries the identical prepared submission, which lands after input authored before it; nothing new is planned on the moved prompt', async t => {
  const { app } = await makeLog(t);
  const storage = webStorage();
  const before = await read(app);
  const typedAt = Date.now();
  const options = { scope: app.applicationId, pid, expected: procBasis(before.proc), authorTimeMs: typedAt,
    ordered: true, read: () => read(app), simulate: submission => app.simulate(submission) };
  const first = await planProcOperation({ ...options, id: 'proc.old', updates: build('original\n') });
  const lost = outbox(app, storage, async () => { throw Error('offline before store'); });
  await assert.rejects(lost.send(first), /Process receipt is pending/);
  assert.equal(lost.status().unknown, true);

  // Input authored before the lost one (authored order decides, not arrival) moves the prompt
  const unrelated = await app.submit({ operationId: 'proc.unrelated', authorTimeMs: typedAt - 1, updates: build('peer advanced\n') });
  await app.sync();
  assert.equal((await unrelated.materialized()).outcome, 'accepted');
  let submitted;
  const outcomes = [];
  const recovered = outbox(app, storage, async submission => {
    submitted = structuredClone(submission);
    const ref = await app.submit(submission);
    await app.sync();
    const receipt = await ref.materialized();
    if (receipt.outcome !== 'accepted') throw Object.assign(Error(receipt.rejectionCode), { outcome: receipt.outcome });
    return receipt;
  }, event => outcomes.push(event.status));
  // Input is an append ordered by the log (Chronolog bc14fd9c): the resent input lands after the
  // one authored before it, once. Before, it assumed the procs topic and was refused.
  await recovered.recover({ resend: true });
  await recovered.recover();
  assert.deepEqual(submitted, first.intent.submission);
  assert.deepEqual(outcomes, ['accepted']);
  assert.equal((await read(app)).proc.stdout, 'peer advanced\noriginal\n');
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

test('Pi Agent atomically stages its real Wasm session save and replay preserves checkpoint and fuel', { timeout: 30_000 }, async t => {
  const { app, open } = await makeLog(t, { piAgent: true });
  const first = await read(app);
  const simulations = [];
  const task = await planProcOperation({
    id: 'proc.pi-save', scope: app.applicationId, pid, ordered: true, expected: procBasis(first.proc),
    // A prompt writes the session to /mnt before Pi Agent waits for its model
    updates: build('hello from pi\r'), authorTimeMs: Date.now(), read: () => read(app),
    simulate: async submission => {
      const result = await app.simulate(submission);
      simulations.push(result);
      return result;
    },
  });
  assert.equal(simulations.length, 2);
  assert.deepEqual(task.intent.submission.updates.map(update => update.command), ['deliver', 'applyFrom']);
  const before = await app.query('vfs', { query: 'stat', arguments: { path: '/shared/.pi/session.jsonl' } });
  assert.equal(before, null);
  const ref = await app.submit({ ...task.intent.submission, attest: true });
  const outcome = await ref.materialized();
  await app.sync();
  assert.equal(outcome.outcome, 'accepted', outcome.rejectionCode);
  const preview = simulations.at(-1).states.procs.procs[pid];
  const final = (await read(app)).proc;
  for (const field of ['step', 'checkpointRoot', 'ramRoot', 'stateRoot', 'fuelUsed']) assert.equal(preview[field], final[field], field);
  const file = instance => instance.query('vfs', { query: 'readRange', arguments: { path: '/shared/.pi/session.jsonl', encoding: 'utf8' } });
  assert.match((await file(app)).text, /"role":"user"[^\n]*hello from pi/u);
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

test('closing or forking a window never waits for settlement, and saved input is not shown as pending', async t=>{
  const statuses=[];
  let recovers=0;
  const ctrl=createProvisionalProcController({pid,authorId:'tab',getCommittedProc:()=>({step:1}),
    onStatus:status=>statuses.push(status),
    // One input the session holds and has not settled yet
    operationJournal:{status:()=>({pending:1,unknown:false}),async recover(opts){assert.ok(!opts?.resend);recovers++;}}});
  t.after(()=>ctrl.destroy());
  await new Promise(resolve=>setImmediate(resolve)); // finish mount recovery
  const before=recovers;
  await ctrl.flush({requireSaved:true});
  assert.equal(recovers,before,'nothing unsigned: the flush polls no receipt');
  assert.ok(statuses.length>0);
  assert.ok(statuses.every(status=>status.phase==='idle' && !status.text),'input in the session\'s custody is saved, not pending');
  assert.equal(statuses.at(-1).pendingReceipts,1);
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

test('a quiet process settles once on its local outcome, never waiting for finality or resending the signed input', async () => {
  const scope = 'room';
  for (const outcome of ['accepted', 'rejected']) {
    const task = await planProcOperation({scope,pid,id:`proc.idle.${outcome}`,updates:build('42'),
      ordered:false,authorTimeMs:frozenNow,read:async()=>({proc:{step:0}})});
    let calls = 0, waits = 0;
    const settled = [];
    const ref = {
      id:`signed-idle-${outcome}`,
      // Folded here, not final: the log's signer has not anchored it yet
      inspect:async()=>({applicationId:scope,operationId:task.id,opId:`signed-idle-${outcome}`,
        finalized:false,materialized:{outcome,...(outcome==='rejected'?{rejectionCode:'proc:refused'}:{})}}),
      async materialized() { return {outcome}; },
      async finalized() { waits++; return new Promise(() => {}); },
    };
    const journal = createProcOutbox({scope,pid,storage:webStorage(),key,
      submit:async()=>{calls++;return {outcome};},lookup:async()=>ref,
      onSettled:r=>settled.push([r.status,r.reason])});
    await journal.send(task);
    await journal.recover();
    await journal.recover({ resend: true });
    // finalized() never resolves here, yet send and recover returned: finality is only observed in
    // the background, to report a revised outcome, and blocks nothing
    assert.ok(waits <= 1,'finality is only followed in the background');
    assert.equal(calls,1,'the signed input is never sent again');
    assert.deepEqual(settled,[[outcome,outcome==='rejected'?'proc:refused':null]]);
    assert.equal(journal.status().pending,0);
    assert.equal(journal.status().watching,1,'the provisional outcome stays watched until final');
  }
});

test('room controls follow process input admission: guests type and fork, and end only their own processes', async () => {
  const {roomProcessPermissions} = await import('../../docs/tutorial/shared/helpers/proc-operation.mjs');
  const writers = {compute:'writers',deliver:'writers',signal:'writers',fork:'writers'};
  for (const guests of [null,{who:'signed-in',topics:['wm']},{who:'anyone',topics:[]}])
    assert.deepEqual(roomProcessPermissions(guests),writers);
  for (const guests of [{who:'signed-in',topics:['procs']},{who:'anyone',topics:null}]) {
    assert.deepEqual(roomProcessPermissions(guests),{compute:'anyone',deliver:'anyone',signal:'owner',fork:'anyone'});
    const restricted={compute:'admins',deliver:{principals:['one']},signal:'admins',fork:'owner'};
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
async function sharedTerminal(t, { interleave = null, now = undefined } = {}) {
  const log = await makeLog(t, { others: { other: { incarnation: 1, step: 0, checkpointRoot: 'other-0', stdout: '' } } });
  const { app } = log;
  const peer = await log.open(log.identity, new MemoryBytesStore());
  let committed = (await read(app)).proc;
  let autoSync = false;
  const submitted = [];
  const authored = [];
  const statuses = [];
  const settled = [];
  let ctrl;
  const journal = outbox(app, webStorage(), async submission => {
    submitted.push(submission.operationId);
    authored.push(submission.authorTimeMs);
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
    pid, authorId: 'tab', orderedInput: true, operationJournal: journal, ...(now ? { now } : {}),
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
  // The peer device writes and pushes; ours reaches the service later (when the test syncs).
  let peerWrites = 0;
  const peerWrite = async (target, data, options = {}) => {
    const ref = await peer.submit({ domain: 'os', operationId: `peer.${target}.${++peerWrites}`, attest: true, ...options,
      updates: [{ topic: 'procs', command: 'deliver', input: { command: 'deliver', arguments: { pid: target, data, step: true } } }] });
    assert.equal((await ref.materialized()).outcome, 'accepted');
    await peer.sync();
  };
  const procOf = async (instance, target) => instance.query('procs', { query: 'get', arguments: { pid: target } });
  return { log, app, peer, ctrl, journal, submitted, authored, statuses, settled, peerWrite, procOf,
    sync: async () => { autoSync = true; await app.sync(); } };
}

// These tests check what settlement decides (a refusal, a replanned attempt). The app
// itself never waits for it: fork, share and close need only the input saved.
const untilSettled = async (ctrl, journal, ms = 20_000) => {
  await ctrl.flush({ requireSaved: true });
  const deadline = Date.now() + ms;
  for (;;) {
    await journal.recover();
    const state = ctrl.getState();
    // A draft left after a refusal waits for review (staleDraft): settled as far as the log goes
    if (!journal.status().pending && !state.heldInputs && !state.committingBatch && (state.staleDraft || !state.localDraft)) return;
    if (Date.now() > deadline) throw Error('process input did not settle: ' + JSON.stringify({ pending: journal.status().pending, ...state }));
    await new Promise(resolve => setTimeout(resolve, 25));
  }
};

const until = async (check, ms = 5000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw Error('condition not reached');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
};

// Order is authored: input typed first folds first wherever it arrives, so a peer's later write
// that reaches the service first refuses nothing. Each runs once.
test('terminal input and a later peer write to another process that reaches the service first both run once, in authored order', { timeout: 60_000 }, async t => {
  const { log, app, ctrl, journal, submitted, statuses, settled, peerWrite, procOf, sync } = await sharedTerminal(t);
  ctrl.enqueue({ opKind: 'stdin', data: 'calc 6 * 7\r', barrier: true });
  await until(() => submitted.length === 1);
  const [original] = submitted;
  // A different process steps meanwhile. Its write reaches the log service first.
  await peerWrite('other', 'unrelated\r');
  await sync();
  await untilSettled(ctrl, journal);

  assert.deepEqual(submitted, [original], 'never planned again');
  assert.deepEqual(settled.map(([id, status]) => [id, status]), [[original, 'accepted']]);
  assert.ok(!statuses.includes('↻ Resending input after a concurrent change…'));
  assert.equal(ctrl.getState().staleDraft, false);
  assert.equal(journal.status().pending, 0);
  const term = await procOf(app, pid);
  assert.equal(term.stdout, 'calc 6 * 7\r', 'the input runs exactly once');
  assert.equal(term.step, 1);
  assert.equal((await procOf(app, 'other')).stdout, 'unrelated\r');
  assert.equal((await app.query('vfs', { query: 'readRange', arguments: { path: '/saved.txt', encoding: 'utf8' } })).text, 'calc 6 * 7\r');
  // An executing replica folds the same state.
  const replica = await log.open(createLogIdentity(), new MemoryBytesStore());
  assert.deepEqual(await procOf(replica, pid), term);
  assert.deepEqual(await procOf(replica, 'other'), await procOf(app, 'other'));
});

// Facts fold in authored order (authorTimeMs, factId). Input typed within one millisecond must
// still fold in typing order: were both batches authored at the same time, the dependent one would
// fold ahead of its predecessor for about half of the random fact ids, fail the assumption it
// planned on it and be planned again until a fact id happened to sort after it.
test('a dependent terminal batch follows its predecessor in typing order past a concurrent peer write', { timeout: 60_000 }, async t => {
  // Both lines are typed at one instant, after the log was set up
  let typedAt;
  const { app, ctrl, journal, submitted, authored, settled, peerWrite, procOf, sync } = await sharedTerminal(t, { now: () => (typedAt ??= Date.now()) });
  ctrl.enqueue({ opKind: 'stdin', data: 'set city Paris\r', barrier: true });
  ctrl.enqueue({ opKind: 'stdin', data: 'calc 6 * 7\r', barrier: true });
  await until(() => submitted.length >= 2);
  const [first, second] = submitted;
  assert.equal(authored[0], typedAt);
  assert.ok(authored[1] > authored[0], 'the dependent batch is authored after its predecessor');
  await peerWrite('other', 'unrelated\r');
  await sync();
  await untilSettled(ctrl, journal);

  assert.deepEqual(submitted, [first, second], 'each batch is signed once');
  assert.deepEqual(settled.map(([id, status]) => [id, status]), [[first, 'accepted'], [second, 'accepted']]);
  assert.equal((await procOf(app, pid)).stdout, 'set city Paris\rcalc 6 * 7\r');
  assert.equal((await procOf(app, 'other')).stdout, 'unrelated\r');
  assert.equal(ctrl.getState().staleDraft, false);
  assert.equal(journal.status().pending, 0);
});

test('a write to another process authored earlier, reaching this device between planning and signing, refuses nothing: each input is signed once and runs once', { timeout: 60_000 }, async t => {
  // The peer's write is authored before ours and reaches this device between planning and
  // signing. Input assumes no topic's last write (Chronolog bc14fd9c), so nothing is refused or
  // planned again; before, the moved procs topic refused it locally and it was planned again.
  let env, typedAt;
  const shared = await sharedTerminal(t, { interleave: async () => {
    await env.peerWrite('other', 'unrelated\r', { authorTimeMs: typedAt - 1 });
    await env.sync();
  } });
  env = shared;
  const { app, ctrl, journal, submitted, statuses, settled, procOf } = shared;
  typedAt = Date.now();
  ctrl.enqueue({ opKind: 'stdin', data: 'calc 6 * 7\r', barrier: true });
  await until(() => submitted.length >= 1 && !ctrl.getState().committingBatch);
  assert.equal(journal.status().unknown, false);
  assert.ok(!statuses.includes('Receipt unknown · retry delivery'));
  ctrl.enqueue({ opKind: 'stdin', data: 'two\r', barrier: true });
  await untilSettled(ctrl, journal);
  const [original, next] = submitted;
  assert.equal(submitted.length, 2, 'each batch is signed once');
  assert.deepEqual(settled.map(([id, status]) => [id, status]), [[original, 'accepted'], [next, 'accepted']]);
  assert.ok(!statuses.includes('↻ Resending input after a concurrent change…'));
  assert.equal((await procOf(app, pid)).stdout, 'calc 6 * 7\rtwo\r', 'each input runs exactly once');
  assert.equal((await procOf(app, 'other')).stdout, 'unrelated\r');
  assert.equal(ctrl.getState().staleDraft, false);
});

test('input typed before a peer\'s input to the same terminal runs first; the peer\'s follows it', { timeout: 60_000 }, async t => {
  const { app, ctrl, journal, submitted, peerWrite, procOf, sync } = await sharedTerminal(t);
  ctrl.enqueue({ opKind: 'stdin', data: 'rm -rf build\r', barrier: true });
  await until(() => submitted.length === 1);
  await peerWrite(pid, 'cd /\r');
  await sync();
  await untilSettled(ctrl, journal);
  assert.equal(submitted.length, 1, 'signed once');
  assert.equal((await procOf(app, pid)).stdout, 'rm -rf build\rcd /\r');
  assert.equal(ctrl.getState().staleDraft, false);
  assert.equal(journal.status().pending, 0);
});

// Two people typing into one terminal is the core multiplayer case: as on a tty, their input
// interleaves and neither is refused (Chronolog bc14fd9c, TerminalInput.tla AppendsLand). Before,
// ours assumed the procs topic and the peer's earlier input refused it after this device showed it.
test('a peer\'s input to the same terminal authored earlier but arriving later runs first and ours after it, once each; nothing is refused', { timeout: 60_000 }, async t => {
  const shared = await sharedTerminal(t);
  const { app, ctrl, submitted, settled, statuses, peerWrite, procOf, sync } = shared;
  const typedAt = Date.now();
  ctrl.enqueue({ opKind: 'stdin', data: 'ls build\r', barrier: true });
  await until(() => submitted.length === 1);
  await untilSettled(ctrl, shared.journal);
  const [original] = submitted;
  // Settled on its local outcome (no finality wait)
  assert.deepEqual(settled.map(([id, status]) => [id, status]), [[original, 'accepted']]);
  // The peer's input was typed first (authored before ours) and reaches this device only now
  await peerWrite(pid, 'cd /\r', { authorTimeMs: typedAt - 1 });
  await sync();
  const revised = await (await app.operations.get(original)).inspect();
  assert.equal(revised.materialized.outcome, 'accepted', 'our input still lands, after the peer\'s');
  assert.equal((await procOf(app, pid)).stdout, 'cd /\rls build\r', 'both inputs run once, in authored order');
  await shared.journal.recover();
  assert.deepEqual(settled.map(([id, status]) => [id, status]), [[original, 'accepted']], 'nothing is reported again');
  assert.ok(!statuses.some(text => /rejected at settlement/u.test(text)));
  assert.equal(submitted.length, 1, 'never signed again');
});

// A resize changes no input semantics. Here its run draws a frame other than its projection, as
// a scratchpad's run does: the prompt typed while it commits still runs, once, on what it drew.
test('a prompt typed while a resize commits survives it and is submitted on the frame the resize drew', async t => {
  const resize = { opKind: 'resize', cols: 100, rows: 30 };
  for (const [parent, survives] of [[[resize], true], [[{ opKind: 'stdin', data: 'x' }, resize], false]]) {
    let current = { incarnation: 1, step: 1, checkpointRoot: 'one' };
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const sent = [];
    const ctrl = createProvisionalProcController({
      pid, mode: 'private', authorId: 'tab', orderedInput: true, holdForBarrier: true, debounceMs: 1, maxWaitMs: 5,
      getCommittedProc: () => current, refreshCommitted: async () => current,
      previewProvisional: async () => ({ proc: current }),
      prepareOperation: async input => ({ intent: { submission: input,
        projection: { ...procBasis(current), step: current.step + 1, checkpointRoot: 'projected' } } }),
      commitUpdates: async ({ updates, expected }) => {
        if (sent.length === 0) await gate;
        sent.push({ expected, args: updates.map(update => update.input.arguments) });
        current = { incarnation: 1, step: current.step + 1, checkpointRoot: `drawn-${current.step + 1}` };
      },
    });
    t.after(() => ctrl.destroy());
    for (const op of parent) ctrl.enqueue({ ...op, barrier: op === parent.at(-1) });
    await until(() => ctrl.getState().committingBatch);
    ctrl.enqueue({ opKind: 'stdin', data: '/model delta' });
    ctrl.enqueue({ opKind: 'stdin', data: '\r', flushVfs: true, barrier: true });
    release();
    await ctrl.flush();
    if (!survives) {
      assert.equal(sent.length, 1, 'input past a changed prompt is held');
      assert.equal(ctrl.getState().staleDraft, true);
      continue;
    }
    assert.equal(ctrl.getState().staleDraft, false, 'typed input survives a resize');
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1].args.map(({ data }) => data), ['/model delta\r'], 'the prompt is submitted once, whole');
    assert.deepEqual(sent[1].expected, procBasis({ incarnation: 1, step: 2, checkpointRoot: 'drawn-2' }),
      'the prompt runs on the frame the resize drew');
  }
});

// A scratchpad write is the fact its simulation ran, so a private window's projection is the
// state its input reaches: a command typed while the previous one commits is planned on that
// projection and runs, never held as a changed prompt.
test('a private Pi window runs a command typed while the previous one commits, on the state that one reached', { timeout: 60_000 }, async t => {
  const { app } = await makeLog(t, { piAgent: true });
  const branch = await app.branch({ domain: 'os', follow: false, scratchpad: true });
  t.after(() => branch.close());
  let procs = (await branch.query('procs', { query: 'list', arguments: {} })).procs;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const sent = [];
  const ctrl = createProvisionalProcController({
    pid, mode: 'private', authorId: 'tab', orderedInput: true, holdForBarrier: true, debounceMs: 1, maxWaitMs: 5,
    getCommittedProc: () => procs[pid], refreshCommitted: async () => procs[pid],
    previewProvisional: async () => ({ proc: procs[pid] }),
    prepareOperation: async ({ operationId: id, ...attempt }) => planProcOperation({ ...attempt, id, scope: 'private', pid,
      read: async () => ({ proc: procs[pid] }), simulate: ({ updates, authorTimeMs }) => branch.simulate({ updates, authorTimeMs }) }),
    commitUpdates: async ({ updates, authorTimeMs, expected }) => {
      if (sent.length === 0) await gate;
      const res = await branch.submit({ updates, authorTimeMs });
      assert.equal(res.accepted, true);
      procs = res.states.procs.procs;
      sent.push(expected);
    },
  });
  t.after(() => ctrl.destroy());
  // The window fits the terminal, then a command: one batch whose run a resize makes depend on its fact
  ctrl.enqueue({ opKind: 'resize', cols: 100, rows: 30 });
  ctrl.enqueue({ opKind: 'stdin', data: '/model alpha\r', flushVfs: true, barrier: true });
  await until(() => ctrl.getState().committingBatch);
  ctrl.enqueue({ opKind: 'stdin', data: '/model beta\r', flushVfs: true, barrier: true });
  release();
  await ctrl.flush();
  assert.equal(ctrl.getState().staleDraft, false, 'the next command is not held as a changed prompt');
  assert.equal(sent.length, 2);
  assert.match(procs[pid].stdout, /Model set to alpha[\s\S]*Model set to beta/u);
});

// The pill is the person's only sign that typed input is not yet safe. It hides once the input is
// durable on this device (the session's submit resolves only then), so a reload at any point after
// keeps it; a refusal after the tab showed the input brings it back until dismissed.
test('the pill hides only once typed input is durable here: a reopen from the store at any point after holds it', { timeout: 60_000 }, async t => {
  const log = await makeLog(t);
  const { app } = log;
  let committed = (await read(app)).proc;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const statuses = [];
  let ctrl;
  const journal = outbox(app, webStorage(), async submission => {
    await gate;
    return (await app.submit({ ...submission, attest: true })).materialized();
  }, event => ctrl.onOperationSettled(event));
  ctrl = createProvisionalProcController({
    pid, authorId: 'tab', orderedInput: true, operationJournal: journal,
    getCommittedProc: () => committed,
    refreshCommitted: async () => (committed = (await read(app)).proc),
    previewProvisional: async ({ batches }) => ({ proc: committed, batchResults: batches.map(batch => ({ batchId: batch.batchId, accepted: true })) }),
    prepareOperation: async ({ operationId: id, ...attempt }) => planProcOperation({ ...attempt, id, scope: app.applicationId, pid,
      read: () => read(app), simulate: submission => app.simulate(submission) }),
    onStatus: status => statuses.push(status),
  });
  t.after(() => ctrl.destroy());
  ctrl.enqueue({ opKind: 'stdin', data: 'saved\r', barrier: true });
  const flushed = ctrl.flush();
  await until(() => statuses.at(-1)?.phase === 'committing');
  // Not yet in the session's custody: the pill shows it, and the store does not hold it
  assert.match(statuses.at(-1).text, /Committing/u);
  const early = await log.open(log.identity, log.store);
  assert.equal((await read(early)).proc.stdout, '', 'nothing durable before the pill could hide');
  release();
  await flushed;
  assert.equal(statuses.at(-1).phase, 'idle', 'the pill hides once the input is durable');
  const reopened = await log.open(log.identity, log.store);
  assert.equal((await read(reopened)).proc.stdout, 'saved\r', 'a reload right after the pill hid keeps the input');
});

test('input the log refuses after this tab showed it stays on the pill until dismissed, never only a notice that times out', async t => {
  const statuses = [];
  const proc = { step: 0, checkpointRoot: 'zero' };
  const ctrl = createProvisionalProcController({
    pid, authorId: 'tab', noticeTtlMs: 5, getCommittedProc: () => proc,
    previewProvisional: async () => ({ proc }), commitUpdates: async () => {},
    onStatus: status => statuses.push(status),
  });
  t.after(() => ctrl.destroy());
  ctrl.onOperationSettled({ id: 'proc.typed', status: 'rejected', affected: ['proc.typed'], ordered: false, reason: 'proc:deliver_denied', revised: true });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(statuses.at(-1).phase, 'conflict', 'still shown past the notice time');
  assert.match(statuses.at(-1).text, /rejected at settlement · proc:deliver_denied/u);
  assert.equal(statuses.at(-1).refused, true);
  assert.equal(ctrl.getState().refusedInput?.id, 'proc.typed');
  assert.equal(ctrl.dismissRefusal(), true);
  assert.equal(statuses.at(-1).phase, 'idle');
  assert.equal(ctrl.dismissRefusal(), false);
});
