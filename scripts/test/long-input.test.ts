// Text a terminal's process has no room for: a long paste, and what is typed while it does not read.
import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import {
  createProvisionalProcController,
  type ProvisionalControllerOptions,
  type ProvisionalStatus,
} from '../../docs/tutorial/shared/helpers/provisional-proc.ts';
import { createProcOutbox, planProcOperation } from '../../docs/tutorial/shared/helpers/proc-operation.ts';
import { fake } from './helpers/fake.ts';

type PlannedUpdate = { command: string; input: { arguments: { data?: string } } };
type ProcRecord = ReturnType<NonNullable<ProvisionalControllerOptions['getCommittedProc']>>;
type PrepareArg = Parameters<NonNullable<ProvisionalControllerOptions['prepareOperation']>>[0];
type SimulateResult = Awaited<ReturnType<NonNullable<Parameters<typeof planProcOperation>[0]['simulate']>>>;
type SubmitArg = Parameters<NonNullable<ProvisionalControllerOptions['commitUpdates']>>[0];
type OutcomeEntry = { outcome: 'accepted' } | { outcome: 'rejected'; rejectionCode: string };

const pid = 'term';
const ROOM = 48 * 1024;
const until = async (done: () => unknown): Promise<void> => {
  for (let i = 0; i < 400 && !done(); i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(done());
};

/** A process that keeps what it is given until it reads, and refuses more than its room, and a controller for it. */
function terminal(
  t: TestContext,
  { journal = false, ...options }: Partial<ProvisionalControllerOptions> & { journal?: boolean } = {},
) {
  const state = {
    read: '',
    inbox: [] as string[],
    reads: true,
    step: 1,
    status: 'waiting',
    http: false,
    log: [] as string[],
    offline: false,
  };
  const proc = (): ProcRecord => fake<ProcRecord>({
    pid, incarnation: 1, step: state.step, checkpointRoot: 'c' + state.step, stateRoot: 's' + state.step,
    status: state.status, waitReason: state.http ? 'http:fetch' : 'stdin',
    tty: { cols: 80, rows: 24, echo: false, raw: true }, stdout: state.read, stepHistory: [],
    inbox: state.inbox.map(data => ({ kind: 'stdin', data })),
    ...(state.http ? { httpRequest: { id: 'r' } } : {}),
  });
  const refusal = (updates: readonly PlannedUpdate[]): string | null =>
    updates.some(u => u.command === 'deliver' && state.http) ? 'proc:http_pending'
      : state.inbox.join('').length + updates.reduce((sum, u) => sum + (u.input.arguments.data?.length ?? 0), 0) > ROOM ? 'proc:inbox_full' : null;
  const apply = (updates: readonly PlannedUpdate[]): void => {
    for (const { command, input: { arguments: args } } of updates) {
      state.log.push(command === 'deliver' ? `stdin ${(args.data ?? '').length}` : command);
      if (command === 'deliver' && args.data !== undefined) state.inbox.push(args.data);
      if (command === 'signal') { state.inbox = []; state.read += '^C'; }
    }
    if (state.reads) state.read += state.inbox.splice(0).join('');
    state.step++;
  };
  const statuses: ProvisionalStatus[] = [];
  const errors: Error[] = [];
  const outcomes = new Map<string, OutcomeEntry>();
  const submit = async ({ operationId, updates }: SubmitArg) => {
    const typedUpdates = updates as readonly PlannedUpdate[];
    const reason = refusal(typedUpdates);
    if (reason === null) apply(typedUpdates);
    if (operationId) outcomes.set(operationId, reason === null ? { outcome: 'accepted' } : { outcome: 'rejected', rejectionCode: reason });
    if (reason !== null) throw Object.assign(new Error(reason), { outcome: 'rejected' });
    return { outcome: 'accepted' };
  };
  const values = new Map<string, string>();
  const box = journal ? createProcOutbox({
    scope: 'app', pid, author: 'me', key: 'k',
    storage: { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value); } },
    lookup: async (id: string) => outcomes.has(id) ? { id, inspect: async () => ({ applicationId: 'app', operationId: id, author: 'me', opId: id, materialized: outcomes.get(id) ?? null, excluded: false, finalized: true }) } : null,
    submit,
    onSettled: event => ctrl.onOperationSettled(event),
  }) : null;
  const ctrl = createProvisionalProcController(fake<ProvisionalControllerOptions>({
    pid, mode: journal ? 'shared' : 'private', authorId: 'tab', orderedInput: true, debounceMs: 1, maxWaitMs: 5,
    getCommittedProc: proc, refreshCommitted: async () => proc(),
    previewProvisional: async () => ({ proc: proc(), batchResults: [] }),
    resolveConflict: async () => assert.fail('no replay of single inputs'),
    prepareOperation: async ({ operationId: id, ...attempt }: PrepareArg) => {
      if (state.offline) throw Error('offline');
      return planProcOperation({ ...attempt, id, scope: 'app', pid, read: async () => ({ proc: proc() }),
        simulate: async ({ updates }) => {
          const reason = refusal(updates as readonly PlannedUpdate[]);
          return fake<SimulateResult>({
            outcomes: updates.map(() => reason === null ? { outcome: 'accepted' } : { outcome: 'rejected', reason }),
            states: { procs: { procs: { [pid]: { ...proc(), step: state.step + 1 } } } },
          });
        } });
    },
    commitUpdates: submit, operationJournal: box,
    onStatus: (st: ProvisionalStatus) => statuses.push(st),
    onError: (error: Error) => errors.push(error),
    ...options,
  }));
  t.after(() => ctrl.destroy());
  /** The process reads or is changed by someone, and the page hears of it. */
  const move = (change: Partial<typeof state> = {}): void => {
    Object.assign(state, change);
    if (state.reads) state.read += state.inbox.splice(0).join('');
    state.step++;
    ctrl.onCommittedProc(proc());
  };
  const type = (data: string): void => { ctrl.enqueue({ opKind: 'stdin', data }); };
  return { state, ctrl, statuses, errors, move, type };
}
const lines = (bytes: number): string => Array.from({ length: Math.ceil(bytes / 8) }, (_, i) => String(i).padStart(7, '0') + '\n').join('');

for (const journal of [false, true]) {
  test(`a paste of any length reaches the program whole, and what is typed meanwhile follows it (${journal ? 'shared' : 'private'})`, async t => {
    const { state, ctrl, errors, type } = terminal(t, { journal });
    const paste = lines(300_000);
    type('cat > notes\r');
    type(paste);
    type('typed');
    type(' after');
    ctrl.enqueue({ opKind: 'resize', cols: 100, rows: 30 });
    await until(() => !ctrl.getState().typing);
    await ctrl.flush();
    assert.equal(state.read, 'cat > notes\r' + paste + 'typed after');
    assert.ok(state.log.filter(entry => entry.startsWith('stdin')).length >= 10, 'in pieces');
    assert.ok(state.log.includes('resize'), 'the window fits the terminal meanwhile');
    assert.deepEqual(errors, []);
    type('q');
    await ctrl.flush();
    assert.ok(state.read.endsWith('typed afterq'));
  });
}

test('a program that does not read gets the rest once it does; nothing is submitted while it stays as it is', async t => {
  const { state, ctrl, statuses, move, type } = terminal(t, { journal: true });
  state.reads = false;
  const paste = lines(120_000);
  type(paste);
  await until(() => statuses.at(-1)?.phase === 'queued');
  assert.match(statuses.at(-1)?.text ?? '', /has not read all of your input/u);
  assert.equal(statuses.at(-1)?.hasDraft, true, 'the rest can be discarded');
  await assert.rejects(ctrl.flush({ requireSaved: true }), /not read all/u, 'closing the window says that text is left');
  const sent = state.log.length;
  ctrl.changed();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(state.log.length, sent);
  type('end');
  move({ reads: true });
  await until(() => !ctrl.getState().typing);
  assert.equal(state.read, paste + 'end');
});

test('what a busy program has no room for waits in the order it was typed', async t => {
  const { state, ctrl, move, type } = terminal(t);
  state.reads = false;
  state.inbox = ['x'.repeat(ROOM - 3)];
  type('first\r');
  await until(() => ctrl.getState().typing);
  type('second\r');
  assert.equal(ctrl.getState().staleDraft, false, 'not held for review: nobody changed the prompt');
  move({ reads: true });
  await until(() => !ctrl.getState().typing);
  assert.equal(state.read, 'x'.repeat(ROOM - 3) + 'first\rsecond\r');

  state.http = true;
  type('a');
  await until(() => ctrl.getState().typing);
  type('b');
  move({ http: false });
  await until(() => !ctrl.getState().typing);
  assert.ok(state.read.endsWith('\rab'), 'nor while it waits for an answer from the network');
});

test('Ctrl-C drops the rest of a paste and interrupts; Discard drops it and leaves the program alone', async t => {
  for (const interrupt of [{ opKind: 'signal', signal: 'SIGINT', barrier: true }, { opKind: 'stdin', data: '\x03' }, null]) {
    const { state, ctrl, statuses, errors, move, type } = terminal(t);
    state.reads = false;
    type(lines(120_000));
    await until(() => statuses.at(-1)?.phase === 'queued');
    if (interrupt) ctrl.enqueue(interrupt);
    else assert.equal(ctrl.discardDraft(), true);
    const before = state.inbox.join('').length;
    if (interrupt) await until(() => state.log.includes('signal') || state.inbox.at(-1) === '\x03');
    move({ reads: true });
    await until(() => !ctrl.getState().typing);
    type('next\r');
    await ctrl.flush();
    assert.ok(state.read.endsWith('next\r'));
    assert.ok(state.read.length < before + 20, 'nothing of the rest arrived');
    assert.deepEqual(errors, []);
  }
});

test('a piece that could not be sent waits for Retry; an ended program says that input was left', async t => {
  const { state, ctrl, statuses, move, type } = terminal(t);
  const paste = lines(100_000);
  state.offline = true;
  type(paste);
  await until(() => ctrl.getState().suspendedBatch);
  assert.equal(statuses.at(-1)?.canFlushNow, true);
  state.offline = false;
  await ctrl.flush();
  await until(() => !ctrl.getState().typing);
  assert.equal(state.read, paste);

  state.reads = false;
  type(paste);
  await until(() => statuses.at(-1)?.phase === 'queued');
  move({ status: 'exited' });
  await until(() => !ctrl.getState().typing);
  assert.match(statuses.at(-1)?.text ?? '', /ended before it read all/u);
  assert.equal(statuses.at(-1)?.refused, true);
});
