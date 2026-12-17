import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createAdmissionCache,
  createDesktopSnapshotReader,
  findWarmPythonReplTemplate,
  slimProcessRecord,
  slimStepHistory,
  stepHasContent,
} from '../../docs/tutorial/templates/desktop/desktop-store.mjs';
import { createShellWarmer } from '../../docs/tutorial/templates/desktop/terminal-launcher.mjs';
import { selectWriteTopicsForCommand, createOsBridge } from '../../session/os-bridge.mjs';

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
  let stateRoot = 'root-1';
  let p1Step = 1;
  const makeView = () => ({
    stateRoot,
    bindingsRoot: 'bind-1',
    authorityRoot: 'auth-1',
    topics: Object.keys(lastOps),
    topicLastOpId: topic => lastOps[topic] ?? null,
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
  const snap3 = await reader.read(makeView());
  assert.equal(queries.length, 0);
  assert.notEqual(snap3.vfsLastOpId, snap2.vfsLastOpId);
  assert.ok(snap3.changedTopics.has('vfs'));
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
  cache.set({ guests: { who: 'signed-in', topics: ['procs'] } });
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

test('createShellWarmer passes an AbortSignal so the run-lane Worker is pre-warmed', async () => {
  const calls = [];
  const origIdle = globalThis.requestIdleCallback;
  globalThis.requestIdleCallback = fn => fn();
  try {
    const warm = createShellWarmer({
      session: { extensions: { async call(m) { calls.push(m); } } },
      os: {
        async run(cmd, opts) {
          calls.push({ cmd, mode: opts.mode, hasSignal: opts.signal instanceof AbortSignal });
        },
      },
      savesData: () => false,
      isHidden: () => false,
    });
    warm();
    await Promise.resolve();
    assert.deepEqual(calls, ['os.prefetchShell', { cmd: ':', mode: 'ephemeral', hasSignal: true }]);
  } finally {
    globalThis.requestIdleCallback = origIdle;
  }
});

test('findWarmPythonReplTemplate enforces guest fork permission and clean prompt', () => {
  const baseSnap = {
    jobs: [{ name: 'python3', descriptor: 'cas:sha256-aaa' }],
    trees: {
      'proc-tree/tpl-python-repl-123': {
        'tpl-python-repl-123': {
          pid: 'tpl-python-repl-123',
          status: 'waiting',
          waitReason: 'stdin',
          lastInput: null,
          inbox: [],
          descriptorRef: 'cas:sha256-aaa',
          stdout: 'Python 3.12\n>>> ',
          permissions: { fork: 'writers' },
        },
      },
    },
  };
  assert.equal(findWarmPythonReplTemplate(baseSnap, { member: false }), null, 'guest must not pick writers-only template');
  assert.deepEqual(findWarmPythonReplTemplate(baseSnap, { member: true }), {
    topic: 'proc-tree/tpl-python-repl-123',
    pid: 'tpl-python-repl-123',
  });
  baseSnap.trees['proc-tree/tpl-python-repl-123']['tpl-python-repl-123'].permissions.fork = 'anyone';
  assert.deepEqual(findWarmPythonReplTemplate(baseSnap, { member: false }), {
    topic: 'proc-tree/tpl-python-repl-123',
    pid: 'tpl-python-repl-123',
  });
});
