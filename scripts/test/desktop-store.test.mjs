import test from 'node:test';
import assert from 'node:assert/strict';
import { prefetchOsProcess } from '@chronolog/wasm-os/browser';
import { findWarmProcessTemplate, pythonReplProfile } from '@chronolog/wasm-os/proc-templates';
import {
  createAdmissionCache,
  createDesktopSnapshotReader,
  slimProcessRecord,
  slimStepHistory,
  stepHasContent,
} from '../../docs/tutorial/templates/desktop/desktop-store.mjs';
import { createProcessPrefetcher, createShellWarmer, launchSharedTerminalJob } from '../../docs/tutorial/templates/desktop/terminal-launcher.mjs';
import { createProvisionalProcController, PROVISIONAL_SIGNAL_FORMAT, templateForkUpdates } from '../../docs/tutorial/shared/helpers/provisional-proc.mjs';
import { selectWriteTopicsForCommand, createOsBridge } from '../../session/os-bridge.mjs';
import { unlistedRunning, windowlessRunning } from '../../docs/tutorial/templates/desktop/window-close.mjs';
import { fake } from './helpers/fake.mjs';
/** @typedef {import('../../docs/tutorial/shared/helpers/local-sandbox.mjs').ProcRecord} ProcRecord a test's holds only what it reads */
/** @typedef {import('@chronolog/peer-session').LogReadViewQuery} Query */
/** @typedef {import('@chronolog/peer-session').LogReadViewQueryResult} QueryResult */
/** A partial read view: the members the snapshot reader uses, typed as it calls them.
 * @param {{ stateRoot: string, authorityRoot: string | null, bindingsRoot: string, topics: string[],
 *   topicLastOpId: (topic: string) => string | null, topicStateRoot?: (topic: string) => string | null,
 *   query: (topic: string, input?: { query?: string, includeDescriptors?: boolean, arguments?: { history?: string } | null }) => Promise<unknown>,
 *   queryMany?: (requests: readonly (Query & { input?: { query?: string } })[]) => Promise<QueryResult[]> }} standIn */
const viewOf = standIn => /** @type {import('../../docs/tutorial/templates/desktop/desktop-store.mjs').DesktopView} */ (fake(standIn));
/** A guest scope as the admission cache passes it on (no limits).
 * @param {{ who: 'anyone' | 'signed-in', topics?: string[] | null }} scope */
const guestScope = scope => /** @type {import('@tendriller/core/log-admission').GuestScope} */ (fake(scope));
/** A partial admission state: the cache reads only its guest scope.
 * @param {import('@tendriller/core/log-admission').GuestScope} guests */
const admissionOf = guests => /** @type {import('@tendriller/core/log-admission').AdmissionState} */ (fake({ guests }));
// A launch takes only what each case exercises (any: deliberately partial fakes).

test('createDesktopSnapshotReader short-circuits unchanged stateRoot and re-queries only changed topics', async () => {
  const queries = [];
  const lastOps = {
    wm: 'op-wm-1',
    'os/desktop': 'op-os-1',
    'os/journals': 'op-j-1',
    vfs: 'op-vfs-1',
    'proc-tree/p1': 'op-p1-1',
    'proc-tree/p2': 'op-p2-1',
    'proc-tree/p3': 'op-p3-1',
  };
  // Each topic's own state root: an unrelated write moves `stateRoot` and not these
  const topicRoots = Object.fromEntries(Object.keys(lastOps).map(topic => [topic, `state-${topic}-1`]));
  let stateRoot = 'root-1';
  let p1Step = 1;
  const makeView = () => (viewOf({
    stateRoot,
    bindingsRoot: 'bind-1',
    authorityRoot: 'auth-1',
    topics: Object.keys(lastOps),
    topicLastOpId: topic => lastOps[topic] ?? null,
    topicStateRoot: topic => topicRoots[topic] ?? null,
    async query(topic, input) {
      queries.push([topic, input?.query ?? null, input?.arguments?.history ?? null]);
      if (topic === 'wm') {
        return {
          list: [
            { id: 'w1', pid: 'p1', procTopic: 'proc-tree/p1' },
            { id: 'w2', pid: 'p2', procTopic: 'proc-tree/p2' },
            { id: 'w3', pid: 'p3', procTopic: 'proc-tree/p3' },
          ],
          windows: {},
          apps: {},
        };
      }
      if (topic === 'os/desktop') return input?.query === 'jobs' ? ['python'] : { packages: {} };
      if (topic === 'os/journals') return [];
      if (topic === 'proc-tree/p1') {
        return {
          procs: {
            p1: {
              pid: 'p1',
              step: p1Step,
              stdout: `live-step-${p1Step}`,
              stepHistory: [
                { step: 1, stepId: 's1', checkpointRoot: 'cp1', ramRoot: 'r1', timeMs: 100, stdout: 'HUGE_1', frame: { big: 1 } },
                { step: p1Step, stepId: `s${p1Step}`, checkpointRoot: `cp${p1Step}`, ramRoot: `r${p1Step}`, timeMs: 200, stdout: 'HUGE_2', frame: { big: 2 } },
              ],
            },
          },
        };
      }
      if (topic.startsWith('proc-tree/')) {
        const pid = topic.slice('proc-tree/'.length);
        return { procs: { [pid]: { pid, step: 1, stdout: 'ok', stepHistory: [] } } };
      }
      return null;
    },
  }));

  const reader = createDesktopSnapshotReader({ osTopic: 'os/desktop' });

  // 1. Initial cold read queries wm, os/desktop (env + jobs), os/journals, and all 3 proc-trees (7 total).
  const snap1 = await reader.read(makeView());
  assert.equal(queries.length, 7);
  assert.equal(snap1.trees['proc-tree/p1'].p1.stdout, 'live-step-1');
  assert.equal(snap1.trees['proc-tree/p1'].p1.stepHistory.length, 2);
  assert.equal(stepHasContent(snap1.trees['proc-tree/p1'].p1.stepHistory[0]), false, 'stepHistory stdout/frame must be stripped');
  assert.deepEqual(snap1.trees['proc-tree/p1'].p1.stepHistory[0], {
    step: 1, stepId: 's1', checkpointRoot: 'cp1', ramRoot: 'r1', timeMs: 100,
  });
  assert.equal(queries.filter(([t, q, h]) => t === 'proc-tree/p1' && q === 'list' && h === 'refs').length, 1);

  // 2. Identical stateRoot short-circuits completely (0 queries).
  queries.length = 0;
  const snapSame = await reader.read(makeView());
  assert.equal(queries.length, 0);
  assert.equal(snapSame, snap1);

  // 3. Only proc-tree/p1 advances -> ONLY 1 query (proc-tree/p1), 0 queries for wm/os/journals/p2/p3!
  queries.length = 0;
  stateRoot = 'root-2';
  p1Step = 2;
  lastOps['proc-tree/p1'] = 'op-p1-2';
  topicRoots['proc-tree/p1'] = 'state-proc-tree/p1-2';
  const snap2 = await reader.read(makeView());
  assert.deepEqual(queries, [['proc-tree/p1', 'list', 'refs']]);
  assert.equal(snap2.trees['proc-tree/p1'].p1.step, 2);
  assert.equal(snap2.trees['proc-tree/p2'], snap1.trees['proc-tree/p2']);
  assert.equal(snap2.vfsLastOpId, snap1.vfsLastOpId, 'vfs key must remain identical so welcomeCopy does not re-read VFS');
  assert.ok(snap2.changedTopics.has('proc-tree/p1'));
  assert.ok(!snap2.changedTopics.has('vfs'));

  // 4. VFS moves -> vfsLastOpId changes and changedTopics includes 'vfs' with 0 redundant proc-tree queries.
  queries.length = 0;
  stateRoot = 'root-3';
  lastOps.vfs = 'op-vfs-2';
  topicRoots.vfs = 'state-vfs-2';
  const snap3 = await reader.read(makeView());
  assert.equal(queries.length, 0);
  assert.notEqual(snap3.vfsLastOpId, snap2.vfsLastOpId);
  assert.ok(snap3.changedTopics.has('vfs'));

  // 5. An earlier-authored operation that arrives late revises a process tree without moving its last
  // operation id: its state root alone says so, and only that tree is read again.
  queries.length = 0;
  stateRoot = 'root-4';
  topicRoots['proc-tree/p2'] = 'state-proc-tree/p2-2';
  const snap4 = await reader.read(makeView());
  assert.deepEqual(queries, [['proc-tree/p2', 'list', 'refs']]);
  assert.ok(snap4.changedTopics.has('proc-tree/p2'));
  assert.ok(!snap4.changedTopics.has('proc-tree/p1'));
});

test('slimProcessRecord and slimStepHistory preserve refs and leave live stdout intact', () => {
  const proc = {
    pid: 'py-1',
    stdout: '>>> 2\n>>> ',
    frame: { kind: 'text' },
    stepHistory: [
      { step: 1, stepId: 'a', checkpointRoot: 'cp1', ramRoot: 'r1', timeMs: 10, stdout: 'old1', frame: { x: 1 } },
      { step: 2, stepId: 'b', checkpointRoot: 'cp2', ramRoot: 'r2', timeMs: 20, stdout: 'old2', frame: { x: 2 } },
    ],
  };
  const slim = slimProcessRecord(proc);
  assert.equal(slim.stdout, proc.stdout);
  assert.deepEqual(slim.frame, proc.frame);
  assert.deepEqual(slim.stepHistory, [
    { step: 1, stepId: 'a', checkpointRoot: 'cp1', ramRoot: 'r1', timeMs: 10 },
    { step: 2, stepId: 'b', checkpointRoot: 'cp2', ramRoot: 'r2', timeMs: 20 },
  ]);
  // Idempotent: already-slim history returns the exact same array reference.
  assert.equal(slimStepHistory(slim.stepHistory), slim.stepHistory);
});

test('createAdmissionCache avoids redundant admission.state RPCs and coalesces cold calls', async () => {
  let calls = 0;
  const session = {
    extensions: {
      async call(method) {
        assert.equal(method, 'admission.state');
        calls += 1;
        await new Promise(r => setTimeout(r, 10));
        return { guests: { who: 'anyone', topics: null } };
      },
    },
  };
  const cache = createAdmissionCache(session);
  const [g1, g2] = await Promise.all([cache.guests(), cache.guests()]);
  assert.equal(calls, 1, 'concurrent cold calls must coalesce into one RPC');
  assert.deepEqual(g1, { who: 'anyone', topics: null });
  assert.deepEqual(g2, g1);

  // Subsequent reads use cache (0 RPCs).
  assert.deepEqual(await cache.guests(), { who: 'anyone', topics: null });
  assert.equal(calls, 1);

  // Reactive update replaces cache immediately.
  cache.set(admissionOf(guestScope({ who: 'signed-in', topics: ['procs'] })));
  assert.deepEqual(await cache.guests(), { who: 'signed-in', topics: ['procs'] });
  assert.equal(calls, 1);
});

test('selectWriteTopicsForCommand skips unused mail/sudo reducers on routine commands', () => {
  const topics = ['mail', 'sudo'];
  assert.deepEqual(selectWriteTopicsForCommand('ls -la /mnt/shared', topics), []);
  assert.deepEqual(selectWriteTopicsForCommand('cat /mnt/shared/notes.txt | wc -l', topics), []);
  assert.deepEqual(selectWriteTopicsForCommand('echo hi > /mnt/shared/a.txt', topics), []);
  assert.deepEqual(selectWriteTopicsForCommand('git status', topics), []);
  assert.deepEqual(selectWriteTopicsForCommand('python -c "print(1+1)"', topics), []);
  assert.deepEqual(selectWriteTopicsForCommand('chronolog mail send alice hi', topics), ['mail', 'sudo']);
  assert.deepEqual(selectWriteTopicsForCommand('sudo ls', topics), ['sudo']);
  assert.deepEqual(selectWriteTopicsForCommand('pkg add figlet', topics), ['sudo'], 'asks the members');
  assert.deepEqual(selectWriteTopicsForCommand('pkg search json', topics), []);
  assert.deepEqual(selectWriteTopicsForCommand('mail -s hi bob', topics), ['mail']);
  assert.deepEqual(selectWriteTopicsForCommand('./script.sh', topics), ['mail', 'sudo']);
  assert.deepEqual(selectWriteTopicsForCommand('sh /mnt/shared/run.sh', topics), ['mail', 'sudo']);
});

test('os.run omits unused writeTopics on routine ls and transparently retries on os:undeclared_write', async () => {
  const submitted = [];
  let failFirstUndeclared = false;
  const session = {
    async query(topic, input) {
      if (topic === 'os/desktop' && input?.query === 'result') {
        return { operationId: input.operationId, result: { exitCode: 0, stdout: 'ok\n', stderr: '', cwd: '/mnt/shared' } };
      }
      return null;
    },
    async submit(sub) {
      submitted.push(sub);
      const shouldFail = failFirstUndeclared && !sub.updates.some(u => u.topic === 'mail');
      return {
        async materialized() {
          return shouldFail ? { outcome: 'rejected', rejectionCode: 'os:undeclared_write' } : { outcome: 'accepted' };
        },
      };
    },
  };
  const os = createOsBridge(session, { topic: 'os/desktop', vfsTopic: 'vfs', writeTopics: ['mail', 'sudo'], domain: 'os' });

  const res1 = await os.run('ls', { mode: 'commit', journal: { topic: 'os/journals', stream: 'sh:1:t:' } });
  assert.equal(res1.ok, true);
  assert.equal(submitted.length, 1);
  assert.deepEqual(submitted[0].updates.map(u => u.topic), ['os/desktop', 'vfs', 'os/journals'], 'must omit mail and sudo applyFrom');

  // Fallback when an unhinted binary actually writes to an undeclared topic:
  submitted.length = 0;
  failFirstUndeclared = true;
  const res2 = await os.run('custom-bin', { mode: 'commit', journal: { topic: 'os/journals', stream: 'sh:1:t:' } });
  assert.equal(res2.ok, true);
  assert.equal(submitted.length, 2);
  assert.deepEqual(submitted[0].updates.map(u => u.topic), ['os/desktop', 'vfs', 'os/journals']);
  assert.deepEqual(submitted[1].updates.map(u => u.topic), ['os/desktop', 'vfs', 'mail', 'sudo', 'os/journals']);
});

test('createShellWarmer supports prefetchOnly at boot, pre-warms run-lane worker without running commands, and cancels pending idle warm', async () => {
  const calls = [];
  const queued = [];
  const origIdle = globalThis.requestIdleCallback;
  globalThis.requestIdleCallback = fn => queued.push(fn);
  try {
    const warm = createShellWarmer({
      session: { extensions: { async call(m, args) { calls.push([m, args]); } } },
      savesData: () => false,
      isHidden: () => false,
    });
    // Boot prefetchOnly queues CAS prefetch without spawning the nested run-lane worker yet.
    warm(null, { prefetchOnly: true });
    assert.deepEqual(calls, [['os.prefetchShell', [{ warmWorker: false }]]]);
    assert.equal(queued.length, 0);
    // Terminal mount schedules nested run-lane worker warm via os.prefetchShell({ warmWorker: true }).
    warm();
    assert.equal(queued.length, 1);
    // Aborting before idle fires cancels the pending warm cleanly.
    warm.abort();
    // Remount before the cancelled callback runs. Only the new callback may warm.
    warm();
    assert.equal(queued.length, 2);
    queued.shift()();
    assert.deepEqual(calls, [['os.prefetchShell', [{ warmWorker: false }]]]);
    // Repeated mount requests still share the new callback.
    warm();
    assert.equal(queued.length, 1);
    queued.pop()();
    assert.deepEqual(calls, [
      ['os.prefetchShell', [{ warmWorker: false }]],
      ['os.prefetchShell', [{ warmWorker: true }]],
    ]);
  } finally {
    globalThis.requestIdleCallback = origIdle;
  }
});

test('createProcessPrefetcher deduplicates os.prefetchProcess calls per descriptor/checkpoint', () => {
  const calls = [];
  const prefetch = createProcessPrefetcher({
    extensions: { async call(m, args) { calls.push([m, args]); } },
  }, { savesData: () => false });
  const proc = { descriptorRef: 'cas:sha256-aaa', checkpointRoot: 'cas:sha256-bbb', ramRoot: 'cas:sha256-ccc' };
  prefetch(proc);
  prefetch(proc);
  prefetch(proc, { priority: 'idle' });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], ['os.prefetchProcess', [{ ...proc, priority: 'high' }]]);
  prefetch({ ...proc, checkpointRoot: 'cas:sha256-ddd' });
  assert.deepEqual(calls[1], ['os.prefetchProcess', [{ descriptorRef: 'cas:sha256-aaa', checkpointRoot: 'cas:sha256-ddd', priority: 'high' }]]);
});

test('cooked line-mode REPL omits committing ops on broadcast and skips passive-viewer Wasm previews', async () => {
  const sent = [];
  const listeners = [];
  let previewCalls = 0;
  const signals = {
    available: true,
    async send(_topic, payload) {
      sent.push(payload);
      for (const fn of listeners) fn({ payload });
    },
    subscribe() {
      return {
        async *[Symbol.asyncIterator]() {
          while (true) {
            const next = await new Promise(resolve => listeners.push(resolve));
            yield next;
          }
        },
      };
    },
  };
  /** @type {ProcRecord} */
  const committed = fake({
    pid: 'py-1', incarnation: 1, step: 1, status: 'waiting', waitReason: 'stdin',
    checkpointRoot: 'cp1', stateRoot: 'sr1', lastInput: null, stdout: '>>> ', tty: { cols: 80, rows: 24, echo: true, raw: false },
  });
  const viewer = createProvisionalProcController({
    topic: 'proc-tree/tpl-python-repl-1',
    pid: 'py-1',
    mode: 'shared',
    authorId: 'peer-viewer',
    signals,
    canWrite: () => true,
    getCommittedProc: () => committed,
    orderedInput: true,
    rebaseLineMode: true,
    resolveConflict: async () => { throw new Error('no conflict expected'); },
    previewProvisional: async () => { previewCalls += 1; return { proc: committed, batchResults: [] }; },
    commitUpdates: async () => {},
  });
  const actor = createProvisionalProcController({
    topic: 'proc-tree/tpl-python-repl-1',
    pid: 'py-1',
    mode: 'shared',
    authorId: 'peer-actor',
    signals,
    canWrite: () => true,
    getCommittedProc: () => committed,
    orderedInput: true,
    rebaseLineMode: true,
    resolveConflict: async () => { throw new Error('no conflict expected'); },
    previewProvisional: async () => ({ proc: committed, batchResults: [] }),
    commitUpdates: async () => {},
    refreshCommitted: async () => ({ ...committed, step: 2, stdout: '>>> 2\n>>> ' }),
  });

  actor.enqueue({ opKind: 'stdin', data: '1+1\r', barrier: true });
  await new Promise(r => setTimeout(r, 40));

  const committingSignal = sent.find(s => s.format === PROVISIONAL_SIGNAL_FORMAT && s.status === 'committing');
  assert.ok(committingSignal, 'actor broadcasts committing status');
  assert.deepEqual(committingSignal.ops, [], 'cooked line-mode committing broadcast must omit ops so passive viewers do not download/run Wasm');
  assert.equal(previewCalls, 0, 'passive viewer must never execute previewProvisional for remote cooked REPL input');

  actor.destroy();
  viewer.destroy();
});

/** Only the record fields the template lookup reads.
 * @param {unknown} trees */
const partialTrees = trees => /** @type {NonNullable<import('@chronolog/wasm-os/proc-templates').FindWarmProcessTemplateOptions['trees']>} */ (trees);

test('findWarmProcessTemplate enforces guest fork permission and clean prompt for Python REPL', async () => {
  const hash = 'a'.repeat(64);
  const descriptorRef = 'cas:sha256-' + hash;
  const ckpt = 'cas:sha256-' + 'b'.repeat(64);
  const tplPid = 'tpl-python-repl-' + hash.slice(0, 12);
  const tplTopic = 'proc-tree/' + tplPid;
  const trees = {
    [tplTopic]: {
      [tplPid]: {
        pid: tplPid,
        sharedTemplate: true,
        ...pythonReplProfile(),
        cwd: '/mnt/shared',
        step: 1,
        checkpointRoot: ckpt,
        status: 'waiting',
        waitReason: 'stdin',
        lastInput: null,
        inbox: [],
        descriptorRef,
        stdout: 'Python 3.12\n>>> ',
        permissions: { fork: 'writers' },
      },
    },
  };
  assert.equal(await findWarmProcessTemplate({ program: 'python3', descriptorRef, trees: partialTrees(trees), member: { role: 'guest' }, queryOnDemand: false }), null, 'guest must not pick writers-only template');
  assert.equal((await findWarmProcessTemplate({ program: 'python3', descriptorRef, trees: partialTrees(trees), member: { role: 'writer' }, queryOnDemand: false }))?.pid, tplPid);
  trees[tplTopic][tplPid].permissions.fork = 'anyone';
  assert.equal((await findWarmProcessTemplate({ program: 'python3', descriptorRef, trees: partialTrees(trees), member: { role: 'guest' }, queryOnDemand: false }))?.pid, tplPid);
});

test('createDesktopSnapshotReader batches all changed topics in one view.queryMany RPC via upstream createTopicReader', async () => {
  let queryCalls = 0;
  const queryManyBatches = [];
  const makeView = (stateRoot, lastOps) => (viewOf({
    stateRoot,
    bindingsRoot: 'b1',
    authorityRoot: 'a1',
    topics: Object.keys(lastOps),
    topicLastOpId(topic) { return lastOps[topic] ?? null; },
    async query() { queryCalls += 1; throw new Error('expected queryMany instead of individual query'); },
    async queryMany(reqs) {
      queryManyBatches.push(reqs.map(r => r.topic));
      return reqs.map(({ topic, input }) => {
        if (topic === 'wm') return { ok: true, value: { windows: {}, list: [{ id: 'w1', procTopic: 'proc-tree/p1' }], apps: {} } };
        if (topic === 'os/desktop') return { ok: true, value: input?.query === 'jobs' ? [] : { packages: {} } };
        if (topic === 'os/journals') return { ok: true, value: {} };
        if (topic === 'proc-tree/p1') return { ok: true, value: { procs: { p1: { pid: 'p1', step: 1, stepHistory: [{ step: 1, stdout: 'big' }] } } } };
        return { ok: true, value: null };
      });
    },
  }));

  const reader = createDesktopSnapshotReader();
  const s1 = await reader.read(makeView('r1', { wm: 'w1', 'os/desktop': 'o1', 'os/journals': 'j1', 'proc-tree/p1': 'p1', 'proc-tree/closed-old': 'old1', vfs: 'v1' }));
  assert.equal(queryCalls, 0);
  assert.equal(queryManyBatches.length, 2, 'initial snapshot uses base batch + open-window followUp batch');
  assert.ok(!queryManyBatches.flat().includes('proc-tree/closed-old'), 'cold boot must never hydrate closed historical proc-tree topics');
  assert.deepEqual(s1.trees['proc-tree/p1'].p1.stepHistory, [{ step: 1 }]);

  // Identical stateRoot -> 0 RPCs
  await reader.read(makeView('r1', { wm: 'w1', 'os/desktop': 'o1', 'os/journals': 'j1', 'proc-tree/p1': 'p1', 'proc-tree/closed-old': 'old1', vfs: 'v1' }));
  assert.equal(queryManyBatches.length, 2);

  // Only proc-tree/p1 moved -> 1 batch containing only proc-tree/p1
  await reader.read(makeView('r2', { wm: 'w1', 'os/desktop': 'o1', 'os/journals': 'j1', 'proc-tree/p1': 'p2', 'proc-tree/closed-old': 'old1', vfs: 'v1' }));
  assert.equal(queryManyBatches.length, 3);
  assert.deepEqual(queryManyBatches[2], ['proc-tree/p1']);
});

test('closed process trees invalidate once and stay idle until their window reopens', async () => {
  const reader = createDesktopSnapshotReader();
  const tree = 'proc-tree/p1';
  const reads = [];
  const view = (stateRoot, wm, visible) => (viewOf({
    stateRoot, bindingsRoot: 'b', authorityRoot: 'a',
    topics: ['wm', 'os/desktop', 'os/journals', tree],
    topicLastOpId: topic => topic === 'wm' ? wm : topic === tree ? stateRoot : 'fixed',
    async query(topic) {
      if (topic === 'wm') return { list: visible ? [{ procTopic: tree }] : [] };
      if (topic === tree) {
        reads.push(stateRoot);
        return { procs: { p1: { step: stateRoot } } };
      }
      return {};
    },
  }));
  await reader.read(view('1', 'open', true));
  const closed = await reader.read(view('2', 'closed', false));
  assert.ok(closed.changedTopics.has(tree));
  const idle = await reader.read(view('3', 'closed', false));
  assert.equal(idle.changedTopics.has(tree), false);
  assert.equal(reads.includes('3'), false);
  const reopened = await reader.read(view('4', 'reopened', true));
  assert.equal(reopened.trees[tree].p1.step, '4');
  assert.ok(reopened.changedTopics.has(tree));
});

test('an ended process keeps its record and history while a window shows it, and leaves the snapshot with its last window', async () => {
  // Closing a shared program window ends its process (the reducer keeps the ended record and its
  // history: desktop-domain.test.mjs). The Desktop reads only the trees open windows show, so
  // Process Manager's "ended processes are not listed" counts the ended processes of open windows.
  const reader = createDesktopSnapshotReader();
  const tree = 'proc-tree/pi-1';
  const reads = [];
  const ended = { pid: 'pi-1', status: 'killed', exitCode: 137, checkpointRoot: null, stepHistory: [
    { step: 1, stepId: 'a', checkpointRoot: 'cas:sha256-cp1', stdout: 'big' },
    { step: 2, stepId: 'b', checkpointRoot: 'cas:sha256-cp2', stdout: 'big' },
  ] };
  const view = (root, windows) => (viewOf({
    stateRoot: root, bindingsRoot: 'b', authorityRoot: 'a',
    topics: ['wm', 'os/desktop', 'os/journals', tree],
    topicLastOpId: topic => topic === 'wm' ? `wm-${windows.length}` : topic === tree ? 'ended' : 'fixed',
    async query(topic) {
      if (topic === 'wm') return { windows: {}, apps: {}, list: windows.map(id => ({ id, pid: 'pi-1', procTopic: tree })) };
      if (topic === tree) { reads.push(root); return { procs: { 'pi-1': ended } }; }
      return topic === 'os/desktop' ? { packages: {} } : {};
    },
  }));
  // A window still shows the ended process: its record and the checkpoints a fork starts from stay
  const shown = await reader.read(view('1', ['win-pi-1']));
  const record = shown.trees[tree]['pi-1'];
  assert.equal(record.status, 'killed');
  assert.deepEqual(record.stepHistory.map(entry => [entry.step, entry.checkpointRoot]), [[1, 'cas:sha256-cp1'], [2, 'cas:sha256-cp2']]);
  // The window closed: the snapshot holds no tree, so Process Manager lists nothing of it, and a
  // later read neither queries it nor reports it changed again
  const closed = await reader.read(view('2', []));
  assert.equal(tree in closed.trees, false);
  assert.ok(closed.changedTopics.has(tree), 'the page hears the tree left');
  const reads1 = reads.length;
  const idle = await reader.read(view('3', []));
  assert.equal(reads.length, reads1);
  assert.equal(idle.changedTopics.has(tree), false);
});

test('cold boot lists a running process no window shows from the running index, never reading its tree', async () => {
  // Someone closed another's Pi window and its process runs on: the wm query's running index names
  // it. A closed, ended tree stays unread as before (dac39cc6); so does the running one's.
  const batches = [];
  const entry = { pid: 'bg-1', procTopic: 'proc-tree/bg-1', program: 'pi', appName: 'pi', kind: 'tui', title: 'Pi', startedAt: 5, owner: 'bob' };
  const view = (stateRoot, list) => (viewOf({
    stateRoot, bindingsRoot: 'b1', authorityRoot: 'a1',
    topics: ['wm', 'os/desktop', 'os/journals', 'proc-tree/p1', 'proc-tree/bg-1', 'proc-tree/closed-old'],
    topicLastOpId: topic => topic === 'wm' ? `wm-${list.length}` : 'fixed',
    async query() { throw new Error('expected queryMany'); },
    async queryMany(reqs) {
      batches.push(reqs.map(r => r.topic));
      return reqs.map(({ topic, input }) => {
        if (topic === 'wm') return { ok: true, value: { windows: {}, apps: {}, list, running: [entry, { ...entry, pid: 'p1', procTopic: 'proc-tree/p1' }] } };
        if (topic === 'os/desktop') return { ok: true, value: input?.query === 'jobs' ? [] : { packages: {} } };
        if (topic === 'proc-tree/p1') return { ok: true, value: { procs: { p1: { pid: 'p1', status: 'running', step: 1 } } } };
        return { ok: true, value: {} };
      });
    },
  }));
  const reader = createDesktopSnapshotReader();
  const list = [{ id: 'w1', pid: 'p1', procTopic: 'proc-tree/p1' }];
  const snap = await reader.read(view('r1', list));
  const read = batches.flat();
  assert.ok(!read.includes('proc-tree/bg-1'), 'a running process without a window is never hydrated');
  assert.ok(!read.includes('proc-tree/closed-old'), 'cold boot must never hydrate closed historical proc-tree topics');
  assert.equal('proc-tree/bg-1' in snap.trees, false);
  // Process Manager: the window's process from its tree, the windowless one from the index alone
  const listed = Object.entries(snap.trees).flatMap(([procTopic, tree]) => Object.values(tree).map(p => ({ ...p, procTopic })));
  assert.deepEqual(windowlessRunning(snap.wm.running, snap.wm.list, listed).map(e => e.pid), ['bg-1'],
    'the running process no window shows is listed from the index');
  // Its window closing changes nothing for it: still listed, still unread
  const closed = await reader.read(view('r2', []));
  assert.deepEqual(windowlessRunning(closed.wm.running, closed.wm.list, []).map(e => e.pid), ['bg-1', 'p1']);
  assert.ok(!batches.flat().includes('proc-tree/bg-1'));
});

test('Show all reads every process tree, on request only, and lists a process the full index dropped', async () => {
  // The full index dropped bg-old (wm.unlisted 1). Process Manager's Show all is the person's
  // request: only then does the Desktop read every tree but templates and notebook kernels
  const batches = [];
  const topics = ['wm', 'os/desktop', 'os/journals', 'proc-tree/bg-old', 'proc-tree/done', 'proc-tree/tpl-python-repl', 'proc-tree/nb-1'];
  const procs = {
    'proc-tree/bg-old': { 'bg-old': { pid: 'bg-old', status: 'waiting' } },
    'proc-tree/done': { done: { pid: 'done', status: 'killed' } },
  };
  const view = stateRoot => (viewOf({
    stateRoot, bindingsRoot: 'b1', authorityRoot: 'a1', topics,
    topicLastOpId: () => 'fixed',
    async query() { throw new Error('expected queryMany'); },
    async queryMany(reqs) {
      batches.push(reqs.map(r => r.topic));
      return reqs.map(({ topic, input }) => {
        if (topic === 'wm') return { ok: true, value: { windows: {}, apps: {}, list: [], running: [], unlisted: 1 } };
        if (topic === 'os/desktop') return { ok: true, value: input?.query === 'jobs' ? [] : { packages: {} } };
        return { ok: true, value: procs[topic] ? { procs: procs[topic] } : {} };
      });
    },
  }));
  const reader = createDesktopSnapshotReader();
  const cold = await reader.read(view('r1'));
  assert.deepEqual(batches.flat().filter(t => t.startsWith('proc-tree/')), [], 'nothing reads a closed tree unasked (dac39cc6)');
  assert.equal(cold.wm.unlisted, 1);
  const all = await reader.read(view('r2'), { allTrees: true });
  const read = batches.flat();
  assert.ok(read.includes('proc-tree/bg-old') && read.includes('proc-tree/done'), 'Show all reads every tree');
  assert.ok(!read.includes('proc-tree/tpl-python-repl') && !read.includes('proc-tree/nb-1'), 'but never warm templates or notebook kernels');
  const listed = Object.entries(all.trees).flatMap(([procTopic, tree]) => Object.values(tree).map(p => ({ ...p, procTopic })));
  const running = p => !['exited', 'killed'].includes(p.status);
  assert.deepEqual(listed.filter(running).map(p => p.pid), ['bg-old'], 'Show all lists the process the index dropped');
  assert.equal(unlistedRunning(listed, all.wm.list, all.wm.running, running), 1, 'and counts what really runs, for the recount');
  // Show all over (Process Manager closed): the trees leave and are not read again
  const after = batches.length;
  const back = await reader.read(view('r3'));
  assert.deepEqual(Object.keys(back.trees), []);
  await reader.read(view('r4'));
  assert.ok(batches.slice(after).flat().every(t => !t.startsWith('proc-tree/')));
});

test('app-manifest unifies simulations, document/puzzle apps, and interactive processes', async () => {
  const { APP_MANIFEST, INLINE_APP_IDS, appManifestOf, processManifestOf } = await import('../../docs/tutorial/templates/desktop/app-manifest.mjs');
  assert.ok(APP_MANIFEST.length >= 10);
  assert.equal(INLINE_APP_IDS.has('life'), true);
  assert.equal(INLINE_APP_IDS.has('notebook'), true);
  assert.equal(INLINE_APP_IDS.has('freedoom'), false);

  assert.equal(appManifestOf('life')?.inputModel, 'open-canvas');
  assert.equal(appManifestOf('life')?.openGate, false);
  assert.equal(appManifestOf('freedoom')?.openGate, true);
  assert.equal(appManifestOf('notebook')?.warmTemplate, 'python-kernel');
  assert.equal(appManifestOf('chess')?.inputModel, 'turns');

  const py = processManifestOf('python3', { isJob: true });
  assert.equal(py.rebaseLineMode, true);
  assert.equal(py.isNano, false);
  assert.equal(py.warmTemplate, 'python3');

  const nano = processManifestOf('/pkg/bin/nano', { isJob: true });
  assert.equal(nano.isNano, true);
  assert.equal(nano.rebaseLineMode, false);
  assert.equal(nano.stagedEditor, true);

  const pi = processManifestOf('pi', { isJob: false });
  assert.equal(pi.virtualHttp, true);
  assert.equal(pi.holdForBarrier, true);
  assert.equal(pi.frameLayout, 'transcript');
  assert.equal(pi.predictMinCol, 4);
});

test('guestsOf recognizes page-wide write-anonymous (@anyone target:page) grants for template permissions', async () => {
  const { guestsOf } = await import('../../docs/tutorial/shared/helpers/local-sandbox.mjs');
  const { roomTemplatePermissions } = await import('../../docs/tutorial/shared/helpers/provisional-proc.mjs');
  const openApp = { grants: () => [{ subject: '@anyone', role: 'writer', target: 'page' }] };
  assert.deepEqual(guestsOf(openApp), { who: 'anyone', topics: null });
  assert.deepEqual(roomTemplatePermissions(guestsOf(openApp)), {
    compute: 'anyone', deliver: 'admins', signal: 'admins', fork: 'anyone',
  });
});

test('a late admission read cannot replace a newer room policy', async () => {
  let finish;
  const cache = createAdmissionCache({ extensions: { call: () => new Promise(resolve => { finish = resolve; }) } });
  const pending = cache.guests();
  cache.set(admissionOf(guestScope({ who: 'signed-in' })));
  finish({ guests: { who: 'anyone' } });
  assert.deepEqual(await pending, { who: 'signed-in' });
  assert.deepEqual(await cache.guests(), { who: 'signed-in' });
});

test('desktop keeps job names and only picks the template for the active Python descriptor', async () => {
  const oldHash = '1'.repeat(64);
  const newHash = '2'.repeat(64);
  const oldRef = 'cas:sha256-' + oldHash;
  const newRef = 'cas:sha256-' + newHash;
  const ckpt = 'cas:sha256-' + 'c'.repeat(64);
  const trees = [oldHash, newHash].map(h => 'proc-tree/tpl-python-repl-' + h.slice(0, 12));
  const view = viewOf({
    stateRoot: 'r', bindingsRoot: 'b', authorityRoot: 'a', topics: ['wm', 'os/desktop', 'os/journals', ...trees],
    topicLastOpId: () => 'op',
    async query(_topic, input) {
      if (input?.query === 'jobs') {
        assert.equal(input.includeDescriptors, true);
        return [{ name: 'python3', descriptor: newRef }];
      }
      return {};
    },
  });
  const snapshot = await createDesktopSnapshotReader().read(view);
  assert.deepEqual(snapshot.jobs, ['python3']);
  assert.deepEqual(Object.keys(snapshot.trees), [], 'dormant warm templates must not be eagerly materialized on boot');
  const treeMap = {
    [trees[0]]: { ['tpl-python-repl-' + oldHash.slice(0, 12)]: { pid: 'tpl-python-repl-' + oldHash.slice(0, 12), sharedTemplate: true, ...pythonReplProfile(), cwd: '/mnt/shared', step: 1, checkpointRoot: ckpt, descriptorRef: oldRef, status: 'waiting', waitReason: 'stdin', stdout: '>>> ', permissions: { fork: 'anyone' } } },
    [trees[1]]: { ['tpl-python-repl-' + newHash.slice(0, 12)]: { pid: 'tpl-python-repl-' + newHash.slice(0, 12), sharedTemplate: true, ...pythonReplProfile(), cwd: '/mnt/shared', step: 1, checkpointRoot: ckpt, descriptorRef: newRef, status: 'waiting', waitReason: 'stdin', stdout: '>>> ', permissions: { fork: 'anyone' } } },
  };
  assert.equal((await findWarmProcessTemplate({ program: 'python3', descriptorRef: newRef, trees: partialTrees(treeMap), member: { role: 'guest' }, queryOnDemand: false }))?.topic, trees[1]);
  const proc = treeMap[trees[1]]['tpl-python-repl-' + newHash.slice(0, 12)];
  delete proc.descriptorRef;
  assert.equal(await findWarmProcessTemplate({ program: 'python3', descriptorRef: newRef, trees: partialTrees(treeMap), member: { role: 'guest' }, queryOnDemand: false }), null);
});

test('warm Python launch pins the observed checkpoint, resizes the child and never retries an uncertain fork', async () => {
  const hash = 'a'.repeat(64);
  const descriptorRef = 'cas:sha256-' + hash;
  const pid = 'tpl-python-repl-' + hash.slice(0, 12);
  const topic = 'proc-tree/' + pid;
  const checkpointRoot = 'cas:sha256-' + 'b'.repeat(64);
  /** @type {ProcRecord} */
  const proc = fake({ pid, sharedTemplate: true, ...pythonReplProfile(), cwd: '/mnt/shared', status: 'waiting', waitReason: 'stdin', stdout: '>>> ', descriptorRef,
    step: 7, checkpointRoot, tty: { cols: 80, rows: 24 }, permissions: { fork: 'writers' } });
  const ops = [];
  let result = { outcome: /** @type {'accepted' | 'rejected'} */ ('accepted') };
  const launch = () => launchSharedTerminalJob({
    session: fake({ simulate: async op => ({ outcomes: op.updates.map(() => ({ outcome: /** @type {const} */ ('accepted') })), states: {} }),
      async submit(op) { ops.push(op); return { materialized: async () => result }; } }),
    snapshot: fake({ jobs: ['python3'], jobDescriptors: { python3: descriptorRef }, trees: { [topic]: { [pid]: proc } } }),
    pid: 'child', win: fake({ id: 'win' }), osTopic: 'os/desktop', processTreeTopic: id => 'proc-tree/' + id,
    argv: ['python3'], cwd: '/mnt/shared', tty: { cols: 120, rows: 42 }, member: true,
    getGuests: async () => null, roomProcessPermissions: () => fake({}), jobFailure: reason => Error(reason),
    templateForkUpdates,
    terminalJobUpdates: () => [fake({ command: 'exec' })],
  });
  assert.equal((await launch()).forkedFromTemplate, true);
  assert.deepEqual(ops[0].updates.map(u => u.command), ['fork', 'setPermissions', 'resize', 'openWindow']);
  assert.deepEqual(ops[0].updates[0].input.arguments, { pid, childPid: 'child', fromStep: 7, fromCheckpointRoot: checkpointRoot });
  assert.deepEqual(ops[0].updates[2].input.arguments, { pid: 'child', cols: 120, rows: 42, signal: false });
  result = { outcome: /** @type {any} any: deliberately an outcome the log does not name */ ('unknown') };
  await assert.rejects(launch());
  assert.equal(ops.length, 2);
});

test('overlapping inspector and normal reads keep independent settings', async () => {
  const view = viewOf({
    stateRoot: 'root', authorityRoot: 'a', bindingsRoot: 'b', topics: ['wm', 'os/desktop', 'os/journals', 'db'],
    topicLastOpId: () => 'op',
    async query(topic) { return topic === 'db' ? { dbRoot: 'inspected' } : {}; },
  });
  const reader = createDesktopSnapshotReader();
  const [inspected, normal] = await Promise.all([reader.read(view, { inspect: true }), reader.read(view)]);
  assert.equal(inspected.dbRoot, 'inspected');
  assert.equal(normal.dbRoot, null);
});

test('cold boot never eagerly materializes dormant warm templates or closed notebook kernels', async () => {
  const queried = [];
  const view = viewOf({
    stateRoot: 'root-cold',
    authorityRoot: 'a',
    bindingsRoot: 'b',
    topics: [
      'wm', 'os/desktop', 'os/journals', 'vfs',
      'proc-tree/tpl-python-kernel-ead86435cb12',
      'proc-tree/tpl-python-repl-ead86435cb12',
      'proc-tree/nb-closed-1',
    ],
    topicLastOpId: () => 'op',
    async query(topic) {
      queried.push(topic);
      if (topic === 'wm') return { list: [], windows: {}, apps: {} };
      return {};
    },
  });
  const snap = await createDesktopSnapshotReader().read(view);
  assert.deepEqual(Object.keys(snap.trees), []);
  assert.equal(queried.some(t => t.startsWith('proc-tree/')), false, 'must not query dormant templates or closed notebook kernels on boot');
});

test('warm Python launch queries tpl-python-repl on demand when not preloaded in snapshot.trees', async () => {
  const hash = 'a'.repeat(64);
  const descriptorRef = 'cas:sha256-' + hash;
  const tplPid = 'tpl-python-repl-' + hash.slice(0, 12);
  const tplTopic = 'proc-tree/' + tplPid;
  const checkpointRoot = 'cas:sha256-' + 'c'.repeat(64);
  const queried = [];
  const ops = [];
  const res = await launchSharedTerminalJob({
    session: fake({
      async query(topic, input) {
        queried.push([topic, input]);
        if (topic === tplTopic) {
          return { pid: tplPid, sharedTemplate: true, ...pythonReplProfile(), cwd: '/mnt/shared', status: 'waiting', waitReason: 'stdin', stdout: '>>> ', descriptorRef,
            step: 1, checkpointRoot, tty: { cols: 80, rows: 24 }, permissions: { fork: 'anyone' } };
        }
        return null;
      },
      async submit(op) { ops.push(op); return { materialized: async () => ({ outcome: /** @type {const} */ ('accepted') }) }; },
    }),
    snapshot: fake({ jobs: ['python3'], jobDescriptors: { python3: descriptorRef }, trees: {} }),
    pid: 'child-1', win: fake({ id: 'win-1' }), osTopic: 'os/desktop', processTreeTopic: id => 'proc-tree/' + id,
    argv: ['python3'], cwd: '/mnt/shared', tty: { cols: 80, rows: 24 }, member: false,
    getGuests: async () => null, roomProcessPermissions: () => fake({}), jobFailure: reason => Error(reason),
    templateForkUpdates,
    terminalJobUpdates: () => [fake({ command: 'exec' })],
  });
  assert.equal(res.forkedFromTemplate, true);
  assert.equal(queried.length, 1);
  assert.equal(queried[0][0], tplTopic);
  assert.equal(ops[0].updates[0].command, 'fork');
});

test('large rooms keep worker batches within the read-view limit', async () => {
  const topics = Array.from({ length: 130 }, (_, i) => 'proc-tree/nb-' + i);
  const windows = topics.map((procTopic, i) => ({ id: 'w-' + i, procTopic, appName: 'notebook' }));
  const sizes = [];
  const reader = createDesktopSnapshotReader();
  const makeView = stateRoot => (viewOf({
    stateRoot, authorityRoot: 'a', bindingsRoot: 'b', topics: ['wm', 'os/desktop', 'os/journals', ...topics],
    topicLastOpId: () => stateRoot,
    async queryMany(requests) {
      sizes.push(requests.length);
      return requests.map(r => ({ ok: true, value: r.topic === 'wm' ? { list: windows, windows: {}, apps: {} } : {} }));
    },
    async query(topic) {
      return topic === 'wm' ? { list: windows, windows: {}, apps: {} } : {};
    },
  }));
  // First read populates wm; second read batches all 130 open proc-trees with wm within the 128-query cap.
  await reader.read(makeView('r1'));
  sizes.length = 0;
  const snapshot = await reader.read(makeView('r2'));
  assert.deepEqual(sizes, [128, 6]);
  assert.equal(Object.keys(snapshot.trees).length, 130);
});

test('process hints use upstream active/explicit/idle priorities on descriptor-aware and generic workers', () => {
  const descriptorRef = 'cas:sha256-' + '1'.repeat(64);
  const checkpointRoot = 'cas:sha256-' + '2'.repeat(64);
  const request = { descriptorRef, checkpointRoot, ramRoot: checkpointRoot, priority: 'high' };
  const calls = [];
  const app = { prefetch(refs, options) {
    calls.push([refs, options.priority]);
  } };
  const os = /** @type {import('@chronolog/wasm-os/shapes').OsApp} partial: prefetch only */ (/** @type {unknown} */ (app));
  assert.equal(prefetchOsProcess(os, request).queued, 2);
  assert.deepEqual(calls, [[[descriptorRef, checkpointRoot], 'active']]);
  calls.length = 0;
  app.prefetchWasiDescriptor = target => calls.push(target);
  prefetchOsProcess(os, request);
  assert.deepEqual(calls, [{ descriptorRef, checkpointRoot, priority: 'active' }]);
  calls.length = 0;
  prefetchOsProcess(os, { ...request, priority: 'idle' });
  assert.deepEqual(calls, [{ descriptorRef, checkpointRoot, priority: 'idle' }]);
  assert.equal(prefetchOsProcess(os, { descriptorRef: 'invalid' }).queued, 0);
});

test('failed background requests report their original errors and allow retry', async () => {
  const failure = new Error('LOG_OWNER_UNREACHABLE');
  const reports = [];
  const onError = (err, operation) => reports.push([err, operation]);
  const session = { extensions: { call: async () => { throw failure; } } };
  const warm = createShellWarmer({ session, savesData: () => false, isHidden: () => false, onError });
  const prefetch = createProcessPrefetcher(session, { onError });
  for (let i = 0; i < 2; i++) {
    warm(null, { prefetchOnly: true });
    prefetch({ descriptorRef: 'cas:sha256-a' });
    await Promise.resolve();
  }
  assert.deepEqual(reports, [
    [failure, 'Shell prefetch'], [failure, 'Process prefetch'],
    [failure, 'Shell prefetch'], [failure, 'Process prefetch'],
  ]);
});

test('invalidating admission detaches pending calls and does not restore stale guest access', async () => {
  const calls = [];
  const cache = createAdmissionCache({ extensions: { call: () => new Promise(resolve => calls.push(resolve)) } });
  const first = cache.guests();
  cache.set(null);
  const next = cache.guests();
  calls[0]({ guests: { who: 'anyone' } });
  assert.equal(await first, null);
  const joined = cache.guests();
  assert.equal(calls.length, 2);
  calls[1]({ guests: { who: 'signed-in' } });
  assert.deepEqual(await joined, await next);
  cache.set(null);
  assert.equal(cache.get(), null);
});
