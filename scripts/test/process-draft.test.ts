// What a window holds of the input to its process (templates/desktop/process-draft.ts), on a real log that two people have open.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test, { type TestContext } from 'node:test';
import type { OpenLogApplicationOptions } from '@chronolog/peer-session';
import { createLog, createLogIdentity, LogApplicationSession, LogService, MemoryBytesStore, notaryPolicy } from '@chronolog/peer-session/log-service';
import {
  putWasiProcV3Descriptor, putWasmContinuationProgram, seedStandardModules, WASI_PROC_V3_DESCRIPTOR_FORMAT, WASI_PROC_V3_PROFILE,
} from '@chronolog/peer-session/kernel';
import { readContinuationFile, type ContinuationManifest } from '@chronolog/wasm-os/continuation-file';
import { putProcTreeProgram } from '@chronolog/wasm-os/proc-tree';
import { createProcessCoprocessor } from '@chronolog/wasm-os/proc-coprocessor';
import type { CommandUpdate, ProcRecord } from '@chronolog/wasm-os/shapes';
import { resolveWasmArtifact } from '../../tools/cli/lib/wasm-os-runtime.ts';
import { shouldRebaseLineInput } from '@chronolog/wasm-os/proc-interactions';
import { interrupting, processDraft, type InputStatus, type ProcessDraft, type ProcessDraftOptions } from '../../docs/tutorial/templates/desktop/process-draft.ts';

const pid = 'pi', topic = 'proc-tree/pi';
const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function until(what: string, holds: () => boolean | Promise<boolean>) {
  for (const end = Date.now() + 20_000; !await holds(); await pause(20)) if (Date.now() > end) assert.fail(what);
}
const get = { query: 'get', arguments: { pid } };
const procIn = async (app: LogApplicationSession) => await app.query(topic, get) as ProcRecord;
const stdoutIn = async (app: LogApplicationSession) => (await procIn(app)).stdout ?? '';
const typed = (data: string) => ({ topic, command: 'deliver', input: { command: 'deliver', arguments: { pid, kind: 'stdin', data, step: true } } });

type DerivePolicy = NonNullable<NonNullable<OpenLogApplicationOptions['derive']>['policy']>;

/** Ada's log, which Bob writes too, and the two who see each other. */
async function room(t: TestContext, quietMs = 60_000) {
  const hostIdentity = createLogIdentity(), owner = createLogIdentity(), guest = createLogIdentity();
  const host = new LogService({ identity: hostIdentity, store: new MemoryBytesStore() });
  const genesis = await createLog(host, { creator: owner, finality: notaryPolicy(hostIdentity.publicKeyHex, { quietMs, intervalMs: 20 }) });
  const apps: LogApplicationSession[] = [], windows: ProcessDraft[] = [];
  t.after(async () => {
    for (const window of windows) window.destroy();
    for (const app of apps) await app.close();
  });
  const open = async (identity: typeof owner, policy: DerivePolicy = { mode: 'execute' }) => {
    const app = await LogApplicationSession.open({ host, genesis, identity, store: new MemoryBytesStore(), syncIntervalMs: 20, derive: { policy } });
    apps.push(app);
    await app.sync();
    return app;
  };
  const ada = await open(owner);
  const imports = await seedStandardModules(ada.cas);
  /** The other of the two, once the program is there. */
  const join = async () => {
    await ada.admitMember({ principalHex: guest.publicKeyHex, role: 'writer' });
    await ada.sync();
    const bob = await open(guest);
    for (const app of [ada, bob]) app.presence.start();
    await until('they see each other', () => ada.presence.online().length > 0 && bob.presence.online().length > 0);
    return bob;
  };
  /** Another device of a member, which is there and has read the log. One that only takes claims asks for them. */
  const replica = async (policy: DerivePolicy) => {
    const identity = createLogIdentity();
    await ada.admitMember({ principalHex: identity.publicKeyHex, role: 'writer' });
    await ada.sync();
    const other = await open(identity, policy);
    for (const app of [ada, other]) app.presence.start();
    return other;
  };
  return { ada, imports, join, windows, replica };
}

/** Pi, at a terminal in raw mode that shows what is typed. */
async function piRoom(t: TestContext, quietMs?: number) {
  const g = await room(t, quietMs), { ada } = g;
  const manifest = JSON.parse(await readFile(resolveWasmArtifact('pi.continuation.json'), 'utf8')) as ContinuationManifest;
  const bytes = new Uint8Array(await readFile(resolveWasmArtifact('pi.continuation.wasm')));
  const program = await putWasmContinuationProgram(ada.cas, readContinuationFile(manifest, bytes, 'pi'), 'public');
  const maxFuel = 30_000_000;
  const descriptorRef = await putWasiProcV3Descriptor(ada.cas, {
    format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program, maxMemoryBytes: manifest.maxMemoryBytes, maxFuel,
  });
  // Pi keeps its session on the drive
  assert.equal((await ada.session.bindTopic({ topic: 'vfs', module: g.imports['chronolog/vfs'], imports: g.imports,
    config: { takesFrom: [topic], clockBehindMs: 86_400_000 } })).ok, true);
  assert.equal((await ada.session.bindTopic({ topic, module: await putProcTreeProgram(ada.cas), imports: g.imports,
    config: { derive: { descriptors: [descriptorRef] }, clockBehindMs: 86_400_000 } })).ok, true);
  const spawned = await (await ada.write(topic, 'spawn', { command: 'spawn', arguments: {
    pid, descriptorRef, lifecycle: 'resident', wasi: true, entry: '_start', argv: ['pi'], tty: { cols: 80, rows: 24, raw: true },
    halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel, quantumFuel: 20_000_000 },
    permissions: { compute: 'anyone', deliver: 'anyone', signal: 'owner', fork: 'anyone' },
  } })).materialized();
  assert.equal(spawned.outcome, 'accepted', spawned.rejectionCode ?? undefined);
  return { ...g, bob: await g.join() };
}

interface WindowOptions {
  staged?: boolean;
  /** How the page takes the process to be: its terminal's modes, or a copy it has not renewed. */
  see?: (proc: ProcRecord | null) => ProcRecord | null;
}

/** A window of `app` on the process, as the desktop opens one: its copy of the process follows the log. */
async function openWindow(windows: ProcessDraft[], app: LogApplicationSession, { staged = false, see = proc => proc }: WindowOptions = {}) {
  let proc: ProcRecord | null = null;
  const shown: string[] = [], statuses: InputStatus[] = [];
  const preview: ProcessDraftOptions['preview'] = async updates => {
    const { outcomes, states } = await app.simulate({ updates: [...updates], states: [topic] });
    const refused = outcomes.some(at => at.outcome !== 'accepted');
    return { proc: refused ? null : (states?.[topic] as { procs: Record<string, ProcRecord> }).procs[pid], code: refused ? 'proc:refused' : null };
  };
  const draft = processDraft({
    pid, topic, session: app, staged, preview, procOf: () => see(proc),
    // As desktop/process-views.ts opens it
    together: now => shouldRebaseLineInput(now, { stagedEditor: false }),
    writeLocal: async () => assert.fail('nothing here is private'),
    onShown: now => shown.push(now.stdout ?? ''),
    onStatus: status => statuses.push(status),
  });
  windows.push(draft);
  const read = async () => {
    proc = await app.query(topic, get) as ProcRecord | null;
    draft.changed();
  };
  const stop = app.onChange(() => void read().catch(() => {}));
  await read();
  return { draft, shown, statuses, stop, sees: (text: string) => (shown.at(-1) ?? '').includes(text) };
}

test('two people see what one of them types before it is written, and it is one write', { timeout: 60_000 }, async t => {
  const { ada, bob, windows } = await piRoom(t);
  const mine = await openWindow(windows, ada), theirs = await openWindow(windows, bob);
  const before = (await procIn(ada)).step!;
  mine.draft.act({ kind: 'text', data: 'hel' });
  mine.draft.act({ kind: 'text', data: 'lo' });
  await until('both see it', () => mine.sees('hello') && theirs.sees('hello'));
  assert.ok(!(await stdoutIn(ada)).includes('hello'), 'not written yet');
  await mine.draft.flush();
  await until('written for the other', async () => (await stdoutIn(bob)).includes('hello'));
  assert.equal((await procIn(bob)).step, before + 1, 'one write');
});

test('a flush that must be saved resolves once the input is written, and rejects what is refused', { timeout: 60_000 }, async t => {
  const { ada, bob, windows } = await piRoom(t);
  const mine = await openWindow(windows, ada);
  mine.draft.act({ kind: 'text', data: 'saved' });
  await mine.draft.flush({ requireSaved: true });
  assert.ok((await stdoutIn(ada)).includes('saved'), 'written when it resolves');
  let old: ProcRecord | null = null;
  const stale = await openWindow(windows, ada, { see: proc => old ??= proc });
  await (await bob.submit({ updates: [typed('theirs ')] })).materialized();
  await until('it reaches Ada', async () => (await stdoutIn(ada)).includes('theirs'));
  stale.draft.act({ kind: 'text', data: 'late' });
  await assert.rejects(stale.draft.flush({ requireSaved: true }));
});

test('lines that two people send at a prompt at once both land', { timeout: 60_000 }, async t => {
  const { ada, bob, windows } = await piRoom(t);
  const see = (proc: ProcRecord | null) => proc && { ...proc, tty: { ...proc.tty!, raw: false, echo: true, blockingStdin: true } };
  const mine = await openWindow(windows, ada, { see }), theirs = await openWindow(windows, bob, { see });
  const before = (await procIn(ada)).step!;
  mine.draft.act({ kind: 'text', data: 'from-ada\r' }, { now: true });
  theirs.draft.act({ kind: 'text', data: 'from-bob\r' }, { now: true });
  await Promise.all([mine.draft.settled(), theirs.draft.settled()]);
  // The program waits for an answer to the first line: the second is in its input, not yet on its screen
  await until('both are written', async () => (await procIn(ada)).step === before + 2 && (await procIn(bob)).step === before + 2);
  await pause(1_000);
  assert.deepEqual([mine.draft.refused, theirs.draft.refused], [null, null]);
});

test('of two who type into a full-screen program unseen by each other, the later is refused whole and can copy it', { timeout: 60_000 }, async t => {
  // A write that was accepted here and comes after the other's is refused once the order is final
  const { ada, bob, windows } = await piRoom(t, 1_000);
  const mine = await openWindow(windows, ada), theirs = await openWindow(windows, bob);
  mine.draft.act({ kind: 'text', data: 'from-ada\r' }, { now: true });
  theirs.draft.act({ kind: 'text', data: 'from-bob\r' }, { now: true });
  const refused = () => [mine, theirs].filter(window => window.statuses.at(-1)?.phase === 'conflict');
  await until('one window says so', () => refused().length === 1);
  const [lost, landed] = refused()[0] === mine ? ['from-ada', 'from-bob'] : ['from-bob', 'from-ada'];
  assert.deepEqual(refused()[0]!.statuses.at(-1)?.refused?.acts, [{ kind: 'text', data: `${lost}\r` }]);
  await until('the other on both sides', async () => (await stdoutIn(ada)).includes(landed) && (await stdoutIn(bob)).includes(landed));
  assert.ok(!(await stdoutIn(ada)).includes(lost) && !(await stdoutIn(bob)).includes(lost));
});

test('text typed on a prompt that somebody else changed is not delivered, and can be copied', { timeout: 60_000 }, async t => {
  const { ada, bob, windows } = await piRoom(t);
  let old: ProcRecord | null = null;
  const mine = await openWindow(windows, ada, { see: proc => old ??= proc });
  await (await bob.submit({ updates: [typed('theirs ')] })).materialized();
  await until('it reaches Ada', async () => (await stdoutIn(ada)).includes('theirs'));
  mine.draft.act({ kind: 'text', data: 'mine' });
  await mine.draft.flush();
  await until('the window says so', () => mine.statuses.at(-1)?.phase === 'conflict');
  assert.deepEqual(mine.statuses.at(-1)?.refused?.acts, [{ kind: 'text', data: 'mine' }]);
  assert.ok(!(await stdoutIn(ada)).includes('mine'));
  // It stays until whoever typed it has seen it
  assert.equal(mine.draft.dismiss(), true);
  assert.equal(mine.statuses.at(-1)?.phase, 'idle');
  assert.equal(mine.draft.dismiss(), false);
});

for (const [what, tty] of [['a passphrase', { raw: false, echo: false }], ['an unfinished line', { raw: false, echo: true }]] as const) {
  test(`${what} does not leave the device before Enter`, { timeout: 60_000 }, async t => {
    const { ada, bob, windows } = await piRoom(t);
    const see = (proc: ProcRecord | null) => proc && { ...proc, tty: { ...proc.tty!, ...tty, blockingStdin: true } };
    const before = (await procIn(ada)).step!;
    const left = await openWindow(windows, ada, { see });
    left.draft.act({ kind: 'text', data: 'dropped-with-the-window' });
    left.draft.destroy();
    const mine = await openWindow(windows, ada, { see });
    mine.draft.act({ kind: 'text', data: 'hunter' });
    mine.draft.act({ kind: 'text', data: '2' });
    await mine.draft.flush();
    await mine.draft.flush({ background: true });
    await pause(2_000);
    assert.equal(mine.draft.heldLine(), 'hunter2');
    assert.deepEqual(await bob.drafts.list(), []);
    assert.equal((await procIn(ada)).step, before);
    mine.draft.act({ kind: 'text', data: '\r' }, { now: true });
    await mine.draft.settled();
    await until('sent with Enter', async () => (await stdoutIn(bob)).includes('hunter2'));
    assert.ok(!(await stdoutIn(bob)).includes('dropped-with-the-window'));
  });
}

test('closing a window writes what the others already see', { timeout: 60_000 }, async t => {
  const { ada, bob, windows } = await piRoom(t);
  const mine = await openWindow(windows, ada), theirs = await openWindow(windows, bob);
  mine.draft.act({ kind: 'text', data: 'kept' });
  await until('seen', () => theirs.sees('kept'));
  mine.draft.destroy();
  await until('written', async () => (await stdoutIn(bob)).includes('kept'));
});

test('input held until Done stays on the device with its preview, and Discard leaves nothing', { timeout: 60_000 }, async t => {
  const { ada, bob, windows } = await piRoom(t);
  const mine = await openWindow(windows, ada, { staged: true });
  const before = (await procIn(ada)).step!;
  mine.draft.act({ kind: 'text', data: 'unwanted' });
  await until('previewed', () => mine.sees('unwanted'));
  await pause(2_000);
  assert.deepEqual(await bob.drafts.list(), []);
  assert.equal((await procIn(ada)).step, before);
  // What is flushed because the page is put away is not Done
  await mine.draft.flush({ background: true });
  await pause(500);
  assert.equal((await procIn(ada)).step, before, 'a background flush is not Done');
  assert.equal(mine.draft.discard(), true);
  await until('gone', () => !mine.sees('unwanted'));
  mine.draft.act({ kind: 'text', data: 'wanted' });
  await until('previewed', () => mine.sees('wanted'));
  // Nor is a flush that must be saved: only Done sends what is held for it
  await mine.draft.flush({ requireSaved: true });
  assert.equal((await procIn(ada)).step, before);
  await mine.draft.flush({ done: true });
  await until('written', async () => (await stdoutIn(bob)).includes('wanted'));
  assert.equal((await procIn(bob)).step, before + 1);
  assert.ok(!(await stdoutIn(bob)).includes('unwanted'));
});

/** A terminal process that keeps what it is given until it reads, and has room for so much. */
const SLOW = `export default {
  reduce(state, tx) {
    const { data, read, kind } = tx.payload.arguments, proc = state.procs.pi;
    const held = proc.inbox.map(at => at.data).join('');
    if (!read && held.length + data.length > 48 * 1024) return { ok: false, code: 'proc:inbox_full' };
    const step = proc.step + 1;
    // What somebody did (a message) is taken at once; what was typed waits to be read
    const next = kind === 'message' ? { ...proc, step, stateRoot: 's' + step, stdout: proc.stdout + data }
      : read ? { ...proc, step, stateRoot: 's' + step, stdout: proc.stdout + held, inbox: [] }
      : { ...proc, step, stateRoot: 's' + step, inbox: [...proc.inbox, { kind: 'stdin', data }] };
    return { ok: true, state: { procs: { pi: next } } };
  },
  query(state, query) { return state.procs[query.arguments.pid] ?? null; },
};`;

async function bindReader(app: LogApplicationSession) {
  const module = 'cas:sha256-' + await app.cas.put(new TextEncoder().encode(SLOW), [], 'public');
  assert.equal((await app.session.bindTopic({ topic, module, initialState: { procs: { pi: {
    pid, incarnation: 1, step: 0, stateRoot: 's0', status: 'waiting', waitReason: 'stdin', inbox: [], stdout: '',
    tty: { cols: 80, rows: 24, raw: true, echo: false },
  } } } })).ok, true);
}

test('a long paste reaches a program that is slow to read it whole, with what is typed meanwhile behind it', { timeout: 60_000 }, async t => {
  const g = await room(t), { ada, windows } = g;
  await bindReader(ada);
  const mine = await openWindow(windows, ada);
  const paste = Array.from({ length: 20_000 }, (_, i) => `line ${i}\n`).join('');
  mine.draft.act({ kind: 'text', data: paste });
  mine.draft.act({ kind: 'text', data: 'typed ' });
  await until('the window says that text waits', () => mine.statuses.at(-1)?.phase === 'queued');
  mine.draft.act({ kind: 'text', data: 'after' });
  const read = () => ({ updates: [{ topic, command: 'read', input: { command: 'read', arguments: { pid, read: true } } }] });
  await until('all of it read', async () => {
    await (await ada.submit(read())).materialized();
    return (await stdoutIn(ada)).endsWith('typed after');
  });
  assert.equal(await stdoutIn(ada), paste + 'typed after');
  assert.equal(mine.draft.refused, null);
});

test('typed input survives a resize that somebody else makes meanwhile', { timeout: 60_000 }, async t => {
  const { ada, bob, windows } = await piRoom(t);
  const mine = await openWindow(windows, ada);
  mine.draft.act({ kind: 'text', data: 'still-there' });
  await (await bob.submit({ updates: [{ topic, command: 'resize', input: { command: 'resize', arguments: { pid, cols: 100, rows: 30, step: true } } }] })).materialized();
  await until('the size reaches Ada', async () => (await procIn(ada)).tty?.cols === 100);
  await mine.draft.flush();
  await until('both land', async () => (await stdoutIn(bob)).includes('still-there'));
  assert.equal(mine.draft.refused, null);
});

test('a shape is seen while it is drawn and is one write, and a dropped stroke leaves nothing', { timeout: 60_000 }, async t => {
  const g = await room(t), { ada, windows } = g;
  await bindReader(ada);
  const bob = await g.join();
  const mine = await openWindow(windows, ada), theirs = await openWindow(windows, bob);
  const draw = (stroke: number, at: string, now = false) =>
    mine.draft.act({ kind: 'message', data: `[${at}]`, replaces: `stroke:${stroke}` }, { whole: true, now });
  draw(1, '-');
  await until('seen', () => theirs.sees('[-]'));
  draw(1, '--');
  await until('seen growing', () => theirs.sees('[--]'));
  assert.equal((await procIn(ada)).step, 0, 'half a shape is not written');
  draw(1, '---', true);
  await until('written', async () => (await stdoutIn(bob)) === '[---]');
  assert.equal((await procIn(bob)).step, 1, 'one write');
  draw(2, '|');
  await until('seen', () => theirs.sees('|'));
  assert.equal(mine.draft.discard(), true);
  await until('gone', () => !theirs.sees('|'));
  await pause(2_000);
  assert.deepEqual([await stdoutIn(bob), (await procIn(bob)).step], ['[---]', 1]);
});

for (const mode of ['execute', 'claims-only'] as const) {
  test(`Pi’s session, saved with what was typed, is the same on a replica that ${mode === 'execute' ? 'runs it' : 'takes claims'}`, { timeout: 60_000 }, async t => {
    const { ada, windows, replica } = await piRoom(t);
    const mine = await openWindow(windows, ada);
    mine.draft.act({ kind: 'text', data: 'hello from pi\r' }, { now: true });
    const file = (app: LogApplicationSession) => app.query('vfs', { query: 'readRange', arguments: { path: '/shared/.pi/session.jsonl', encoding: 'utf8' } }) as Promise<{ text?: string } | null>;
    await until('saved', async () => /"role":"user"[^\n]*hello from pi/u.test((await file(ada))?.text ?? ''));
    const other = await replica(mode === 'execute' ? { mode } : { mode, trustedSigners: new Set([ada.id]), threshold: 1 });
    await until('it has the process', async () => (await procIn(other) as ProcRecord | null) !== null);
    assert.deepEqual(await procIn(other), await procIn(ada));
    assert.deepEqual(await file(other), await file(ada));
  });
}

test('a Ctrl-C ends the step that runs here, is written while nothing runs, and the program goes on', { timeout: 20_000 }, async t => {
  const proc = { pid, incarnation: 1, step: 1, status: 'yielded', checkpointRoot: 'c1', stdout: '', tty: { raw: true, echo: false } } as unknown as ProcRecord;
  const happened: string[] = [];
  let steps = 0;
  const stepper = createProcessCoprocessor({
    pid,
    getProc: () => proc,
    async stepProc(_pid, _proc, signal) {
      const step = ++steps;
      happened.push(`step ${step}`);
      // A step that would run for long: only being stopped ends it
      await new Promise((_resolve, reject) => signal.addEventListener('abort', () => {
        happened.push(`step ${step} stopped`);
        reject(Object.assign(new Error('stopped'), { name: 'AbortError' }));
      }, { once: true }));
      return { stepped: true, yielded: true, proc };
    },
    onError: error => assert.fail(String(error)),
  });
  const draft = processDraft({
    pid, topic, session: null, staged: false,
    writeLocal: async (updates: readonly CommandUpdate[]) => {
      await pause(20);
      happened.push(`written ${JSON.stringify((updates[0]?.input as { arguments: { data?: string } }).arguments.data)}`);
    },
    preview: async () => ({ proc: null, code: null }),
    procOf: () => proc,
    onShown() {},
    onStatus() {},
  });
  t.after(() => { stepper.stop(); draft.destroy(); });
  stepper.start();
  await until('a step runs', () => steps === 1);
  interrupting(draft, stepper, () => draft.act({ kind: 'text', data: '\x03' }, { now: true }));
  await until('the program goes on', () => steps === 2);
  assert.deepEqual(happened, ['step 1', 'step 1 stopped', 'written "\\u0003"', 'step 2']);
});
