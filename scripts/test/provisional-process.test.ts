import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { type TestContext } from 'node:test';
import {
  createBuiltinRuntime,
  machineProvider,
  LogApplicationSession,
  LogService,
  MemoryBytesStore,
  createLog,
  createLogIdentity,
  notaryPolicy,
} from '@chronolog/peer-session/log-service';
import type { OpenLogApplicationOptions } from '@chronolog/peer-session';
import {
  putWasmContinuationProgram,
  putWasiProcV3Descriptor,
  seedStandardModules,
  WASI_PROC_V3_DESCRIPTOR_FORMAT,
  WASI_PROC_V3_PROFILE,
} from '@chronolog/peer-session/kernel';
import { putProcTreeProgram } from '@chronolog/wasm-os/proc-tree';
import { readContinuationFile, type ContinuationManifest } from '@chronolog/wasm-os/continuation-file';
import type { DriveReads, ProcessSubmission, Simulated } from '@chronolog/wasm-os/proc-interactions';
import type { ProcPermissions, ProcRecord } from '@chronolog/wasm-os/shapes';
import { resolveWasmArtifact } from '../../tools/cli/lib/wasm-os-runtime.ts';
import {
  createProvisionalProcController,
  buildProcUpdates,
  PROVISIONAL_SIGNAL_FORMAT,
  type ProcOutbox,
  type ProvisionalControllerOptions,
} from '../../docs/tutorial/shared/helpers/provisional-proc.ts';
import { createProcOutbox, planProcOperation, procBasis } from '../../docs/tutorial/shared/helpers/proc-operation.ts';
import { readDesktopProcessBasis } from '../../docs/tutorial/templates/desktop/startup.ts';
import { localSandboxExtensions, type ProcState } from '../../docs/tutorial/shared/helpers/local-sandbox.ts';
import type { VfsContent } from '../../session/os-bridge-types.d.mts';
import { fake, type Fake } from './helpers/fake.ts';

const pid = 'term';
const key = 'process:tab:term';
const frozenNow = 1_755_000_000_000;
const build = (data: string) => buildProcUpdates(pid, [{ opKind: 'stdin', data }]);

type ControllerOptions = ProvisionalControllerOptions;
type Attempt = Parameters<NonNullable<ControllerOptions['prepareOperation']>>[0];
type PlanOptions = Parameters<typeof planProcOperation>[0];
type Submitted = ProcessSubmission & { expected?: unknown };
type Receipt = NonNullable<Awaited<ReturnType<NonNullable<Parameters<typeof createProcOutbox>[0]['lookup']>>>>;
type Procs = Required<Pick<ProcState, 'procs'>>;
type DerivePolicy = NonNullable<NonNullable<OpenLogApplicationOptions['derive']>['policy']>;

interface ProcInput {
  arguments: Record<string, unknown>;
}

/**
 * The controller, with the per-op replay (`sandbox.resolveConflict`) that only a refused shared
 * draft reaches: a test that gets there passes its own. A test's process record holds only what it reads.
 */
const createController = (options: Fake<ControllerOptions>) =>
  createProvisionalProcController(fake<ControllerOptions>({
    resolveConflict: async () => assert.fail('no per-op replay expected'),
    ...options,
  }));

/** A preview that accepts every batch it is asked about. */
const acceptAll: ControllerOptions['previewProvisional'] = async ({ batches }) =>
  ({ batchResults: batches.map(({ batchId }) => ({ batchId, accepted: true })) });

function webStorage() {
  const values = new Map<string, string>();
  return {
    getItem: (k: string) => values.get(k) ?? null,
    setItem: (k: string, value: string) => { values.set(k, value); },
  };
}

const asSimulated = (value: unknown): Simulated => value as Simulated;

const vfsChange = (command: string, args: Record<string, unknown>) =>
  ({ topic: 'vfs', command, input: { command, arguments: args } });

async function makeLog(
  t: TestContext,
  { piAgent = false, nano = false, others = {} }: { piAgent?: boolean; nano?: boolean | 'root' | 'shared'; others?: Record<string, unknown> } = {},
) {
  const identity = createLogIdentity();
  const hostIdentity = createLogIdentity();
  const host = new LogService({ identity: hostIdentity, store: new MemoryBytesStore() });
  const genesis = await createLog(host, {
    // Anchored by its host, as a page log is. Nothing here waits for finality, so the window only
    // bounds how late a write may reach the host: wide enough for a real Wasm step to run first
    creator: identity,
    finality: notaryPolicy(hostIdentity.publicKeyHex, { quietMs: 60_000, intervalMs: 20 }),
    domains: [{ domain: 'os', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['procs', 'vfs'] }],
  });
  const store = new MemoryBytesStore();
  const open = async (
    principal = identity,
    storage = store,
    policy: DerivePolicy = { mode: 'execute' },
  ) => {
    const app = await LogApplicationSession.open({
      host,
      genesis,
      identity: principal,
      store: storage,
      syncIntervalMs: 0,
      builtins: createBuiltinRuntime({ providers: [machineProvider()] }),
      // (a replica below runs nothing itself, so even a run that is cheaper to repeat than to send is claimed)
      derive: { policy, attest: 'own', claimAnySize: true },
    });
    t.after(() => app.close());
    await app.sync();
    return app;
  };
  const app = await open();
  const imports = await seedStandardModules(app.cas);
  assert.equal((await app.session.bindTopic({
    domain: 'os',
    topic: 'vfs',
    module: imports['chronolog/vfs'],
    imports,
    config: { takesFrom: ['procs', 'os/*'], clockBehindMs: 86_400_000 },
  })).ok, true);
  if (piAgent || nano) {
    const artifact = (ext: string) => (nano
      ? new URL(import.meta.resolve('@chronolog/wasm-os-nixpkgs/jobs/nano-nano.continuation.' + ext))
      : resolveWasmArtifact('pi.continuation.' + ext));
    const bytes = new Uint8Array(await readFile(artifact('wasm')));
    const manifest = JSON.parse(await readFile(artifact('json'), 'utf8')) as ContinuationManifest;
    const maxFuel = nano ? 400_000_000 : 30_000_000;
    const program = await putWasmContinuationProgram(app.cas, readContinuationFile(manifest, bytes, nano ? 'nano' : 'pi'), 'public');
    const descriptorRef = await putWasiProcV3Descriptor(app.cas, {
      format: WASI_PROC_V3_DESCRIPTOR_FORMAT,
      profile: WASI_PROC_V3_PROFILE,
      program,
      maxMemoryBytes: manifest.maxMemoryBytes,
      maxFuel,
    });
    const binding = await app.session.bindTopic({
      domain: 'os',
      topic: 'procs',
      module: await putProcTreeProgram(app.cas),
      imports,
      // As an OS binds it: a write may keep the clock that its trial saw
      config: { derive: { descriptors: [descriptorRef] }, clockBehindMs: 86_400_000 },
    });
    assert.equal(binding.ok, true, 'code' in binding ? String(binding.code) : undefined);
    await app.sync();
    if (nano === 'shared') {
      const dir = await app.submit({ operationId: 'seed.dir', updates: [vfsChange('mkdir', { path: '/shared' })] });
      assert.equal((await dir.materialized()).outcome, 'accepted');
    }
    const launch = await app.write('procs', 'spawn', {
      command: 'spawn',
      arguments: {
        pid,
        descriptorRef,
        lifecycle: 'resident',
        wasi: true,
        entry: '_start',
        ...(nano
          ? { argv: ['nano', nano === 'shared' ? '/mnt/shared/saved.txt' : '/mnt/saved.txt'], env: { TERM: 'xterm-256color', HOME: '/mnt' }, cwd: '/mnt' }
          : { argv: ['pi', '/mnt/shared'] }),
        tty: { cols: 80, rows: 24, raw: true },
        halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel, quantumFuel: nano ? maxFuel : 20_000_000 },
      },
    }, { operationId: nano ? 'launch-nano' : 'launch-pi' });
    const receipt = await launch.materialized();
    await app.sync();
    assert.equal(receipt.outcome, 'accepted', receipt.rejectionCode ?? undefined);
    if (nano === 'shared') {
      const fork = await app.write('procs', 'fork', { command: 'fork', arguments: { pid, childPid: 'peer' } }, { operationId: 'fork.nano' });
      const forked = await fork.materialized();
      assert.equal(forked.outcome, 'accepted', forked.rejectionCode ?? undefined);
    }
  } else {
    const source = `export default {
      reduce(state, tx) {
        const { pid, data, step } = tx.payload.arguments;
        const proc = state.procs[pid];
        const count = proc.step + Number(step);
        const next = { ...proc, step: count, checkpointRoot: 'checkpoint-' + count, stdout: proc.stdout + data };
        const commands = [{ command: 'writeFile', arguments: { path: pid === '${pid}' ? '/saved.txt' : '/' + pid + '.txt', text: next.stdout } }];
        return { ok: true, state: { procs: { ...state.procs, [pid]: next } }, ...(step ? { applies: [{ topic: 'vfs', commands }] } : {}) };
      },
      query(state, query) { return state.procs[query.arguments?.pid ?? query.pid] ?? null; },
    };`;
    const bytes = new TextEncoder().encode(source);
    const module = 'cas:sha256-' + await app.cas.put(bytes, [], 'public');
    assert.equal((await app.session.bindTopic({
      domain: 'os',
      topic: 'procs',
      module,
      initialState: { procs: { term: { incarnation: 1, step: 0, checkpointRoot: 'checkpoint-0', stdout: '' }, ...others } },
    })).ok, true);
    await app.sync();
  }
  return { app, open, identity, store };
}

async function read(app: LogApplicationSession) {
  const view = await app.readView();
  try {
    return { proc: await view.query('procs', { query: 'get', arguments: { pid } }) as ProcRecord };
  } finally {
    await view.release();
  }
}

function outbox(
  app: LogApplicationSession,
  storage: ReturnType<typeof webStorage>,
  submit: NonNullable<Parameters<typeof createProcOutbox>[0]['submit']>,
  onSettled?: Parameters<typeof createProcOutbox>[0]['onSettled'],
) {
  return createProcOutbox({
    storage,
    key,
    scope: app.applicationId,
    pid,
    author: app.id,
    lookup: id => app.operations.get(id),
    retry: id => app.operations.retry(id),
    submit,
    onSettled,
  });
}

test('an atomic terminal save survives a lost reply and a reopened log without running Enter twice', async t => {
  const log = await makeLog(t);
  const { app } = log;
  const storage = webStorage();
  const first = await read(app);
  const simulations: unknown[] = [];
  const task = await planProcOperation({
    id: 'proc.enter',
    scope: app.applicationId,
    pid,
    expected: procBasis(first.proc),
    updates: build('hello\n'),
    ordered: true,
    read: () => read(app),
    simulate: async submission => {
      simulations.push(structuredClone(submission));
      return asSimulated(await app.simulate(submission));
    },
  });
  assert.equal(simulations.length, 1);
  // It goes out as it was tried, and names that trial, so that nothing runs again
  const { from, ...asked } = task.intent.submission as typeof task.intent.submission & { from?: { operationId?: string; authorTimeMs?: number } };
  assert.deepEqual(simulations.at(-1), asked);
  assert.equal(from?.operationId, task.intent.submission.operationId);
  assert.equal(Number.isSafeInteger(from?.authorTimeMs), true);
  assert.deepEqual(task.intent.submission.updates.map(({ topic, command }) => [topic, command]), [['procs', 'deliver']]);
  // Typed input is an append and assumes no topic's last write (Chronolog bc14fd9c, TerminalInput.tla)
  assert.deepEqual(task.intent.submission.expects, []);

  const queue = createProcOutbox({
    storage,
    key,
    scope: app.applicationId,
    pid,
    author: app.id,
    lookup: async () => { throw Error('owner disconnected'); },
    async submit(submission) {
      await app.submit({ ...submission, attest: true });
      throw Error('reply was lost');
    },
  });
  await assert.rejects(queue.send(task), /Process receipt is pending/);
  assert.equal(queue.status().unknown, true);
  assert.equal(storage.getItem(key)?.includes('hello'), true, 'the exact intent survives an unavailable owner');
  await app.close();

  const reopened = await log.open();
  const settled: { id: string; status: string }[] = [];
  const recovered = outbox(reopened, storage, async () => assert.fail('must use the original signed receipt'), event => settled.push(event));
  await reopened.sync();
  // The retained write may have reached the host only during this reopen; its local outcome
  // is the receipt (nothing waits for finality)
  const original = await reopened.operations.get(task.intent.submission.operationId!);
  assert.ok(original);
  assert.equal((await original.materialized()).outcome, 'accepted');
  await recovered.recover({ resend: true });
  assert.deepEqual(settled.map(({ id, status }) => [id, status]), [['proc.enter', 'accepted']]);
  assert.equal(recovered.status().pending, 0);
  assert.equal(storage.getItem(key)?.includes('hello'), false);
  const getSaved = (instance: LogApplicationSession) =>
    instance.query('vfs', { query: 'readRange', arguments: { path: '/saved.txt', encoding: 'utf8' } }) as Promise<VfsContent>;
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
  const options = {
    scope: app.applicationId,
    pid,
    expected: procBasis(before.proc),
    ordered: true,
    read: () => read(app),
    simulate: async (submission: Parameters<LogApplicationSession['simulate']>[0]) => asSimulated(await app.simulate(submission)),
  };
  const first = await planProcOperation({ ...options, id: 'proc.old', updates: build('original\n') });
  const lost = outbox(app, storage, async () => { throw Error('offline before store'); });
  await assert.rejects(lost.send(first), /Process receipt is pending/);
  assert.equal(lost.status().unknown, true);

  // Input authored before the lost one (authored order decides, not arrival) moves the prompt
  const unrelated = await app.submit({ operationId: 'proc.unrelated', authorTimeMs: typedAt - 1, updates: build('peer advanced\n') });
  await app.sync();
  assert.equal((await unrelated.materialized()).outcome, 'accepted');
  let submitted: unknown;
  const outcomes: string[] = [];
  const recovered = outbox(app, storage, async submission => {
    submitted = structuredClone(submission);
    const ref = await app.submit(submission);
    await app.sync();
    const receipt = await ref.materialized();
    if (receipt.outcome !== 'accepted') throw Object.assign(Error(receipt.rejectionCode ?? undefined), { outcome: receipt.outcome });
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
  const observed: Record<string, unknown>[][] = [];
  const scratch = localSandboxExtensions(fake<Parameters<typeof localSandboxExtensions>[0]>({
    app: {
      can: () => true,
      branch: async () => ({
        async simulate({ updates }) {
          observed.push(updates.map(update => ({ ...(update.input as ProcInput).arguments })));
          return {
            outcomes: updates.map(update => ({
              outcome: (update.input as ProcInput).arguments.data === 'reject' ? 'rejected' : 'accepted',
              reason: 'refused',
            })),
          };
        },
        async close() {},
      }),
    },
  }));
  const result = await scratch.methods['sandbox.resolveConflict']({
    pid,
    authorTimeMs: frozenNow,
    dependencies: [[], [], [1], [0]],
    opUpdates: ['first', 'reject', 'dependent', 'last'].map(build),
  });
  assert.deepEqual(result.acceptedIndices, [0, 3]);
  assert.equal(result.rejected[1].reason, 'proc:predecessor_refused');
  assert.deepEqual(observed.at(-1)?.map(({ data, step }) => [data, step]), [['first', false], ['last', true]]);
  assert.ok(observed.every(updates => updates.filter(update => update.step).length === 1));
  assert.ok(observed.every(updates => !updates.some(update => update.data === 'dependent')));
});

test('prompt drafts wait for Enter and can be discarded without a history entry', async t => {
  const events: Record<string, unknown>[][] = [];
  const proc = { step: 1, checkpointRoot: 'one' };
  const ctrl = createController({
    pid,
    authorId: 'tab',
    holdForBarrier: true,
    orderedInput: true,
    debounceMs: 3,
    maxWaitMs: 5,
    getCommittedProc: () => proc,
    previewProvisional: async () => ({ proc }),
    commitUpdates: async ({ updates }) => {
      events.push(updates.map(update => (update.input as ProcInput).arguments));
    },
  });
  t.after(() => ctrl.destroy());
  ctrl.enqueue({ opKind: 'stdin', data: 'discard this' });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(events.length, 0);
  assert.equal(ctrl.discardDraft(), true);
  ctrl.enqueue({ opKind: 'stdin', data: 'keep' });
  ctrl.enqueue({ opKind: 'resize', cols: 80, rows: 24 });
  ctrl.enqueue({ opKind: 'stdin', data: '\r', barrier: true });
  await ctrl.flush();
  assert.deepEqual(events[0].map(({ data, step }) => [data, step]), [['keep', false], [undefined, false], ['\r', true]]);
});

test('a preview transport failure retains the unsent draft and retries its original identity', async t => {
  const basis = { step: 0, checkpointRoot: 'before' };
  const events: unknown[] = [];
  const plans: unknown[] = [];
  const statuses: { text?: string }[] = [];
  const ctrl = createController({
    pid,
    authorId: 'tab',
    orderedInput: true,
    getCommittedProc: () => basis,
    previewProvisional: async () => ({ proc: basis }),
    onStatus: status => statuses.push(status),
    async prepareOperation(input) {
      plans.push(structuredClone(input));
      if (plans.length === 1) throw Error('worker went away before simulation');
      return { intent: { submission: input } };
    },
    commitUpdates: async input => { events.push(input); },
  });
  t.after(() => ctrl.destroy());
  ctrl.enqueue({ opKind: 'stdin', data: 'one\r', barrier: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.length, 0);
  assert.equal(statuses.at(-1)?.text, 'Input unsent · retry send');
  await ctrl.flush();
  assert.equal(events.length, 1);
  assert.deepEqual(plans[0], plans[1]);
});

test('a rejected predecessor prevents replaying the prepared dependent after reopen', async () => {
  const storage = webStorage();
  const scope = 'private-room';
  const proc = { step: 0, checkpointRoot: 'at-prompt' };
  const options = {
    scope,
    pid,
    ordered: true,
    authorTimeMs: frozenNow,
    expected: procBasis(proc),
    read: async () => ({ proc }),
  };
  const one = await planProcOperation({ ...options, id: 'proc.one', updates: build('hello\r') });
  const two = await planProcOperation({ ...options, id: 'proc.two', updates: build('dependent\r'), dependsOn: [one.id] });
  const signed = new Map<string, Receipt>();
  const init = { storage, key, scope, pid, lookup: async (id: string) => signed.get(id) ?? null };
  const before = createProcOutbox({ ...init, submit: async () => { throw Error('interrupted'); } });
  await assert.rejects(before.send(one), /Process receipt is pending/);
  await assert.rejects(before.send(two), /Process receipt is pending/);
  signed.set(one.id, fake<Receipt>({
    id: 'signed-one',
    inspect: async () => ({
      applicationId: scope,
      operationId: one.id,
      opId: 'signed-one',
      finalized: true,
      materialized: { outcome: 'rejected', rejectionCode: 'ASSUMPTION_FAILED' },
    }),
  }));
  const observed: [string, string, string[]][] = [];
  const after = createProcOutbox({
    ...init,
    submit: async () => assert.fail('refused predecessor forbids replay'),
    onSettled: event => observed.push([event.id, event.status, event.affected]),
  });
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
  const simulations: Simulated[] = [];
  const task = await planProcOperation({
    id: 'proc.pi-save',
    scope: app.applicationId,
    pid,
    ordered: true,
    expected: procBasis(first.proc),
    // A prompt writes the session to /mnt before Pi Agent waits for its model
    updates: build('hello from pi\r'),
    read: () => read(app),
    simulate: async submission => {
      const result = asSimulated(await app.simulate(submission));
      simulations.push(result);
      return result;
    },
  });
  assert.equal(simulations.length, 1);
  assert.deepEqual(task.intent.submission.updates.map(update => update.command), ['deliver']);
  const before = await app.query('vfs', { query: 'stat', arguments: { path: '/shared/.pi/session.jsonl' } });
  assert.equal(before, null);
  const ref = await app.submit({ ...task.intent.submission, attest: true });
  const outcome = await ref.materialized();
  await app.sync();
  assert.equal(outcome.outcome, 'accepted', outcome.rejectionCode ?? undefined);
  const preview = (simulations.at(-1)!.states as { procs: Procs }).procs.procs[pid] as unknown as Record<string, unknown>;
  const final = (await read(app)).proc as unknown as Record<string, unknown>;
  for (const field of ['step', 'checkpointRoot', 'ramRoot', 'stateRoot', 'fuelUsed']) assert.equal(preview[field], final[field], field);
  const file = (instance: LogApplicationSession) =>
    instance.query('vfs', { query: 'readRange', arguments: { path: '/shared/.pi/session.jsonl', encoding: 'utf8' } }) as Promise<VfsContent>;
  assert.match((await file(app)).text ?? '', /"role":"user"[^\n]*hello from pi/u);
  const policies: DerivePolicy[] = [
    { mode: 'execute' },
    { mode: 'claims-only', trustedSigners: new Set([app.id]), threshold: 1 },
  ];
  for (const policy of policies) {
    const replica = await open(createLogIdentity(), new MemoryBytesStore(), policy);
    assert.deepEqual((await read(replica)).proc, final);
    assert.deepEqual(await file(replica), await file(app));
  }
});

test('late receipt writes preserve another mounted controller’s pending operation', async () => {
  const storage = webStorage();
  const scope = 'private-room';
  const proc = { step: 0 };
  const make = (id: string) => planProcOperation({
    scope,
    pid,
    id,
    updates: build(id),
    expected: procBasis(proc),
    ordered: false,
    read: async () => ({ proc }),
  });
  const first = await make('proc.first');
  const second = await make('proc.second');
  const signed = new Map<string, Receipt>();
  const init = { scope, pid, storage, key, lookup: async (id: string) => signed.get(id) ?? null };
  const gate = Promise.withResolvers<{ outcome: string }>();
  const earlier = createProcOutbox({ ...init, submit: async () => gate.promise });
  const firstSend = earlier.send(first);
  const later = createProcOutbox({ ...init, submit: async () => { throw Error('offline'); } });
  await assert.rejects(later.send(second), /Process receipt is pending/);
  gate.resolve({ outcome: 'accepted' });
  await firstSend;
  const records = JSON.parse(storage.getItem(key)!) as { task: { id: string }; phase: string }[];
  assert.deepEqual(records.map(({ task, phase }) => [task.id, phase]), [
    [first.id, 'stored'],
    [second.id, 'prepared'],
  ]);
});

test('closing or forking a window never waits for settlement, and saved input is not shown as pending', async t => {
  const statuses: { phase: string; text?: string; pendingReceipts?: number }[] = [];
  let recovers = 0;
  const ctrl = createController({
    pid,
    authorId: 'tab',
    getCommittedProc: () => ({ step: 1 }),
    previewProvisional: async () => assert.fail('nothing to preview'),
    onStatus: status => statuses.push(status),
    // One input the session holds and has not settled yet
    operationJournal: {
      status: () => ({ unreadable: false, pending: 1, watching: 0, unknown: false }),
      async recover(opts?: { resend?: boolean }) { assert.ok(!opts?.resend); recovers++; },
    } as ProcOutbox,
  });
  t.after(() => ctrl.destroy());
  await new Promise(resolve => setImmediate(resolve)); // finish mount recovery
  const before = recovers;
  await ctrl.flush({ requireSaved: true });
  assert.equal(recovers, before, 'nothing unsigned: the flush polls no receipt');
  assert.ok(statuses.length > 0);
  assert.ok(statuses.every(status => status.phase === 'idle' && !status.text), "input in the session's custody is saved, not pending");
  assert.equal(statuses.at(-1)?.pendingReceipts, 1);
});

test('high trust retries printable typing once at a retained cursor and holds prompt submission', async t => {
  for (const [text, enabled, expected] of [['z', true, 1], ['z', false, 0], ['z\r', true, 0]] as const) {
    const base = { step: 1, incarnation: 3, checkpointRoot: 'start' };
    let current: Record<string, unknown> = base;
    const sends: unknown[] = [];
    const controller = createController({
      pid,
      authorId: 'user',
      orderedInput: true,
      allowOrdered: () => enabled,
      getCommittedProc: () => current,
      previewProvisional: acceptAll,
      prepareOperation: async input => {
        assert.equal(input.effectFree, true);
        assert.equal(input.expected?.step, 2);
        return { intent: { submission: input } };
      },
      commitUpdates: async input => { sends.push(input); },
    });
    t.after(() => controller.destroy());
    controller.enqueue({ opKind: 'stdin', data: text });
    current = { ...base, step: 2, checkpointRoot: 'latest', stepHistory: [base] };
    await controller.flush();
    assert.equal(sends.length, expected);
    assert.equal(controller.getState().staleDraft, !expected);
  }
  const proc = { incarnation: 3, step: 2, checkpointRoot: 'latest' };
  const sims: Simulated[] = [
    { outcomes: [{ outcome: 'accepted', applies: [{ topic: 'vfs', commands: [{ command: 'writeFile', arguments: {} }] }] }], states: { procs: { procs: { [pid]: proc } } } },
    { outcomes: [{ outcome: 'accepted', applies: [{ topic: 'db', commands: [{ command: 'exec', arguments: {} }] }] }], states: { procs: { procs: { [pid]: proc } } } },
    { outcomes: [{ outcome: 'accepted' }], states: { procs: { procs: { [pid]: { ...proc, httpRequest: {} } } } } },
  ];
  for (const sim of sims) {
    await assert.rejects(planProcOperation({
      id: 'trial',
      scope: 'log',
      pid,
      ordered: true,
      expected: procBasis(proc),
      effectFree: true,
      read: async () => ({ proc }),
      updates: build('x'),
      simulate: async () => sim,
    }), /effect_boundary/);
  }
});

test('a quiet process settles once on its local outcome, never waiting for finality or resending the signed input', async () => {
  const scope = 'room';
  for (const outcome of ['accepted', 'rejected'] as const) {
    const task = await planProcOperation({
      scope,
      pid,
      id: `proc.idle.${outcome}`,
      updates: build('42'),
      ordered: false,
      read: async () => ({ proc: { step: 0 } }),
    });
    let calls = 0;
    let waits = 0;
    const settled: [string, string | null][] = [];
    const ref = fake<Receipt>({
      id: `signed-idle-${outcome}`,
      // Folded here, not final: the log's signer has not anchored it yet
      inspect: async () => ({
        applicationId: scope,
        operationId: task.id,
        opId: `signed-idle-${outcome}`,
        finalized: false,
        materialized: { outcome, ...(outcome === 'rejected' ? { rejectionCode: 'proc:refused' } : {}) },
      }),
      async materialized() { return { outcome }; },
      async finalized() { waits++; return new Promise(() => {}); },
    });
    const journal = createProcOutbox({
      scope,
      pid,
      storage: webStorage(),
      key,
      submit: async () => { calls++; return { outcome }; },
      lookup: async () => ref,
      onSettled: r => settled.push([r.status, r.reason]),
    });
    await journal.send(task);
    await journal.recover();
    await journal.recover({ resend: true });
    // finalized() never resolves here, yet send and recover returned: finality is only observed in
    // the background, to report a revised outcome, and blocks nothing
    assert.ok(waits <= 1, 'finality is only followed in the background');
    assert.equal(calls, 1, 'the signed input is never sent again');
    assert.deepEqual(settled, [[outcome, outcome === 'rejected' ? 'proc:refused' : null]]);
    assert.equal(journal.status().pending, 0);
    assert.equal(journal.status().watching, 1, 'the provisional outcome stays watched until final');
  }
});

test('room controls follow process input admission: guests type and fork, and end only their own processes', async () => {
  const { roomProcessPermissions } = await import('../../docs/tutorial/shared/helpers/proc-operation.ts');
  const writers = { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' };
  for (const guests of [null, { who: 'signed-in', topics: ['wm'] }, { who: 'anyone', topics: [] }]) {
    assert.deepEqual(roomProcessPermissions(guests), writers);
  }
  for (const guests of [{ who: 'signed-in', topics: ['procs'] }, { who: 'anyone', topics: null }]) {
    assert.deepEqual(roomProcessPermissions(guests), { compute: 'anyone', deliver: 'anyone', signal: 'owner', fork: 'anyone' });
    const restricted: ProcPermissions = { compute: 'admins', deliver: { principals: ['one'] }, signal: 'admins', fork: 'owner' };
    assert.deepEqual(roomProcessPermissions(guests, restricted), restricted);
  }
});

test('a gesture over a peer preview waits for its signed base and cancels cleanly on close', { timeout: 5000 }, async () => {
  for (const outcome of ['arrived', 'closed', 'expired'] as const) {
    const ready = Promise.withResolvers<void>();
    const stopped = Promise.withResolvers<void>();
    const sent: number[] = [];
    const notices: (string | undefined)[] = [];
    let current = { step: 1, checkpointRoot: 'one' };
    const next = { step: 2, checkpointRoot: 'two' };
    const ctrl = createController({
      pid,
      authorId: 'local',
      getCommittedProc: () => current,
      remoteTtlMs: outcome === 'expired' ? 100 : 8000,
      onStatus: ({ text }) => notices.push(text),
      signals: {
        available: true,
        async send() {},
        async *subscribe() {
          yield {
            authorId: 'other-device',
            payload: {
              pid,
              authorId: 'other',
              batchId: 'other-action',
              format: PROVISIONAL_SIGNAL_FORMAT,
              rev: 1,
              baseStep: 1,
              status: 'committing',
              ops: [{ opKind: 'message', data: { type: 'rect' } }],
            },
          };
          yield {
            authorId: 'other-device',
            payload: {
              pid,
              authorId: 'other',
              batchId: 'other-action',
              format: PROVISIONAL_SIGNAL_FORMAT,
              rev: 2,
              status: 'committed',
              committedStep: 2,
              ops: [],
            },
          };
          await stopped.promise;
        },
      },
      onDisplayProc(_proc, meta) { if (meta.remoteCount) ready.resolve(); },
      previewProvisional: async ({ batches }) => ({ proc: next, batchResults: batches.map(b => ({ batchId: b.batchId, accepted: true })) }),
      commitUpdates: async () => { sent.push(current.step); },
    });
    try {
      await ready.promise;
      await new Promise(resolve => setImmediate(resolve)); // receive the terminal revision too
      ctrl.enqueue({ opKind: 'message', data: { type: 'circle' }, barrier: true });
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(sent, [], 'never sign against the pre-preview checkpoint');
      assert.ok(notices.includes('Waiting for the previous edit to sync…'));
      if (outcome === 'expired') {
        await new Promise(resolve => setTimeout(resolve, 150));
        assert.deepEqual(sent, [1], 'an abandoned preview cannot stall local work');
        continue;
      }
      if (outcome === 'closed') ctrl.destroy();
      current = next;
      ctrl.onCommittedProc(fake(next));
      await new Promise(resolve => setImmediate(resolve));
      assert.deepEqual(sent, outcome === 'closed' ? [] : [2]);
    } finally {
      stopped.resolve();
      ctrl.destroy();
    }
  }
});

// The Desktop wiring (templates/desktop/process-views.ts) on a real log: one
// ordered terminal, its journal and a second device of the same member.
async function sharedTerminal(
  t: TestContext,
  { interleave = null, now = undefined }: { interleave?: (() => Promise<void>) | null; now?: () => number } = {},
) {
  const log = await makeLog(t, { others: { other: { incarnation: 1, step: 0, checkpointRoot: 'other-0', stdout: '' } } });
  const { app } = log;
  const peer = await log.open(log.identity, new MemoryBytesStore());
  let committed = (await read(app)).proc;
  let autoSync = false;
  const submitted: string[] = [];
  const authored: number[] = [];
  const statuses: (string | undefined)[] = [];
  const settled: [string, string, string | null][] = [];
  let ctrl!: ReturnType<typeof createController>;
  const journal = outbox(app, webStorage(), async submission => {
    submitted.push(submission.operationId!);
    const ref = await app.submit({ ...submission, attest: true });
    authored.push(Number((await ref.inspect()).authorTimestampMs));
    const done = await ref.materialized();
    if (done.outcome !== 'accepted') throw Object.assign(Error(done.rejectionCode ?? undefined), { outcome: done.outcome });
    if (autoSync) await app.sync();
    return done;
  }, event => {
    settled.push([event.id, event.status, event.reason]);
    ctrl.onOperationSettled(event);
  });
  let plans = 0;
  ctrl = createController({
    pid,
    authorId: 'tab',
    orderedInput: true,
    operationJournal: journal,
    ...(now ? { now } : {}),
    getCommittedProc: () => committed,
    refreshCommitted: async () => (committed = (await read(app)).proc),
    previewProvisional: async ({ batches }) => ({
      proc: committed,
      batchResults: batches.map(batch => ({ batchId: batch.batchId, accepted: true })),
    }),
    async prepareOperation({ operationId: id, ...attempt }: Attempt) {
      const task = await planProcOperation({
        ...attempt,
        id,
        scope: app.applicationId,
        pid,
        read: () => read(app),
        simulate: async submission => asSimulated(await app.simulate(submission)),
      });
      if (plans++ === 0) await interleave?.();
      return task;
    },
    onStatus: status => statuses.push(status.text),
  });
  t.after(() => ctrl.destroy());
  // The peer device writes and pushes; ours reaches the service later (when the test syncs).
  let peerWrites = 0;
  const peerWrite = async (target: string, data: string, options: Record<string, unknown> = {}) => {
    const ref = await peer.submit({
      operationId: `peer.${target}.${++peerWrites}`,
      attest: true,
      ...options,
      updates: [{ topic: 'procs', command: 'deliver', input: { command: 'deliver', arguments: { pid: target, data, step: true } } }],
    });
    assert.equal((await ref.materialized()).outcome, 'accepted');
    await peer.sync();
  };
  const procOf = async (instance: LogApplicationSession, target: string) =>
    instance.query('procs', { query: 'get', arguments: { pid: target } }) as Promise<ProcRecord>;
  return {
    log,
    app,
    peer,
    ctrl,
    journal,
    submitted,
    authored,
    statuses,
    settled,
    peerWrite,
    procOf,
    sync: async () => { autoSync = true; await app.sync(); },
  };
}

// These tests check what settlement decides (a refusal, a replanned attempt). The app
// itself never waits for it: fork, share and close need only the input saved.
const untilSettled = async (ctrl: ReturnType<typeof createController>, journal: ProcOutbox, ms = 20_000) => {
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

const until = async (check: () => unknown, ms = 5000) => {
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
  assert.equal((await app.query('vfs', { query: 'readRange', arguments: { path: '/saved.txt', encoding: 'utf8' } }) as VfsContent).text, 'calc 6 * 7\r');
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
  let typedAt: number | undefined;
  const { app, ctrl, journal, submitted, authored, settled, peerWrite, procOf, sync } = await sharedTerminal(t, { now: () => (typedAt ??= Date.now()) });
  ctrl.enqueue({ opKind: 'stdin', data: 'set city Paris\r', barrier: true });
  ctrl.enqueue({ opKind: 'stdin', data: 'calc 6 * 7\r', barrier: true });
  await until(() => submitted.length >= 2);
  const [first, second] = submitted;
  assert.ok(authored[0] >= typedAt!);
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
  let env!: Awaited<ReturnType<typeof sharedTerminal>>;
  let typedAt!: number;
  const shared = await sharedTerminal(t, {
    interleave: async () => {
      await env.peerWrite('other', 'unrelated\r', { authorTimeMs: typedAt - 1 });
      await env.sync();
    },
  });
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

test("input typed before a peer's input to the same terminal runs first; the peer's follows it", { timeout: 60_000 }, async t => {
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
test("a peer's input to the same terminal authored earlier but arriving later runs first and ours after it, once each; nothing is refused", { timeout: 60_000 }, async t => {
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
  const revised = await (await app.operations.get(original))!.inspect();
  assert.equal(revised.materialized?.outcome, 'accepted', "our input still lands, after the peer's");
  assert.equal((await procOf(app, pid)).stdout, 'cd /\rls build\r', 'both inputs run once, in authored order');
  await shared.journal.recover();
  assert.deepEqual(settled.map(([id, status]) => [id, status]), [[original, 'accepted']], 'nothing is reported again');
  assert.ok(!statuses.some(text => /rejected at settlement/u.test(text ?? '')));
  assert.equal(submitted.length, 1, 'never signed again');
});

// A resize changes no input semantics. Here its run draws a frame other than its projection, as
// a scratchpad's run does: the prompt typed while it commits still runs, once, on what it drew.
test('a prompt typed while a resize commits survives it and is submitted on the frame the resize drew', async t => {
  const resize = { opKind: 'resize' as const, cols: 100, rows: 30 };
  const cases: [{ opKind: 'resize' | 'stdin'; cols?: number; rows?: number; data?: string }[], boolean][] = [
    [[resize], true],
    [[{ opKind: 'stdin', data: 'x' }, resize], false],
  ];
  for (const [parent, survives] of cases) {
    let current = { incarnation: 1, step: 1, checkpointRoot: 'one' };
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const sent: { expected: unknown; args: Record<string, unknown>[] }[] = [];
    const ctrl = createController({
      pid,
      mode: 'private',
      authorId: 'tab',
      orderedInput: true,
      holdForBarrier: true,
      debounceMs: 1,
      maxWaitMs: 5,
      getCommittedProc: () => current,
      refreshCommitted: async () => current,
      previewProvisional: async () => ({ proc: current }),
      prepareOperation: async input => ({
        intent: {
          submission: input,
          projection: { ...procBasis(current), step: current.step + 1, checkpointRoot: 'projected' },
        },
      }),
      commitUpdates: async ({ updates, expected }: Submitted) => {
        if (sent.length === 0) await gate;
        sent.push({ expected, args: updates.map(update => (update.input as ProcInput).arguments) });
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
  let { procs } = await branch.query('procs', { query: 'list', arguments: {} }) as Procs;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const sent: unknown[] = [];
  const simulated = new Map<string, { authorTimeMs?: number }>();
  const ctrl = createController({
    pid,
    mode: 'private',
    authorId: 'tab',
    orderedInput: true,
    holdForBarrier: true,
    debounceMs: 1,
    maxWaitMs: 5,
    getCommittedProc: () => procs[pid],
    refreshCommitted: async () => procs[pid],
    previewProvisional: async () => ({ proc: procs[pid] }),
    prepareOperation: async ({ operationId: id, ...attempt }: Attempt) => planProcOperation({
      ...attempt,
      id,
      scope: 'private',
      pid,
      read: async () => ({ proc: procs[pid] }),
      simulate: async ({ updates, operationId }) => {
        const sim = await branch.simulate({ updates, ...(operationId ? { operationId } : {}) }) as { authorTimeMs?: number };
        if (operationId) simulated.set(operationId, sim);
        return asSimulated(sim);
      },
    }),
    commitUpdates: async ({ updates, operationId, expected }: Submitted) => {
      if (sent.length === 0) await gate;
      const from = operationId ? simulated.get(operationId) : undefined;
      const res = await branch.submit({
        updates,
        ...(operationId ? { operationId } : {}),
        ...(from?.authorTimeMs !== undefined ? { authorTimeMs: from.authorTimeMs } : {}),
      });
      assert.equal(res.accepted, true);
      procs = (res.states.procs as Procs).procs;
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
  assert.match(procs[pid].stdout ?? '', /Model set to alpha[\s\S]*Model set to beta/u);
});

// The pill is the person's only sign that typed input is not yet safe. It hides once the input is
// durable on this device (the session's submit resolves only then), so a reload at any point after
// keeps it; a refusal after the tab showed the input brings it back until dismissed.
test('the pill hides only once typed input is durable here: a reopen from the store at any point after holds it', { timeout: 60_000 }, async t => {
  const log = await makeLog(t);
  const { app } = log;
  let committed = (await read(app)).proc;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const statuses: { phase: string; text?: string }[] = [];
  let ctrl!: ReturnType<typeof createController>;
  const journal = outbox(app, webStorage(), async submission => {
    await gate;
    return (await app.submit({ ...submission, attest: true })).materialized();
  }, event => ctrl.onOperationSettled(event));
  ctrl = createController({
    pid,
    authorId: 'tab',
    orderedInput: true,
    operationJournal: journal,
    getCommittedProc: () => committed,
    refreshCommitted: async () => (committed = (await read(app)).proc),
    previewProvisional: async ({ batches }) => ({ proc: committed, batchResults: batches.map(batch => ({ batchId: batch.batchId, accepted: true })) }),
    prepareOperation: async ({ operationId: id, ...attempt }: Attempt) => planProcOperation({
      ...attempt,
      id,
      scope: app.applicationId,
      pid,
      read: () => read(app),
      simulate: async submission => asSimulated(await app.simulate(submission)),
    }),
    onStatus: status => statuses.push(status),
  });
  t.after(() => ctrl.destroy());
  ctrl.enqueue({ opKind: 'stdin', data: 'saved\r', barrier: true });
  const flushed = ctrl.flush();
  await until(() => statuses.at(-1)?.phase === 'committing');
  // Not yet in the session's custody: the pill shows it, and the store does not hold it
  assert.match(statuses.at(-1)?.text ?? '', /Committing/u);
  const early = await log.open(log.identity, log.store);
  assert.equal((await read(early)).proc.stdout, '', 'nothing durable before the pill could hide');
  release();
  await flushed;
  assert.equal(statuses.at(-1)?.phase, 'idle', 'the pill hides once the input is durable');
  const reopened = await log.open(log.identity, log.store);
  assert.equal((await read(reopened)).proc.stdout, 'saved\r', 'a reload right after the pill hid keeps the input');
});

test('input the log refuses after this tab showed it stays on the pill until dismissed, never only a notice that times out', async t => {
  const statuses: { phase: string; text?: string; refused?: boolean }[] = [];
  const proc = { step: 0, checkpointRoot: 'zero' };
  const ctrl = createController({
    pid,
    authorId: 'tab',
    noticeTtlMs: 5,
    getCommittedProc: () => proc,
    previewProvisional: async () => ({ proc }),
    commitUpdates: async () => {},
    onStatus: status => statuses.push(status),
  });
  t.after(() => ctrl.destroy());
  ctrl.onOperationSettled({ id: 'proc.typed', status: 'rejected', affected: ['proc.typed'], ordered: false, reason: 'proc:deliver_denied', revised: true });
  await new Promise(resolve => setTimeout(resolve, 40));
  assert.equal(statuses.at(-1)?.phase, 'conflict', 'still shown past the notice time');
  assert.match(statuses.at(-1)?.text ?? '', /rejected at settlement · proc:deliver_denied/u);
  assert.equal(statuses.at(-1)?.refused, true);
  assert.equal(ctrl.getState().refusedInput?.id, 'proc.typed');
  assert.equal(ctrl.dismissRefusal(), true);
  assert.equal(statuses.at(-1)?.phase, 'idle');
  assert.equal(ctrl.dismissRefusal(), false);
});

async function nanoDraft(t: TestContext, { root = false } = {}) {
  const { app } = await makeLog(t, { nano: root ? 'root' : 'shared' });
  const readBasis = async () => (await readDesktopProcessBasis(app, pid, {}, 'procs')) as Awaited<ReturnType<PlanOptions['read']>> & { proc: ProcRecord };
  const original = await readBasis();
  const startedAt = Date.now();
  const options = {
    id: 'proc.nano',
    scope: app.applicationId,
    pid,
    expected: procBasis(original.proc),
    conditional: true,
    expectedReads: original.reads,
    ordered: true,
    read: readBasis,
    simulate: async (input: Parameters<LogApplicationSession['simulate']>[0]) => asSimulated(await app.simulate(input)),
    updates: build('hello\x18y\r'),
  };
  const peer = async (updates: Parameters<LogApplicationSession['submit']>[0]['updates'], id = 'peer.write') => {
    const ref = await app.submit({ operationId: id, updates, authorTimeMs: startedAt - 1 });
    const receipt = await ref.materialized();
    assert.equal(receipt.outcome, 'accepted', receipt.rejectionCode ?? undefined);
  };
  return { app, original, options, read: readBasis, peer };
}

test('conditional Nano save survives unrelated input and a sibling write, leaving directory metadata unchanged', async t => {
  const { app, original, options, read: readBasis, peer } = await nanoDraft(t);
  assert.match(original.proc.stdout ?? '', /GNU nano/);
  const question = await planProcOperation({ ...options, updates: build('hello\x18') });
  const prompt = await app.simulate(question.intent.submission);
  assert.match((prompt.states.procs as Procs).procs[pid].stdout ?? '', /Save modified buffer\?/);
  assert.equal((prompt.states.procs as Procs).procs[pid].status, 'waiting');
  assert.deepEqual(await readBasis(), original);

  const task = await planProcOperation(options);
  const { submission } = task.intent;
  assert.deepEqual(submission.expects, []);
  assert.deepEqual(submission.updates.map(u => u.command), ['assertReads', 'deliver']);
  assert.equal((submission.updates[1].input as ProcInput).arguments.inputAfter, original.proc.lastInput ?? null);
  const guard = (submission.updates[0].input as ProcInput).arguments;
  assert.deepEqual(Object.keys(guard), ['basedOnReads']);
  assert.deepEqual(guard.basedOnReads, { '/shared': { version: 1 }, '/shared/saved.txt': null });

  const stat = () => app.query('vfs', { query: 'stat', arguments: { path: '/shared' } });
  const dir = await stat();
  await peer([
    ...buildProcUpdates('peer', [{ opKind: 'stdin', data: 'other' }]),
    vfsChange('writeFile', { path: '/shared/peer.txt', text: 'peer' }),
  ]);
  const preview = await app.simulate(submission);
  assert.match((preview.states.procs as Procs).procs[pid].stdout ?? '', /Wrote 1 line/);
  assert.equal((preview.states.procs as Procs).procs[pid].status, 'exited');
  const storage = webStorage();
  const offline = outbox(app, storage, async () => { throw Error('offline'); });
  const broad = structuredClone(task);
  (broad.intent.submission.expects as unknown[]).push({ topic: 'vfs', lastOpId: null });
  await assert.rejects(offline.send(broad), /scope mismatch/);
  const mkdir = structuredClone(task);
  const guardUpdate = mkdir.intent.submission.updates[0] as { command: string; input: { command: string; arguments: Record<string, unknown> } };
  guardUpdate.command = guardUpdate.input.command = 'mkdir';
  guardUpdate.input.arguments.path = '/shared';
  await assert.rejects(offline.send(mkdir), /scope mismatch/);
  const tampered = structuredClone(task);
  delete ((tampered.intent.submission.updates[0].input as ProcInput).arguments.basedOnReads as Record<string, unknown>)['/shared'];
  await assert.rejects(offline.send(tampered), /scope mismatch/);
  await assert.rejects(offline.send(task), /Process receipt is pending/);
  const recovered = outbox(app, storage, async saved => {
    assert.deepEqual(saved, submission);
    return (await app.submit({ ...saved, attest: true })).materialized();
  });
  await recovered.recover({ resend: true });
  assert.equal((await readBasis()).proc.exitCode, 0);
  assert.deepEqual(await stat(), dir);
  const contents = (path: string) => app.query('vfs', { query: 'readRange', arguments: { path, encoding: 'utf8' } }) as Promise<VfsContent>;
  assert.equal((await contents('/shared/saved.txt')).text, 'hello\n');
  assert.equal((await contents('/shared/peer.txt')).text, 'peer');
});

for (const race of ['input', 'target', 'directory'] as const) {
  test('conditional Nano rejects moved ' + race + ' without publishing any changes', async t => {
    const { app, options, read: readBasis, peer } = await nanoDraft(t);
    const task = await planProcOperation(options);
    const updates = race === 'input'
      ? build('other')
      : race === 'directory'
        ? [vfsChange('delete', { path: '/shared' })]
        : [vfsChange('writeFile', { path: '/shared/saved.txt', text: 'peer' })];
    await peer(updates);
    const before = await readBasis();
    const stale = await (await app.submit(task.intent.submission)).materialized();
    assert.equal(stale.outcome, 'rejected');
    assert.equal(stale.rejectionCode, race === 'input' ? 'proc:input_moved'
      : race === 'target' ? 'vfs:stale_read: /shared/saved.txt' : 'vfs:stale_read: /shared');
    assert.deepEqual(await readBasis(), before);
    if (race === 'directory') assert.equal((await readBasis()).reads?.['/shared'], undefined);
    await assert.rejects(planProcOperation({ ...options, id: 'proc.replan' }), /proc:prompt_changed|vfs:stale_read/);
  });
}

test('root saves guard the destination and accept unrelated concurrent writes', async t => {
  const { app, options, peer } = await nanoDraft(t, { root: true });
  const question = await planProcOperation({ ...options, updates: build('hello\x18') });
  assert.deepEqual(question.intent.submission.expects, []);
  const task = await planProcOperation(options);
  assert.deepEqual(task.intent.submission.expects, []);
  assert.deepEqual(task.intent.submission.updates[0], vfsChange('assertReads', { basedOnReads: { '/saved.txt': null } }));
  await peer([vfsChange('writeFile', { path: '/other.txt', text: 'peer' })], 'peer.unrelated');
  const preview = await app.simulate(task.intent.submission);
  assert.deepEqual(preview.outcomes.map(o => o.outcome), ['accepted', 'accepted']);
  await peer([vfsChange('writeFile', { path: '/saved.txt', text: 'other' })]);
  const stale = await (await app.submit(task.intent.submission)).materialized();
  assert.equal(stale.rejectionCode, 'vfs:stale_read: /saved.txt');
  await assert.rejects(planProcOperation({ ...options, id: 'proc.replan' }), /vfs:stale_read/);
});

test('staged process drafts stay local past debounce, then publish once against the original reads', async t => {
  const events: { conditional?: boolean; expectedReads?: unknown; updates: readonly unknown[] }[] = [];
  const previews: unknown[][] = [];
  const packets: unknown[] = [];
  const proc = { step: 2, checkpointRoot: 'head' };
  const reads = { procs: 'p2', vfs: 'v1' } as unknown as DriveReads;
  const ctrl = createController({
    pid,
    authorId: 'me',
    getCommittedProc: () => proc,
    getDraftReads: () => reads,
    signals: { available: true, send: async (_t, p) => { packets.push(p); }, async *subscribe() {} },
    previewProvisional: async ({ batches }) => { previews.push(batches); return { proc }; },
    debounceMs: 2,
    maxWaitMs: 5,
    maxOpsPerBatch: 1,
    prepareOperation: async input => ({ intent: { submission: input } }),
    commitUpdates: async input => { events.push(input); },
  });
  t.after(() => ctrl.destroy());
  ctrl.enqueue({ opKind: 'message', data: { action: 'one' } });
  ctrl.enqueue({ opKind: 'message', data: { action: 'two' } });
  await new Promise(resolve => setTimeout(resolve, 25));
  assert.equal(events.length, 0);
  assert.equal(packets.length, 0);
  assert.equal((previews.at(-1)![0] as { updates: unknown[] }).updates.length, 2);
  await assert.rejects(ctrl.flush({ requireSaved: true }), /Done/);
  await ctrl.flush();
  assert.equal(events.length, 1);
  assert.equal(events[0].conditional, true);
  assert.deepEqual(events[0].expectedReads, reads);
  assert.equal(events[0].updates.length, 2);
});

test('staged input snaps back on head change and never automatically replays a refused batch', async t => {
  for (const race of ['proc', 'queued', 'file', 'submit'] as const) {
    let proc: { step: number; checkpointRoot: string; lastInput?: string } = { step: 1, checkpointRoot: 'one' };
    let reads: Record<string, { version: number }> = { '/saved.txt': { version: 1 } };
    const frames: { checkpointRoot?: string | null; stdout?: string }[] = [];
    const attempts: unknown[] = [];
    const ctrl = createController({
      pid,
      authorId: 'me',
      orderedInput: true,
      getCommittedProc: () => proc,
      getDraftReads: () => reads,
      draftPaths: () => ['/saved.txt'],
      previewProvisional: async () => ({ proc: { ...proc, stdout: 'draft' } }),
      onDisplayProc: p => { frames.push(p); },
      prepareOperation: async input => ({ intent: { submission: input } }),
      commitUpdates: async input => { attempts.push(input); throw Object.assign(Error('assumption_failed'), { outcome: 'rejected' }); },
    });
    t.after(() => ctrl.destroy());
    ctrl.enqueue({ opKind: 'stdin', data: 'hello\x18' });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(frames.at(-1)?.stdout, 'draft');
    if (race === 'proc') proc = { ...proc, checkpointRoot: 'other' };
    if (race === 'queued') proc = { ...proc, lastInput: 'another input' };
    if (race === 'file') {
      reads = { ...reads, '/unrelated': { version: 1 } };
      ctrl.onCommittedProc(fake(proc));
      assert.equal(ctrl.getState().staleDraft, false);
      reads = { ...reads, '/saved.txt': { version: 2 } };
    }
    if (race === 'submit') await ctrl.flush();
    else ctrl.onCommittedProc(fake(proc));
    assert.equal(ctrl.getState().staleDraft, true, race);
    assert.equal(frames.at(-1)?.checkpointRoot, proc.checkpointRoot);
    assert.equal(frames.at(-1)?.stdout, undefined);
    assert.equal(ctrl.getState().localDraft?.ops[0].data, 'hello\x18');
    await ctrl.flush();
    assert.equal(attempts.length, race === 'submit' ? 1 : 0);
    assert.equal(ctrl.discardDraft(), true);
    assert.equal(ctrl.getState().staleDraft, false);
  }
});

test('staged Nano cancellation followed by another exit can save the same buffer', async t => {
  const { app, options } = await nanoDraft(t);
  const draft = 'hello\x18\x03\x18';
  const ask = await planProcOperation({ ...options, updates: build(draft) });
  const preview = await app.simulate(ask.intent.submission);
  const output = (preview.states.procs as Procs).procs[pid].stdout ?? '';
  assert.ok(output.lastIndexOf('Save modified buffer?') > output.lastIndexOf('Cancelled'), output.slice(-220));
  const task = await planProcOperation({ ...options, updates: buildProcUpdates(pid, [{ opKind: 'stdin', data: draft + 'y\r' }], { stepMode: 'editor' }) });
  assert.equal((await (await app.submit(task.intent.submission)).materialized()).outcome, 'accepted');
  assert.equal((await app.query('vfs', { query: 'readRange', arguments: { path: '/shared/saved.txt', encoding: 'utf8' } }) as VfsContent).text, 'hello\n');
});

test('staged Nano keeps text visible while choosing a save destination', async t => {
  const { app, options } = await nanoDraft(t);
  const input = [{ opKind: 'stdin' as const, data: 'hello\x18y' }];
  const updates = buildProcUpdates(pid, input, { stepMode: 'editor' });
  const task = await planProcOperation({ ...options, updates });
  const result = await app.simulate(task.intent.submission);
  const output = (result.states.procs as Procs).procs[pid].stdout ?? '';
  assert.match(output, /Write to File|File Name to Write/);
  assert.match(output, /hello/);
});

test('an editor can save twice and reject delete after a same-version replacement', async t => {
  const { createOsBridge } = await import('../../session/os-bridge.ts');
  const { app } = await makeLog(t);
  const file = createOsBridge(app).file('/shared/draft.txt');
  const saved = await file.writeText('a', { expectedVersion: 0 });
  const { savedFileRevision } = await import('../../docs/tutorial/templates/desktop/workspace-apps.ts');
  const next = await savedFileRevision(app, file, saved);
  assert.ok(next);
  const again = await file.writeText('b', next);
  assert.equal(again.version, 2);
  const draft = await file.readSnapshot();
  await file.remove(draft);
  await file.writeText('a', { expectedVersion: 0 });
  await file.writeText('b');
  assert.equal(await savedFileRevision(app, file, again), null);
  await assert.rejects(file.remove(draft), /vfs:stale_read/);
  assert.equal(await file.readText(), 'b');
});

test('a late staged refusal preserves both the submitted input and newer unsent input for review', async t => {
  const proc = { step: 1, checkpointRoot: 'old' };
  let signed!: string;
  const controller = createController({
    pid,
    authorId: 'tab',
    orderedInput: true,
    getCommittedProc: () => proc,
    getDraftReads: () => ({}),
    previewProvisional: async () => ({ proc }),
    operationJournal: {
      status: () => ({ unreadable: false, pending: 0, watching: 0, unknown: false }),
      dependencies: () => [],
      recover: async () => {},
      send: async (task: { id: string }) => { signed = task.id; return { outcome: 'accepted' }; },
    } as ProcOutbox,
    prepareOperation: async ({ operationId }) => ({ id: operationId, intent: {} }),
  });
  t.after(() => controller.destroy());
  controller.enqueue({ opKind: 'stdin', data: 'original' });
  await controller.flush();
  controller.enqueue({ opKind: 'stdin', data: 'later' });
  controller.onOperationSettled({ id: signed, status: 'rejected', reason: 'proc:state_moved', affected: [signed], ordered: true });
  const state = controller.getState();
  assert.equal(state.staleDraft, true);
  assert.deepEqual(state.localDraft?.ops.map(op => op.data), ['original', 'later']);
  assert.equal(controller.discardDraft(), true);
});

test('an immediate action displays the planned frame before submission without a second simulation', async t => {
  for (const mode of ['shared', 'private'] as const) {
    const start = { step: 0, checkpointRoot: 'before' };
    const next = { step: 1, checkpointRoot: 'after', stdout: 'updated' };
    let current = start;
    const displays: [string | undefined, boolean][] = [];
    const calls: { updates: readonly unknown[] }[] = [];
    const packets: unknown[] = [];
    const submit = Promise.withResolvers<{ selectProcess?: unknown; updates: readonly unknown[] }>();
    const release = Promise.withResolvers<void>();
    const simulate = async (spec: { updates: readonly unknown[] }) => {
      calls.push(spec);
      return { outcomes: [{ outcome: 'accepted' as const }], states: { procs: { procs: { [pid]: next, other: {} } } } };
    };
    const { methods } = localSandboxExtensions(fake<Parameters<typeof localSandboxExtensions>[0]>({
      app: { can: () => true, simulate, branch: async () => ({ simulate }) },
    }));
    const ctrl = createController({
      pid,
      mode,
      authorId: 'tab',
      getCommittedProc: () => current,
      signals: { available: true, async send(_t, packet) { packets.push(packet.status); }, async *subscribe() {} },
      previewProvisional: params => methods['sandbox.previewProvisional'](params),
      prepareOperation: ({ operationId: id, ...attempt }: Attempt) => planProcOperation({
        ...attempt,
        id,
        scope: 'log',
        pid,
        read: async () => ({ proc: current }),
        simulate: async input => asSimulated(await methods['sandbox.simulate']({ mode, ...input, updates: [...input.updates] })),
      }),
      commitUpdates: async input => { submit.resolve(input); await release.promise; current = next; },
      onDisplayProc: (p, meta) => displays.push([p.stdout, meta.provisional]),
    });
    t.after(() => { release.resolve(); ctrl.destroy(); });
    ctrl.enqueue({ opKind: 'message', data: { action: 'next' }, barrier: true });
    const signed = await submit.promise;
    ctrl.onCommittedProc(fake(start));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls.length, 1, 'one simulation even when an unchanged refresh arrives while signing');
    assert.deepEqual(displays, [['updated', true]]);
    assert.equal(signed.selectProcess, undefined);
    assert.deepEqual(signed.updates, calls[0].updates);
    release.resolve();
    await ctrl.flush();
    assert.deepEqual(displays.at(-1), ['updated', false]);
    assert.deepEqual(packets, mode === 'shared' ? ['committing', 'committed'] : []);
  }
});

test('a late plan cannot paint over a newer combined preview or a replacement at the same step', async t => {
  for (const race of ['typing', 'replacement'] as const) {
    const ready = Promise.withResolvers<Simulated>();
    const signing = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    const seen: (string | null | undefined)[] = [];
    const projected = { step: 2, checkpointRoot: 'first' };
    let current = { step: 1, checkpointRoot: 'start' };
    const ids = ['one', 'z-parent', 'two', 'a-child'];
    const ctrl = createController({
      pid,
      authorId: 'tab',
      getCommittedProc: () => current,
      debounceMs: 60000,
      now: () => frozenNow,
      makeId: () => ids.shift()!,
      onDisplayProc: proc => seen.push(proc.checkpointRoot),
      previewProvisional: async ({ batches }) => ({ proc: { checkpointRoot: 'combined:' + batches.length } }),
      prepareOperation: async ({ operationId: id, ...attempt }: Attempt) => planProcOperation({
        ...attempt,
        id,
        scope: 'log',
        pid,
        read: async () => ({ proc: current }),
        simulate: () => ready.promise,
      }),
      commitUpdates: async () => { signing.resolve(); await finish.promise; },
    });
    t.after(() => { finish.resolve(); ctrl.destroy(); });
    ctrl.enqueue({ opKind: 'message', data: 'first', barrier: true });
    if (race === 'typing') ctrl.enqueue({ opKind: 'message', data: 'second' });
    else {
      current = { ...current, checkpointRoot: 'replacement' };
      ctrl.onCommittedProc(fake(current));
    }
    await new Promise(resolve => setImmediate(resolve));
    ready.resolve({ outcomes: [{ outcome: 'accepted' }], states: { procs: { procs: { [pid]: projected } } } });
    await signing.promise;
    assert.ok(!seen.includes('first'));
    if (race === 'typing') assert.deepEqual(seen, ['combined:2']);
    ctrl.destroy();
    finish.resolve();
  }
});

const cookedChar = (data: string) => ({ opKind: 'stdin' as const, data, predicted: true, deferPreview: true });

test('locally echoed cooked lines stay unsigned and skip Wasm until the line is submitted', async t => {
  for (const mode of ['shared', 'private', 'staged'] as const) {
    const proc = { step: 0, checkpointRoot: 'before' };
    const calls: string[] = [];
    const packets: unknown[] = [];
    const writes: unknown[] = [];
    const displays: unknown[] = [];
    const ctrl = createController({
      pid,
      mode: mode === 'private' ? 'private' : 'shared',
      authorId: 'local',
      orderedInput: true,
      getDraftReads: mode === 'staged' ? () => ({}) : null,
      getCommittedProc: () => proc,
      debounceMs: 1,
      maxWaitMs: 2,
      maxOpsPerBatch: 1,
      previewDebounceMs: 1,
      previewMaxWaitMs: 2,
      signals: { available: true, async send(_t, packet) { packets.push(packet); }, async *subscribe() {} },
      previewProvisional: async () => { calls.push('preview'); return { proc }; },
      prepareOperation: async ({ updates }) => { calls.push('plan'); return { intent: { submission: updates } }; },
      commitUpdates: async updates => { writes.push(updates); },
      onDisplayProc: p => { displays.push(p); },
    });
    t.after(() => ctrl.destroy());
    ctrl.onCommittedProc(fake(proc));
    ctrl.enqueue(cookedChar('px'));
    ctrl.enqueue(cookedChar('\x7f'));
    ctrl.enqueue(cookedChar('rint(42)'));
    ctrl.onCommittedProc(fake({ ...proc }));
    await ctrl.flush({ background: true });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.deepEqual(calls, [], mode + ' ran a guest for an unfinished line');
    assert.deepEqual(packets, []);
    assert.deepEqual(writes, []);
    assert.deepEqual(displays, [proc], 'refresh keeps the predicted line visible');
    await assert.rejects(ctrl.flush({ requireSaved: true }), /Done|Submit/);
    ctrl.enqueue({ opKind: 'stdin', data: '\r', barrier: true });
    await ctrl.flush();
    assert.deepEqual(calls, ['plan']);
    assert.deepEqual(writes, [build('px\x7frint(42)\r')]);
  }
});

test('discard clears local echo, a changed prompt pauses it, and unpredicted controls resume preview', async t => {
  const paints: (string | null | undefined)[] = [];
  const previews: unknown[] = [];
  const writes: unknown[] = [];
  let proc = { step: 1, checkpointRoot: 'before' };
  const ctrl = createController({
    pid,
    authorId: 'tab',
    orderedInput: true,
    getCommittedProc: () => proc,
    debounceMs: 60000,
    previewProvisional: async ({ batches }) => { previews.push(batches[0].updates); return { proc }; },
    commitUpdates: async update => { writes.push(update); },
    onDisplayProc: p => paints.push(p.checkpointRoot),
  });
  t.after(() => ctrl.destroy());
  ctrl.onCommittedProc(fake(proc));
  ctrl.enqueue(cookedChar('drop'));
  assert.equal(ctrl.discardDraft(), true);
  assert.deepEqual(paints, ['before', 'before']);
  ctrl.enqueue(cookedChar('keep'));
  proc = { step: 1, checkpointRoot: 'different' };
  ctrl.onCommittedProc(fake(proc));
  assert.equal(ctrl.getState().staleDraft, true);
  assert.equal(ctrl.getState().localDraft?.ops[0].data, 'keep');
  assert.equal(paints.at(-1), 'different');
  await ctrl.flush();
  assert.deepEqual(writes, []);
  assert.equal(ctrl.discardDraft(), true);
  ctrl.enqueue(cookedChar('x'));
  ctrl.enqueue({ opKind: 'stdin', data: '\t' });
  assert.deepEqual(previews, [build('x\t')]);
  assert.ok(!ctrl.getState().localDraft?.ops[0].deferPreview);
});

test('background flush preserves explicit Done and held prompts but drains ordinary input', async t => {
  for (const kind of ['staged', 'prompt', 'live'] as const) {
    const proc = { step: 0 };
    const writes: unknown[] = [];
    const ctrl = createController({
      pid,
      authorId: 'local',
      getCommittedProc: () => proc,
      debounceMs: 60000,
      holdForBarrier: kind === 'prompt',
      getDraftReads: kind === 'staged' ? () => ({}) : null,
      previewProvisional: async () => ({ proc }),
      prepareOperation: async ({ updates }) => ({ intent: { submission: updates } }),
      commitUpdates: async updates => { writes.push(updates); },
    });
    t.after(() => ctrl.destroy());
    ctrl.enqueue({ opKind: 'stdin', data: 'partial' });
    await ctrl.flush({ background: true });
    assert.equal(writes.length, kind === 'live' ? 1 : 0);
    await ctrl.flush();
    assert.deepEqual(writes, [build('partial')]);
  }
});

test('a guarded interaction prepares one fact without speculative RPCs or retyping across process changes', async () => {
  const proc = {
    pid,
    incarnation: 2,
    stateRoot: 'a'.repeat(64),
    lastInput: 'last',
    step: 4,
    status: 'waiting' as const,
    waitReason: 'stdin' as const,
    fileGuard: { path: '/shared/notes.txt', digest: 'f'.repeat(64) },
  };
  const ops = [
    { opKind: 'stdin' as const, data: 'hello' },
    {
      opKind: 'interaction' as const,
      steps: [
        { data: '?', expect: { status: 'stdin' as const, lines: ['Confirm'] } },
        { data: 'y', expect: { status: 'exited' as const, write: '/shared/notes.txt' } },
      ],
    },
  ];
  const updates = buildProcUpdates(pid, ops);
  const plan = (overrides: Omit<Partial<PlanOptions>, 'includePreview'> = {}) => planProcOperation({
    id: 'job.once',
    scope: 'here',
    pid,
    expected: procBasis(proc),
    updates,
    ordered: true,
    read: async () => ({ proc }),
    simulate: () => assert.fail('preflight repeated'),
    ...overrides,
  });
  const task = await plan();
  const result = task.intent.submission.updates as unknown as {
    command: string;
    input: { arguments: { steps: { data: string }[]; inputAfter: string; expectedProcess: { stateRoot: string } } };
  }[];
  assert.deepEqual(result.map(u => u.command), ['interact']);
  assert.deepEqual(result[0].input.arguments.steps.map(step => step.data), ['hello', '?', 'y']);
  assert.equal(result[0].input.arguments.inputAfter, 'last');
  assert.equal(result[0].input.arguments.expectedProcess.stateRoot, proc.stateRoot);
  await assert.rejects(plan({ read: async () => ({ proc: { ...proc, step: 5 } }) }), /prompt_changed/);
  await assert.rejects(plan({ read: async () => ({ proc: { ...proc, fileGuard: { path: '/other' } as typeof proc.fileGuard } }) }), /file_changed/);
  assert.throws(() => buildProcUpdates(pid, [...ops, { opKind: 'stdin', data: 'after' }]), /prompt_changed/);
});

test('a process journal, guarded input and staged save all stay on the selected tree', async () => {
  const childPid = 'child';
  const topic = 'proc-tree/root';
  const scope = 'app';
  const proc = { pid: childPid, incarnation: 1, step: 4, stateRoot: 'before', lastInput: 'op3' };
  const ops = [{ opKind: 'deliver' as const, data: 'hi', kind: 'stdin' as const }];
  const updates = buildProcUpdates(childPid, ops, { topic });
  const task = await planProcOperation({
    id: 'input.tree',
    scope,
    pid: childPid,
    topic,
    ordered: true,
    expected: procBasis(proc),
    read: async () => ({ proc, reads: {} }),
    updates,
    simulate: async spec => ({
      outcomes: spec.updates.map(u => ({
        outcome: 'accepted' as const,
        ...(u.topic === topic ? { applies: [{ topic: 'vfs', commands: [{ command: 'writeFile', arguments: { path: '/shared/foo' } }] }] } : {}),
      })),
      states: { [topic]: { procs: { [childPid]: proc } } },
    }),
    conditional: true,
    expectedReads: {},
  });
  const seen: { updates: readonly { topic: string; command: string; input: unknown }[] }[] = [];
  const opts = {
    scope,
    pid: childPid,
    storage: webStorage(),
    key: 'tree',
    lookup: () => null,
    submit: async (spec: typeof seen[number]) => { seen.push(spec); return { outcome: 'accepted' }; },
  };
  await createProcOutbox({ ...opts, topic }).send(task);
  assert.deepEqual(seen[0].updates.map(update => [update.topic, update.command]), [['vfs', 'assertReads'], [topic, 'deliver']]);
  assert.equal((seen[0].updates[1].input as ProcInput).arguments.inputAfter, 'op3');
  await assert.rejects(createProcOutbox({ ...opts, key: 'wrong', topic: 'proc-tree/other' }).send(task), /scope mismatch/);
  assert.equal(seen.length, 1);
});

test('cooked line-mode REPL rebases cleanly across peer resize or peer line instead of dropping into staleDraft', async t => {
  const base = {
    pid,
    incarnation: 1,
    step: 2,
    checkpointRoot: 'cp2',
    stateRoot: 'sr2',
    status: 'waiting' as const,
    waitReason: 'stdin' as const,
    tty: { cols: 80, rows: 24, echo: true, raw: false },
    lastInput: 'op1',
  };
  let current = base;
  const sends: unknown[] = [];
  const ctrl = createController({
    pid,
    authorId: 'peer-a',
    orderedInput: true,
    rebaseLineMode: true,
    allowOrdered: () => false,
    getCommittedProc: () => current,
    previewProvisional: acceptAll,
    prepareOperation: async input => ({ intent: { submission: input, projection: { ...current, step: current.step + 1 } } }),
    commitUpdates: async input => { sends.push(input); },
    debounceMs: 60_000,
    maxWaitMs: 60_000,
  });
  t.after(() => ctrl.destroy());

  // Peer A submits a Python expression while Peer B's resize or line advances step 2 -> 3
  ctrl.enqueue({ opKind: 'stdin', data: 'x = 42\r' });
  current = { ...base, step: 3, checkpointRoot: 'cp3', stateRoot: 'sr3', lastInput: 'op2' };
  await ctrl.flush();
  assert.equal(sends.length, 1, 'line-mode REPL rebases and commits instead of losing input');
  assert.equal(ctrl.getState().staleDraft, false);

  // Raw-mode TUI (raw: true) still holds staleDraft for prompt safety when step moves
  ctrl.enqueue({ opKind: 'stdin', data: 'q\r' });
  current = { ...current, step: 4, checkpointRoot: 'cp4', stateRoot: 'sr4', tty: { cols: 80, rows: 24, echo: false, raw: true } };
  await ctrl.flush();
  assert.equal(sends.length, 1, 'raw-mode TUI must not silently rebase Enter across moved state');
  assert.equal(ctrl.getState().staleDraft, true);
});

test('transient FOLD_INTERRUPTED during prepareOperation or pre-custody submit retries cleanly without locking the terminal', async t => {
  const base = {
    pid,
    incarnation: 1,
    step: 1,
    checkpointRoot: 'cp1',
    stateRoot: 'sr1',
    status: 'waiting' as const,
    waitReason: 'stdin' as const,
    tty: { cols: 80, rows: 24, echo: true, raw: false },
    lastInput: 'op0',
  };
  let prepareCalls = 0;
  const sends: unknown[] = [];
  const ctrl = createController({
    pid,
    authorId: 'peer-b',
    orderedInput: true,
    rebaseLineMode: true,
    getCommittedProc: () => base,
    refreshCommitted: async () => base,
    previewProvisional: acceptAll,
    prepareOperation: async input => {
      prepareCalls++;
      if (prepareCalls === 1) throw Object.assign(new Error('FOLD_INTERRUPTED: waiting for content deadbeef'), { code: 'FOLD_INTERRUPTED' });
      return { intent: { submission: input, projection: { ...base, step: 2 } } };
    },
    commitUpdates: async input => { sends.push(input); },
    debounceMs: 60_000,
    maxWaitMs: 60_000,
  });
  t.after(() => ctrl.destroy());
  ctrl.enqueue({ opKind: 'stdin', data: 'pb1=100\r', barrier: true });
  await ctrl.flush({ requireSaved: true });
  assert.equal(prepareCalls, 2);
  assert.equal(sends.length, 1);
  assert.equal(ctrl.getState().localDraft, null);
  assert.equal(ctrl.getState().staleDraft, false);

  // Pre-custody FOLD_INTERRUPTED inside createProcOutbox.send cleans up the prepared entry instead of marking Receipt unknown
  const storage = webStorage();
  const task = await planProcOperation({
    id: 'proc.precustody',
    scope: 'app',
    pid,
    topic: 'procs',
    ordered: true,
    expected: procBasis(base),
    read: async () => ({ proc: base }),
    updates: buildProcUpdates(pid, [{ opKind: 'stdin', data: 'y=2\r' }]),
    simulate: async spec => ({
      outcomes: spec.updates.map(() => ({ outcome: 'accepted' })),
      states: { procs: { procs: { [pid]: { ...base, step: 2 } } } },
    }),
  });
  const box = createProcOutbox({
    scope: 'app',
    pid,
    topic: 'procs',
    storage,
    key: 'precustody',
    lookup: async () => null,
    submit: async () => { throw Object.assign(new Error('FOLD_INTERRUPTED: waiting for content abcd'), { code: 'FOLD_INTERRUPTED' }); },
  });
  await assert.rejects(box.send(task), (err: Error & { unsent?: boolean }) => err.unsent === true);
  assert.equal(box.status().unknown, false);
  assert.equal(box.status().pending, 0);

  // Custody-taken submit whose materialization threw transiently stays stored and resolves pending without Receipt unknown
  const storedBox = createProcOutbox({
    scope: 'app',
    pid,
    topic: 'procs',
    author: 'me',
    storage: webStorage(),
    key: 'pending-custody',
    lookup: async id => ({
      id,
      inspect: async () => ({ applicationId: 'app', operationId: id, author: 'me', opId: id, materialized: null, excluded: false, finalized: false }),
      materialized: async () => ({ outcome: 'accepted' }),
    }),
    submit: async () => { throw new Error('materialization interrupted'); },
  });
  const pendingRes = await storedBox.send(task);
  assert.equal(pendingRes?.outcome, 'pending');
  assert.equal(storedBox.status().unknown, false);
  assert.equal(storedBox.status().pending, 1);
});

test('prepareOperation reports granular download/execution progress and flips canCancelCommit off before signing', async t => {
  const base = {
    pid,
    incarnation: 1,
    step: 1,
    checkpointRoot: 'cp1',
    stateRoot: 'sr1',
    status: 'waiting' as const,
    waitReason: 'stdin' as const,
    tty: { cols: 80, rows: 24, echo: true, raw: false },
    lastInput: 'op0',
  };
  const statuses: { phase: string; text?: string; commitStage?: string | null; commitProgress?: { received?: number; total?: number; fraction?: number } | null; canCancelCommit?: boolean }[] = [];
  let releaseSend!: () => void;
  const ctrl = createController({
    pid,
    authorId: 'peer-progress',
    orderedInput: true,
    getCommittedProc: () => base,
    refreshCommitted: async () => base,
    previewProvisional: acceptAll,
    prepareOperation: async (input, { onProgress, signal }: { onProgress?: (progress: Record<string, unknown>) => void; signal?: AbortSignal } = {}) => {
      assert.equal(signal instanceof AbortSignal, true);
      assert.equal(typeof onProgress, 'function');
      onProgress?.({ stage: 'downloading', detail: 'Downloading checkpoint (2.4 MB / 12 MB · 20%)…', received: 2_400_000, total: 12_000_000, fraction: 0.2 });
      onProgress?.({ stage: 'executing', detail: 'Running Python…' });
      return { intent: { submission: input, projection: { ...base, step: 2 } } };
    },
    commitUpdates: async () => new Promise<void>(resolve => { releaseSend = resolve; }),
    onStatus: st => statuses.push(st as Parameters<typeof statuses.push>[0]),
    debounceMs: 60_000,
    maxWaitMs: 60_000,
  });
  t.after(() => ctrl.destroy());

  ctrl.enqueue({ opKind: 'stdin', data: "'3'\r", barrier: true });
  const flushed = ctrl.flush();
  await until(() => typeof releaseSend === 'function');

  const downloadStatus = statuses.find(st => st.commitStage === 'downloading');
  assert.ok(downloadStatus, 'emits downloading stage');
  assert.equal(downloadStatus.text, 'Downloading checkpoint (2.4 MB / 12 MB · 20%)…');
  assert.equal(downloadStatus.commitProgress?.received, 2_400_000);
  assert.equal(downloadStatus.commitProgress?.total, 12_000_000);
  assert.equal(downloadStatus.commitProgress?.fraction, 0.2);
  assert.equal(downloadStatus.canCancelCommit, true);

  const execStatus = statuses.find(st => st.commitStage === 'executing');
  assert.ok(execStatus, 'emits executing stage');
  assert.equal(execStatus.text, 'Running Python…');
  assert.equal(execStatus.canCancelCommit, true);

  const sendingStatus = statuses.at(-1)!;
  assert.equal(sendingStatus.phase, 'committing');
  assert.equal(sendingStatus.commitStage, 'sending');
  assert.match(sendingStatus.text ?? '', /Committing .*sending/u);
  assert.equal(sendingStatus.canCancelCommit, false, 'cannot cancel once post-sign sending begins');
  assert.equal(ctrl.cancelCommit(), false, 'cancelCommit refuses to cancel an in-flight signed send');

  releaseSend();
  await flushed;
  assert.equal(statuses.at(-1)?.phase, 'idle');
});

test('prepareTimeoutMs aborts a stalled prepareOperation, moves draft to suspendedBatch, and retries cleanly', async t => {
  const base = {
    pid,
    incarnation: 1,
    step: 1,
    checkpointRoot: 'cp1',
    stateRoot: 'sr1',
    status: 'waiting' as const,
    waitReason: 'stdin' as const,
    tty: { cols: 80, rows: 24, echo: true, raw: false },
    lastInput: 'op0',
  };
  const statuses: { phase: string; text?: string; timedOut?: boolean; hasDraft?: boolean; canFlushNow?: boolean; canCancelCommit?: boolean }[] = [];
  const errors: unknown[] = [];
  const sends: unknown[] = [];
  let attempt = 0;
  let firstSignalAborted = false;
  const ctrl = createController({
    pid,
    authorId: 'peer-timeout',
    orderedInput: true,
    prepareTimeoutMs: 40,
    getCommittedProc: () => base,
    refreshCommitted: async () => base,
    previewProvisional: acceptAll,
    prepareOperation: async (input, { onProgress, signal }: { onProgress?: (progress: Record<string, unknown>) => void; signal?: AbortSignal } = {}) => {
      attempt += 1;
      if (attempt === 1) {
        onProgress?.({ stage: 'downloading', detail: 'Downloading checkpoint (128 KB)…', received: 128_000 });
        signal?.addEventListener('abort', () => { firstSignalAborted = true; }, { once: true });
        return new Promise(() => {}); // Stalls forever and ignores signal on purpose
      }
      return { intent: { submission: input, projection: { ...base, step: 2 } } };
    },
    commitUpdates: async submission => { sends.push(submission); },
    onStatus: st => statuses.push(st as Parameters<typeof statuses.push>[0]),
    onError: err => errors.push(err),
    debounceMs: 60_000,
    maxWaitMs: 60_000,
  });
  t.after(() => ctrl.destroy());

  ctrl.enqueue({ opKind: 'stdin', data: "'3'\r", barrier: true });
  await ctrl.flush();

  assert.equal(firstSignalAborted, true, 'timeout aborts AbortSignal passed to prepareOperation');
  assert.equal(sends.length, 0, 'stalled prepareOperation never signs or sends');
  assert.equal(errors.length, 1);
  const suspendedStatus = statuses.at(-1)!;
  assert.equal(suspendedStatus.phase, 'conflict');
  assert.equal(suspendedStatus.text, 'Timed out downloading checkpoint data · retry or discard');
  assert.equal(suspendedStatus.timedOut, true);
  assert.equal(suspendedStatus.hasDraft, true);
  assert.equal(suspendedStatus.canFlushNow, true);
  assert.equal(suspendedStatus.canCancelCommit, false);
  assert.equal(ctrl.getState().suspendedBatch?.ops[0]?.data, "'3'\r");

  // Retry succeeds cleanly with the preserved draft
  await ctrl.flush({ requireSaved: true });
  assert.equal(attempt, 2);
  assert.equal(sends.length, 1);
  assert.equal(ctrl.getState().suspendedBatch, null);
  assert.equal(statuses.at(-1)?.phase, 'idle');
});

test('active download byte progress extends prepareTimeoutMs until prepareMaxTimeoutMs', async t => {
  const base = {
    pid,
    incarnation: 1,
    step: 1,
    checkpointRoot: 'cp1',
    stateRoot: 'sr1',
    status: 'waiting' as const,
    waitReason: 'stdin' as const,
    tty: { cols: 80, rows: 24, echo: true, raw: false },
    lastInput: 'op0',
  };
  const sends: unknown[] = [];
  const ctrl = createController({
    pid,
    authorId: 'peer-progress-extend',
    orderedInput: true,
    prepareTimeoutMs: 45,
    prepareMaxTimeoutMs: 300,
    getCommittedProc: () => base,
    refreshCommitted: async () => base,
    previewProvisional: acceptAll,
    prepareOperation: async (input, { onProgress }: { onProgress?: (progress: Record<string, unknown>) => void } = {}) => {
      for (let i = 1; i <= 4; i++) {
        await new Promise(resolve => setTimeout(resolve, 25));
        onProgress?.({ stage: 'downloading', detail: `Downloading (${i * 25}%)…`, received: i * 100_000, total: 400_000, fraction: i * 0.25 });
      }
      return { intent: { submission: input, projection: { ...base, step: 2 } } };
    },
    commitUpdates: async submission => { sends.push(submission); },
    debounceMs: 60_000,
    maxWaitMs: 60_000,
  });
  t.after(() => ctrl.destroy());

  ctrl.enqueue({ opKind: 'stdin', data: 'ok\r', barrier: true });
  await ctrl.flush({ requireSaved: true });
  assert.equal(sends.length, 1, 'healthy active download past stall timeout finishes without timing out');
});

test('cancelCommit aborts pre-sign prepareOperation cleanly without onError and leaves draft retryable or discardable', async t => {
  const base = {
    pid,
    incarnation: 1,
    step: 1,
    checkpointRoot: 'cp1',
    stateRoot: 'sr1',
    status: 'waiting' as const,
    waitReason: 'stdin' as const,
    tty: { cols: 80, rows: 24, echo: true, raw: false },
    lastInput: 'op0',
  };
  const statuses: { phase: string; text?: string; hasDraft?: boolean; canFlushNow?: boolean }[] = [];
  const errors: unknown[] = [];
  let signalAborted = false;
  let prepareStarted!: () => void;
  const started = new Promise<void>(resolve => { prepareStarted = resolve; });
  const ctrl = createController({
    pid,
    authorId: 'peer-cancel',
    orderedInput: true,
    prepareTimeoutMs: 60_000,
    getCommittedProc: () => base,
    refreshCommitted: async () => base,
    previewProvisional: acceptAll,
    prepareOperation: async (_input, { signal }: { signal?: AbortSignal } = {}) => {
      prepareStarted();
      signal?.addEventListener('abort', () => { signalAborted = true; }, { once: true });
      return new Promise(() => {});
    },
    commitUpdates: async () => { throw new Error('must not send cancelled commit'); },
    onStatus: st => statuses.push(st as Parameters<typeof statuses.push>[0]),
    onError: err => errors.push(err),
    debounceMs: 60_000,
    maxWaitMs: 60_000,
  });
  t.after(() => ctrl.destroy());

  ctrl.enqueue({ opKind: 'stdin', data: "'3'\r", barrier: true });
  const flushed = ctrl.flush();
  await started;
  assert.equal(ctrl.getState().canCancelCommit, true);
  assert.equal(ctrl.cancelCommit(), true);
  await flushed;

  assert.equal(signalAborted, true);
  assert.equal(errors.length, 0, 'user-initiated cancelCommit does not spam onError');
  assert.equal(statuses.at(-1)?.phase, 'conflict');
  assert.equal(statuses.at(-1)?.text, 'Commit cancelled · retry or discard');
  assert.equal(statuses.at(-1)?.hasDraft, true);
  assert.equal(statuses.at(-1)?.canFlushNow, true);
  assert.equal(ctrl.discardDraft(), true);
  assert.equal(ctrl.getState().suspendedBatch, null);
});

test('sendTimeoutMs during post-sign operationJournal.send transitions to Receipt unknown and recovers with same operationId', async t => {
  const base = {
    pid,
    incarnation: 1,
    step: 1,
    checkpointRoot: 'cp1',
    stateRoot: 'sr1',
    status: 'waiting' as const,
    waitReason: 'stdin' as const,
    tty: { cols: 80, rows: 24, echo: true, raw: false },
    lastInput: 'op0',
  };
  const storage = webStorage();
  const submittedIds: string[] = [];
  let submitCall = 0;
  let ctrl: ReturnType<typeof createController> | undefined;
  const journal = createProcOutbox({
    scope: 'app',
    pid,
    topic: 'procs',
    author: 'me',
    storage,
    key: 'send-timeout',
    lookup: async () => null,
    submit: async submission => {
      submitCall += 1;
      submittedIds.push(submission.operationId!);
      if (submitCall === 1) return new Promise(() => {}); // Stalled transport after sign/send
      return { outcome: 'accepted' };
    },
    onSettled: event => ctrl?.onOperationSettled(event),
  });
  const statuses: { phase: string; text?: string; receiptUnknown?: boolean; canFlushNow?: boolean }[] = [];
  ctrl = createController({
    pid,
    authorId: 'peer-send-timeout',
    orderedInput: true,
    operationJournal: journal,
    sendTimeoutMs: 40,
    getCommittedProc: () => base,
    refreshCommitted: async () => base,
    previewProvisional: acceptAll,
    prepareOperation: async ({ operationId: id, ...attempt }: Attempt) => planProcOperation({
      ...attempt,
      id,
      scope: 'app',
      pid,
      topic: 'procs',
      read: async () => ({ proc: base }),
      simulate: async spec => ({
        outcomes: spec.updates.map(() => ({ outcome: 'accepted' })),
        states: { procs: { procs: { [pid]: { ...base, step: 2 } } } },
      }),
    }),
    onStatus: st => statuses.push(st as Parameters<typeof statuses.push>[0]),
    debounceMs: 60_000,
    maxWaitMs: 60_000,
  });
  t.after(() => ctrl?.destroy());

  ctrl.enqueue({ opKind: 'stdin', data: "'3'\r", barrier: true });
  await ctrl.flush();

  assert.equal(journal.status().unknown, true, 'journal marks operation unknown and clears sending after sendTimeoutMs');
  assert.equal(statuses.at(-1)?.phase, 'conflict');
  assert.equal(statuses.at(-1)?.text, 'Receipt unknown · retry delivery');
  assert.equal(statuses.at(-1)?.receiptUnknown, true);
  assert.equal(statuses.at(-1)?.canFlushNow, true);
  assert.equal(ctrl.getState().suspendedBatch, null, 'post-sign timeout never treats signed intent as unsent');

  // Retrying via flush recovers and resends the exact original operationId without re-planning/double-signing
  await ctrl.flush();
  assert.equal(submittedIds.length, 2);
  assert.equal(submittedIds[0], submittedIds[1], 'retry preserves the exact original operationId');
  assert.equal(journal.status().unknown, false);
});
