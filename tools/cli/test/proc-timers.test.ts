import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createProcessTimers } from '../lib/proc-timers.ts';
import { fake } from '../../../scripts/test/helpers/fake.ts';

interface ProcRow {
  pid: string;
  status: string;
  lifecycle: string;
  waitReason: string;
  nextDeadlineMs: number | null;
  pendingContinuation: { incarnation: number; checkpointRoot: string; stepId: string; reason: string; wakeAtMs: number | null } | null;
  inbox?: { kind: string; data: string }[];
  inboxLen?: number;
}

interface Submission {
  operationId: string;
  target: string;
  expects?: { topic: string; entry: string }[];
  updates: { topic: string; command: string; input: { command: string; arguments: Record<string, unknown> } }[];
}

type TimersApp = Parameters<typeof createProcessTimers>[0]['app'];

function setup({ config = 'page:procs:bot', due = 100 as number | null, now = 50, outcome = 'accepted' as 'accepted' | 'rejected', readable = true } = {}) {
  const calls: [string, string | undefined, unknown][] = [], writes: Submission[] = [], reports: unknown[] = [];
  const row: ProcRow = { pid: 'bot', status: 'waiting', lifecycle: 'resident', waitReason: 'input', nextDeadlineMs: due,
    pendingContinuation: { incarnation: 1, checkpointRoot: 'root', stepId: 'step-1', reason: 'input', wakeAtMs: due } };
  const rows: ProcRow[] = [{ ...row, pid: 'other' }, row];
  let listener: ((event: { changedTopics: string[] }) => void) | undefined, syncs = 0;
  const state = { procs: { bot: { ownerKey: 'local' } }, drive: 'vfs' };
  const applies: { topic: string; commands: { command: string }[] }[] = [];
  const app = {
    publicKeyHex: 'local',
    async simulate() { return { states: { procs: state }, outcomes: [{ outcome: 'accepted' as const, ...(applies.length ? { applies } : {}) }] }; },
    onChange(fn: (event: { changedTopics: string[] }) => void) { listener = fn; return () => { listener = undefined; }; },
    async sync() { syncs++; },
    session: {
      nextAuthorTime: () => now,
      domainOfTopic: (topic: string) => ['procs', 'vfs'].includes(topic) ? 'os' : undefined,
    },
    async readView() { return { topics: ['procs', 'vfs'], topicLastOpId: () => 'last-vfs-write', async release() {} }; },
    async query(topic: string, input: { query: string }) {
      if (!readable) throw new Error('fixture_unreadable');
      if (input.query === 'get') {
        assert.deepEqual([topic, input], ['procs', { query: 'get', arguments: { pid: 'bot' } }]);
        return { pendingContinuation: row.pendingContinuation, inbox: row.inbox };
      }
      assert.deepEqual([topic, input], ['procs', { query: 'tree', arguments: {} }]);
      return rows;
    },
    async submit(submission: Submission) {
      writes.push(submission);
      if (outcome === 'accepted') { row.status = 'exited'; listener?.({ changedTopics: ['procs'] }); }
      return { materialized: async () => ({ outcome }) };
    },
  };
  const watcher = createProcessTimers(fake({ pageId: 'page', config, app: app as unknown as TimersApp, now: () => now, report: r => reports.push(r),
    request: async (path, { method, body }) => calls.push([path, method, body]) }));
  return { watcher, writes, calls, rows, reports, row, state, applies, advance: (at: number) => { now = at; }, syncs: () => syncs, listener: () => listener };
}

test('agent registers only a timestamp and wakes a single authorised continuation', async () => {
  const { watcher, writes, calls, advance, listener, syncs } = setup();
  assert.ok(watcher);
  await watcher.ready;
  assert.deepEqual(calls, [['/proc-deadline', 'POST', { nextDeadlineMs: 100 }]]);
  listener()?.({ changedTopics: ['notes'] });
  assert.equal(syncs(), 1);
  assert.equal(writes.length, 0);
  advance(100);
  await Promise.all([watcher.wake(), watcher.wake()]);
  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].updates, [{ topic: 'procs', command: 'step', input: { command: 'step', arguments: {
    pid: 'bot', deadlineMs: 100, fence: { incarnation: 1, expectedCheckpointRoot: 'root', consumedStepId: 'step-1' },
  } } }]);
  assert.equal(writes[0].target, 'log');
  assert.match(writes[0].operationId, /^timer\.[0-9a-f]{64}$/u);
  assert.deepEqual(calls.slice(1), [['/proc-deadline', 'POST', { nextDeadlineMs: null }]]);
  watcher.close();
  await watcher.wake();
  assert.equal(listener(), undefined);
  assert.equal(calls.length, 2);
});

test('no implicit authority, wildcard, cross-page or unfenced operations', async () => {
  for (const config of ['', 'page:procs:*', 'other:procs:bot']) assert.equal(setup({ config }).watcher, undefined);
  for (const attrs of [{ waitReason: 'http:ticket' }, { lifecycle: 'ephemeral' }, { pendingContinuation: null },
    { nextDeadlineMs: 99 }, { status: 'killed' }]) {
    const { watcher, writes, row } = setup({ now: 100 });
    assert.ok(watcher);
    Object.assign(row, attrs);
    await watcher.ready;
    assert.deepEqual(writes, []);
    watcher.close();
  }
});

test('reconnect catches up and suppresses repeat rejections until the continuation changes', async () => {
  const { watcher, writes, row, reports } = setup({ now: 100, outcome: 'rejected' });
  assert.ok(watcher);
  await watcher.ready;
  await watcher.wake();
  assert.equal(writes.length, 1);
  assert.deepEqual(reports, [{ state: 'proc_timer_rejected' }]);
  assert.ok(row.pendingContinuation);
  row.pendingContinuation.stepId = 'step-2';
  await watcher.wake();
  assert.notEqual(writes[0].operationId, writes[1].operationId);
  watcher.close();
});

test('a failed read never overrides the existing alarm', async () => {
  const { watcher, writes, calls, reports } = setup({ now: 100, readable: false });
  assert.ok(watcher);
  await watcher.ready;
  assert.deepEqual(reports, [{ state: 'proc_timer_retry' }]);
  assert.deepEqual(writes, []);
  assert.deepEqual(calls, []);
  watcher.close();
});

test('a queued inbox requests a wake without injecting a synthetic timer and commits its drive delta', async () => {
  const { watcher, writes, listener, row, applies, calls } = setup({ due: null });
  assert.ok(watcher);
  await watcher.ready;
  row.inboxLen = 1;
  applies.push({ topic: 'vfs', commands: [{ command: 'writeFile' }] });
  listener()?.({ changedTopics: ['procs'] });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls.at(-1), ['/proc-deadline', 'POST', { nextDeadlineMs: 0 }]);
  await watcher.wake();
  assert.equal(writes.length, 1);
  assert.equal('deadlineMs' in writes[0].updates[0].input.arguments, false);
  assert.equal(writes[0].updates.length, 1, 'the tree has the drive take them');
  assert.equal(writes[0].expects, undefined);
  watcher.close();
});

test('a different process owner cannot use the agent’s VFS rights', async () => {
  const { watcher, writes, state, applies, reports } = setup({ now: 100 });
  assert.ok(watcher);
  applies.push({ topic: 'vfs', commands: [{ command: 'writeFile' }] });
  state.procs.bot.ownerKey = 'different';
  await watcher.ready;
  assert.deepEqual(writes, []);
  assert.deepEqual(reports, [{ state: 'proc_timer_drive_denied' }]);
  watcher.close();
});

test('another owner’s step that writes nothing lands only where it ran as previewed', async () => {
  const { watcher, writes, state } = setup({ now: 100 });
  assert.ok(watcher);
  state.procs.bot.ownerKey = 'different';
  await watcher.ready;
  await watcher.wake();
  assert.deepEqual(writes.map(write => write.expects), [[{ topic: 'vfs', entry: 'last-vfs-write' }]]);
  watcher.close();
});

test('runtime summaries without inboxLen wake from the assigned process details', async () => {
  const { watcher, writes, row } = setup({ due: null });
  assert.ok(watcher);
  row.inbox = [{ kind: 'message', data: 'ready' }];
  await watcher.ready;
  assert.equal(writes.length, 1);
  assert.equal('deadlineMs' in writes[0].updates[0].input.arguments, false);
  watcher.close();
});

// Fixture from Binaryen + compileResumableWasm({ maxMemoryBytes: 262144, stackMemoryBytes: 65536 }).
// (module (import "chronolog_proc" "await_input" (func $await (param i32) (result i32)))
//   (memory (export "memory") 1 4) (func (export "_start")
//     (loop $wait (br_if $wait (i32.eqz (call $await (i32.const 1)))))))
test('real signed log replays a resident Asyncify wait, then a single agent wake to exit', async t => {
  const [{ LogApplicationSession, LogService, createLog, createLogIdentity, MemoryBytesStore },
    { compileWasmContinuation, putWasiProcV3Descriptor, putWasmContinuationProgram, seedStandardModules, WASI_PROC_V3_DESCRIPTOR_FORMAT, WASI_PROC_V3_PROFILE }] =
    await Promise.all([import('@chronolog/peer-session/log-service'), import('@chronolog/peer-session/kernel')]);
  // The service anchors the log, as a page's host does; nothing below waits for it
  const service = createLogIdentity();
  const host = new LogService({ identity: service, store: new MemoryBytesStore() });
  const identity = createLogIdentity();
  const genesis = await createLog(host, { creator: identity, creatorAccountId: 'worker', finality: { signers: { keys: [service.id] }, quorum: 1, quietMs: 180_000, intervalMs: 5_000 }, domains: [
    { domain: 'os', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['procs'] },
  ] });
  const app = await LogApplicationSession.open({ host, identity, genesis, syncIntervalMs: 0,
    store: new MemoryBytesStore(), derive: { policy: { mode: 'execute' }, attest: 'own' } });
  t.after(() => app.close());
  await app.sync();
  const imports = await seedStandardModules(app.cas);
  const enc = (s: string) => { const b = [...new TextEncoder().encode(s)]; return [b.length, ...b]; };
  const sec = (id: number, body: number[]) => [id, body.length, ...body];
  const awaitWasm = new Uint8Array([
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...sec(1, [2, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 0, 0]),
    ...sec(2, [1, ...enc('chronolog_proc'), ...enc('await_input'), 0x00, 0]),
    ...sec(3, [1, 1]),
    ...sec(5, [1, 0x01, 1, 4]),
    ...sec(7, [2, ...enc('memory'), 0x02, 0, ...enc('_start'), 0x00, 1]),
    ...sec(10, [1, 12, 0, 0x03, 0x40, 0x41, 1, 0x10, 0, 0x45, 0x0d, 0, 0x0b, 0x0b]),
  ]);
  const program = await compileWasmContinuation(awaitWasm, { maxMemoryBytes: 262144, stackMemoryBytes: 65536, allowWasi: true });
  const ref = await putWasiProcV3Descriptor(app.cas, {
    format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE,
    program: await putWasmContinuationProgram(app.cas, program), maxMemoryBytes: 262144, maxFuel: 100000,
  });
  const topic = 'procs';
  assert.equal((await app.session.bindTopic({ domain: 'os', topic, module: imports['chronolog/proc-tree'],
    imports, config: { derive: { descriptors: [ref] } } })).ok, true);
  await app.sync();
  const started = await app.submit({ updates: [{ topic, input: { command: 'spawn', arguments: { pid: 'bot' } } }] });
  await app.sync();
  assert.equal((await started.materialized()).outcome, 'accepted');
  // the proc-tree's `get` answer; query results are untyped
  const get = async () => (await app.query(topic, { query: 'get', arguments: { pid: 'bot' } })) as { status: string };
  assert.equal((await get()).status, 'waiting');
  const reports: unknown[] = [], alarms: (number | null)[] = [];
  const timers = createProcessTimers(fake({ app, config: 'page:procs:bot', pageId: 'page',
    report: r => reports.push(r), request: async (_path, { body }) => alarms.push((body as { nextDeadlineMs: number | null }).nextDeadlineMs) }));
  assert.ok(timers);
  try {
    await timers.ready;
    await timers.wake();
    assert.deepEqual(reports, []);
    assert.equal((await get()).status, 'exited');
    assert.equal(alarms.at(-1), null);
  } finally { timers.close(); }
});
