import test from 'node:test';
import assert from 'node:assert/strict';
import { findWarmProcessTemplate, pythonReplProfile, type FindWarmProcessTemplateOptions } from '@chronolog/wasm-os/proc-templates';
import {
  createAdmissionCache,
  createDesktopSnapshotReader,
  stepHasContent,
} from '../../docs/tutorial/templates/desktop/desktop-store.ts';
import { launchSharedTerminalJob } from '../../docs/tutorial/templates/desktop/terminal-launcher.ts';
import { templateForkUpdates } from '../../docs/tutorial/shared/helpers/provisional-proc.ts';
import { createOsBridge } from '../../session/os-bridge.ts';
import { unlistedRunning } from '../../docs/tutorial/templates/desktop/window-close.ts';
import { fake } from './helpers/fake.ts';
import type { ProcRecord } from '@chronolog/wasm-os/shapes';
import type { LogReadViewQuery, LogReadViewQueryResult } from '@chronolog/peer-session';
import type { TopicReaderView as DesktopView } from '@chronolog/peer-session/browser';
import type { AdmissionState, GuestScope } from '@tendriller/core/log-admission';

interface ViewStandIn {
  stateRoot: string;
  authorityRoot: string | null;
  bindingsRoot: string;
  topics: string[];
  topicLastOpId: (topic: string) => string | null;
  topicStateRoot?: (topic: string) => string | null;
  query: (topic: string, input?: { query?: string; includeDescriptors?: boolean; arguments?: { history?: string } | null }) => Promise<unknown>;
  queryMany?: (requests: readonly (LogReadViewQuery & { input?: { query?: string } })[]) => Promise<LogReadViewQueryResult[]>;
}

/** A partial read view: the members the snapshot reader uses, typed as it calls them. */
const viewOf = (standIn: ViewStandIn): DesktopView => fake<DesktopView>({
  topicSource: (topic: string) => ({
    lastOpId: standIn.topicLastOpId(topic),
    stateRoot: standIn.topicStateRoot ? standIn.topicStateRoot(topic) : null,
  }),
  ...standIn,
  query: (topic: string, input?: unknown) => standIn.query(topic, input as Parameters<ViewStandIn['query']>[1]),
  queryMany: standIn.queryMany
    ? (requests: Parameters<NonNullable<DesktopView['queryMany']>>[0]) =>
        standIn.queryMany!(requests as Parameters<NonNullable<ViewStandIn['queryMany']>>[0])
    : undefined,
});

/** A guest scope as the admission cache passes it on (no limits). */
const guestScope = (scope: { who: 'anyone' | 'signed-in'; topics?: string[] | null }): GuestScope =>
  fake<GuestScope>(scope);

/** A partial admission state: the cache reads only its guest scope. */
const admissionOf = (guests: GuestScope): AdmissionState =>
  fake<AdmissionState>({ guests });

test('createDesktopSnapshotReader short-circuits unchanged stateRoot and re-queries only changed topics', async () => {
  const queries: [string, string | null, string | null][] = [];
  const lastOps: Record<string, string> = {
    wm: 'op-wm-1',
    'os/desktop': 'op-os-1',
    'os/journals': 'op-j-1',
    vfs: 'op-vfs-1',
    'proc-tree/p1': 'op-p1-1',
    'proc-tree/p2': 'op-p2-1',
    'proc-tree/p3': 'op-p3-1',
  };
  // Each topic's own state root: an unrelated write moves `stateRoot` and not these
  const topicRoots: Record<string, string> = Object.fromEntries(Object.keys(lastOps).map(topic => [topic, `state-${topic}-1`]));
  let stateRoot = 'root-1';
  let p1Step = 1;
  const makeView = () => viewOf({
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
  });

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

test('os.run omits unused writeTopics on routine ls and transparently retries on os:undeclared_write', async () => {
  interface MockSubmission {
    updates: Array<{ topic: string; input: { writes?: string[] } }>;
  }
  const submitted: MockSubmission[] = [];
  let failFirstUndeclared = false;
  const session = {
    async query(topic: string, input?: { query?: string; operationId?: string }) {
      if (topic === 'os/desktop' && input?.query === 'result') {
        return { operationId: input.operationId, result: { exitCode: 0, stdout: 'ok\n', stderr: '', cwd: '/mnt/shared' } };
      }
      return null;
    },
    async submit(sub: MockSubmission) {
      submitted.push(sub);
      const shouldFail = failFirstUndeclared && !sub.updates[0].input.writes?.includes('mail');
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
  assert.deepEqual(submitted[0].updates.map(u => u.topic), ['os/desktop', 'os/journals']);

  // Fallback when an unhinted binary actually writes to an undeclared topic:
  submitted.length = 0;
  failFirstUndeclared = true;
  const res2 = await os.run('custom-bin', { mode: 'commit', journal: { topic: 'os/journals', stream: 'sh:1:t:' } });
  assert.equal(res2.ok, true);
  assert.equal(submitted.length, 2);
  assert.deepEqual(submitted.map(s => s.updates.map(u => u.topic)), [['os/desktop', 'os/journals'], ['os/desktop', 'os/journals']]);
  assert.deepEqual(submitted.map(s => s.updates[0].input.writes), [undefined, ['mail', 'sudo']]);
});

/** Only the record fields the template lookup reads. */
const partialTrees = (trees: unknown): NonNullable<FindWarmProcessTemplateOptions['trees']> =>
  trees as NonNullable<FindWarmProcessTemplateOptions['trees']>;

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

test('closed process trees invalidate once and stay idle until their window reopens', async () => {
  const reader = createDesktopSnapshotReader();
  const tree = 'proc-tree/p1';
  const reads: string[] = [];
  const view = (stateRoot: string, wm: string, visible: boolean) => viewOf({
    stateRoot, bindingsRoot: 'b', authorityRoot: 'a',
    topics: ['wm', 'os/desktop', 'os/journals', tree],
    topicLastOpId: topic => (topic === 'wm' ? wm : topic === tree ? stateRoot : 'fixed'),
    async query(topic) {
      if (topic === 'wm') return { list: visible ? [{ procTopic: tree }] : [] };
      if (topic === tree) {
        reads.push(stateRoot);
        return { procs: { p1: { step: stateRoot } } };
      }
      return {};
    },
  });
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

test('Show all reads every process tree, on request only, and lists a process the full index dropped', async () => {
  // The full index dropped bg-old (wm.unlisted 1). Process Manager's Show all is the person's
  // request: only then does the Desktop read every tree but templates and notebook kernels
  const batches: string[][] = [];
  const topics = ['wm', 'os/desktop', 'os/journals', 'proc-tree/bg-old', 'proc-tree/done', 'proc-tree/tpl-python-repl', 'proc-tree/nb-1'];
  const procs: Record<string, Record<string, { pid: string; status: string }>> = {
    'proc-tree/bg-old': { 'bg-old': { pid: 'bg-old', status: 'waiting' } },
    'proc-tree/done': { done: { pid: 'done', status: 'killed' } },
  };
  const view = (stateRoot: string) => viewOf({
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
  });
  const reader = createDesktopSnapshotReader();
  const cold = await reader.read(view('r1'));
  assert.deepEqual(batches.flat().filter(t => t.startsWith('proc-tree/')), [], 'nothing reads a closed tree unasked (dac39cc6)');
  assert.equal(cold.wm.unlisted, 1);
  const all = await reader.read(view('r2'), { allTrees: true });
  const read = batches.flat();
  assert.ok(read.includes('proc-tree/bg-old') && read.includes('proc-tree/done'), 'Show all reads every tree');
  assert.ok(!read.includes('proc-tree/tpl-python-repl') && !read.includes('proc-tree/nb-1'), 'but never warm templates or notebook kernels');
  const listed = Object.entries(all.trees).flatMap(([procTopic, tree]) => Object.values(tree).map(p => ({ ...p, procTopic })));
  const running = (p: { status?: string }) => !['exited', 'killed'].includes(p.status ?? '');
  assert.deepEqual(listed.filter(running).map(p => p.pid), ['bg-old'], 'Show all lists the process the index dropped');
  assert.equal(unlistedRunning(listed, all.wm.list, all.wm.running, running), 1, 'and counts what really runs, for the recount');
  // Show all over (Process Manager closed): the trees leave and are not read again
  const after = batches.length;
  const back = await reader.read(view('r3'));
  assert.deepEqual(Object.keys(back.trees), []);
  await reader.read(view('r4'));
  assert.ok(batches.slice(after).flat().every(t => !t.startsWith('proc-tree/')));
});

test('guestsOf recognizes page-wide write-anonymous (@anyone target:page) grants for template permissions', async () => {
  const { guestsOf } = await import('../../docs/tutorial/shared/helpers/local-sandbox.ts');
  const { roomTemplatePermissions } = await import('../../docs/tutorial/shared/helpers/provisional-proc.ts');
  const openApp = { grants: () => [{ subject: '@anyone', role: 'writer', target: 'page' }] };
  assert.deepEqual(guestsOf(openApp), { who: 'anyone', topics: null });
  assert.deepEqual(roomTemplatePermissions(guestsOf(openApp)), {
    compute: 'anyone', deliver: 'admins', signal: 'admins', fork: 'anyone',
  });
});

test('a late admission read cannot replace a newer room policy', async () => {
  let finish: ((value: { guests: { who: string } }) => void) | undefined;
  const cache = createAdmissionCache({ extensions: { call: () => new Promise(resolve => { finish = resolve; }) } });
  const pending = cache.guests();
  cache.set(admissionOf(guestScope({ who: 'signed-in' })));
  finish?.({ guests: { who: 'anyone' } });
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
  const treeMap: Record<string, Record<string, Record<string, unknown>>> = {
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
  const proc: ProcRecord = fake({
    pid, sharedTemplate: true, ...pythonReplProfile(), cwd: '/mnt/shared', status: 'waiting', waitReason: 'stdin', stdout: '>>> ', descriptorRef,
    step: 7, checkpointRoot, tty: { cols: 80, rows: 24 }, permissions: { fork: 'writers' },
  });
  type LaunchOp = Parameters<Parameters<typeof launchSharedTerminalJob>[0]['session']['submit']>[0];
  const ops: LaunchOp[] = [];
  let result: { outcome: 'accepted' | 'rejected' | 'unknown' } = { outcome: 'accepted' };
  const launch = () => launchSharedTerminalJob({
    session: fake({
      simulate: async (op) => ({ outcomes: op.updates.map(() => ({ outcome: 'accepted' as const })), states: {} }),
      async submit(op) { ops.push(op as unknown as LaunchOp); return { materialized: async () => result as { outcome: 'accepted' | 'rejected' } }; },
    }),
    snapshot: fake({ jobs: ['python3'], jobDescriptors: { python3: descriptorRef }, trees: { [topic]: { [pid]: proc } } }),
    pid: 'child', win: fake({ id: 'win' }), osTopic: 'os/desktop', processTreeTopic: id => 'proc-tree/' + id,
    argv: ['python3'], cwd: '/mnt/shared', tty: { cols: 120, rows: 42 }, member: true,
    getGuests: async () => null, roomProcessPermissions: () => fake({}), jobFailure: reason => Error(reason),
    templateForkUpdates,
    terminalJobUpdates: () => [fake({ command: 'exec' })],
  });
  assert.equal((await launch()).forkedFromTemplate, true);
  assert.deepEqual(ops[0].updates.map(u => u.command), ['fork', 'setPermissions', 'resize', 'openWindow']);
  assert.deepEqual((ops[0].updates[0].input as { arguments?: unknown }).arguments, { pid, childPid: 'child', fromStep: 7, fromCheckpointRoot: checkpointRoot });
  assert.deepEqual((ops[0].updates[2].input as { arguments?: unknown }).arguments, { pid: 'child', cols: 120, rows: 42, signal: false });
  result = { outcome: 'unknown' };
  await assert.rejects(launch());
  assert.equal(ops.length, 2);
});

test('large rooms keep worker batches within the read-view limit', async () => {
  const topics = Array.from({ length: 130 }, (_, i) => 'proc-tree/nb-' + i);
  const windows = topics.map((procTopic, i) => ({ id: 'w-' + i, procTopic, appName: 'notebook' }));
  const sizes: number[] = [];
  const reader = createDesktopSnapshotReader();
  const makeView = (stateRoot: string) => viewOf({
    stateRoot, authorityRoot: 'a', bindingsRoot: 'b', topics: ['wm', 'os/desktop', 'os/journals', ...topics],
    topicLastOpId: () => stateRoot,
    async queryMany(requests) {
      sizes.push(requests.length);
      return requests.map(r => ({ ok: true, value: r.topic === 'wm' ? { list: windows, windows: {}, apps: {} } : {} }));
    },
    async query(topic) {
      return topic === 'wm' ? { list: windows, windows: {}, apps: {} } : {};
    },
  });
  // First read populates wm; second read batches all 130 open proc-trees with wm within the 128-query cap.
  await reader.read(makeView('r1'));
  sizes.length = 0;
  const snapshot = await reader.read(makeView('r2'));
  assert.deepEqual(sizes, [128, 6]);
  assert.equal(Object.keys(snapshot.trees).length, 130);
});

test('invalidating admission detaches pending calls and does not restore stale guest access', async () => {
  const calls: Array<(value: { guests: { who: string } }) => void> = [];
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
