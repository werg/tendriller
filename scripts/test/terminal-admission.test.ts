// Typed input into a shared terminal is an append to its process's input stream: a resize or a write to another process,
// unseen by whoever types, never refuses it (Chronolog bc14fd9c, TerminalInput.tla). Keys that somebody else typed into
// the same full-screen program do, so here they are read first. The Desktop e2e (3b) lost a guest's '/model beta' after
// a reload: Bob forked Ada's Pi as a guest, Ada admitted him while the fork was on its way, and his input, shown at once,
// was refused at the host (ASSUMPTION_FAILED:procs) because Ada's tab had written to the procs topic first, unseen by him.
import test from 'node:test';
import type { TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolveWasmArtifact } from '../../tools/cli/lib/wasm-os-runtime.ts';
import { bindPageTopics, pageLogSettings } from '../../session/log-page.ts';
import { setGrant } from '../../session/log-grants.ts';
import { processDraft, type ProcessDraftOptions } from '../../docs/tutorial/templates/desktop/process-draft.ts';
import { createBuiltinRuntime, createLog, createLogIdentity, LogApplicationSession, LogService, machineProvider, notaryPolicy, sqliteProvider } from '@chronolog/peer-session/log-service';
import { MemoryBytesStore, putWasmContinuationProgram, putWasiProcV3Descriptor, seedStandardModules, WASI_PROC_V3_DESCRIPTOR_FORMAT, WASI_PROC_V3_PROFILE } from '@chronolog/peer-session/kernel';
import { putProcTreeProgram } from '@chronolog/wasm-os/proc-tree';
import { readContinuationFile } from '@chronolog/wasm-os/continuation-file';
import type { ContinuationManifest } from '@chronolog/wasm-os/continuation-file';
import type { ProcRecord } from '@chronolog/wasm-os/shapes';
import { imports, topics } from '../../docs/tutorial/templates/desktop/domain.ts';
import { fake } from './helpers/fake.ts';

interface TopicUpdate {
  topic: string;
  command: string;
  input: { command: string; arguments: Record<string, unknown> };
}

const update = (topic: string, command: string, args: Record<string, unknown>): TopicUpdate => ({ topic, command, input: { command, arguments: args } });
const typed = (pid: string, text: string): TopicUpdate => update('procs', 'deliver', { pid, kind: 'stdin', data: `${text}\r`, step: true });

/** Ada's page: the room's Pi, which guests may type into and fork (roomProcessPermissions). */
async function room(t: TestContext) {
  const hostIdentity = createLogIdentity();
  const host = new LogService({ identity: hostIdentity, store: new MemoryBytesStore() });
  const owner = createLogIdentity();
  const genesis = await createLog(host, { creator: owner, finality: notaryPolicy(hostIdentity.publicKeyHex, { quietMs: 3_000, intervalMs: 20 }),
    settings: pageLogSettings(fake({ topics: { ...topics, 'os/desktop': {}, procs: {} }, privateLog: false })) });
  const open = async (identity = createLogIdentity(), store = new MemoryBytesStore()) => {
    const app = await LogApplicationSession.open({ host, genesis, identity, store, syncIntervalMs: 0, prefetch: false, derive: { policy: { mode: 'execute' } },
      builtins: createBuiltinRuntime({ providers: [sqliteProvider(), machineProvider()] }) });
    t.after(() => app.close().catch(() => {}));
    // A new or reopened device reads the page right after: wait for its checkpoint's data (Chronolog f233630c).
    await app.caughtUp();
    return app;
  };
  const adaStore = new MemoryBytesStore();
  const ada = await open(owner, adaStore);
  await bindPageTopics(ada, { cas: ada.cas, topics, imports });
  for (const subject of ['@anyone', '@signed-in']) await setGrant(ada, subject, subject === '@anyone' ? 'writer' : null, 'topic:/');
  const std = await seedStandardModules(ada.cas);
  const bytes = new Uint8Array(await readFile(resolveWasmArtifact('pi.continuation.wasm')));
  const manifest = JSON.parse(await readFile(resolveWasmArtifact('pi.continuation.json'), 'utf8')) as ContinuationManifest;
  const program = await putWasmContinuationProgram(ada.cas, readContinuationFile(manifest, bytes, 'pi'), 'public');
  const descriptorRef = await putWasiProcV3Descriptor(ada.cas, { format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program, maxMemoryBytes: manifest.maxMemoryBytes, maxFuel: 30_000_000 });
  assert.equal((await ada.session.bindTopic({ topic: 'procs', module: await putProcTreeProgram(ada.cas), imports: std, config: { derive: { descriptors: [descriptorRef] } } })).ok, true);
  assert.equal((await submit(ada, [update('procs', 'spawn', { pid: 'pi', descriptorRef, lifecycle: 'resident', argv: ['pi'],
    halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 30_000_000, quantumFuel: 20_000_000 },
    permissions: { compute: 'anyone', deliver: 'anyone', signal: 'owner', fork: 'anyone' },
    tty: { cols: 80, rows: 24, raw: true }, entry: '_start', wasi: true })])).outcome, 'accepted');
  assert.equal((await submit(ada, [typed('pi', '/model alpha')])).outcome, 'accepted');
  await ada.sync();
  return { host, owner, ada, adaStore, open };
}

type TestApp = Awaited<ReturnType<typeof LogApplicationSession.open>>;
const submit = async (app: TestApp, updates: TopicUpdate[], options: Record<string, unknown> = {}) =>
  (await app.submit({ updates, ...options })).materialized();
const stdoutOf = async (app: TestApp, pid: string): Promise<string> =>
  ((await app.query('procs', { query: 'get', arguments: { pid } })) as { stdout?: string } | null)?.stdout ?? '';

/** Typing as a shared terminal window does (templates/desktop/process-draft.ts): on this tab's copy of the process. */
async function typeInWindow(app: TestApp, pid: string, text: string) {
  const proc = await app.query('procs', { query: 'get', arguments: { pid } }) as ProcRecord;
  let written!: Parameters<NonNullable<ProcessDraftOptions['onWritten']>>[0];
  const draft = processDraft({ pid, topic: 'procs', session: app, staged: false, procOf: () => proc,
    preview: async () => assert.fail('nothing is staged'), writeLocal: async () => assert.fail('nothing is private'),
    onShown: () => {}, onStatus: () => {}, onWritten: write => { written = write; } });
  draft.act({ kind: 'text', data: `${text}\r` }, { now: true });
  await draft.settled();
  draft.destroy();
  await until(() => written !== undefined);
  await written.materialized();
  return written;
}

const until = async (holds: () => boolean) => {
  for (const end = Date.now() + 20_000; !holds(); await new Promise(resolve => setTimeout(resolve, 20))) assert.ok(Date.now() < end);
};

test('a write typed right after admission survives a reload, in the second tab too', { timeout: 120_000 }, async t => {
  const { ada, adaStore, owner, open } = await room(t);
  const bob = createLogIdentity();
  const bobStore = new MemoryBytesStore();
  const tabB = await open(bob, bobStore);
  assert.equal(tabB.can('write'), false);
  // Bob forks Ada's Pi as a guest, and Ada lets him in while the fork is on its way
  assert.equal((await submit(tabB, [update('procs', 'fork', { pid: 'pi', childPid: 'bob-fork' })])).outcome, 'accepted');
  await ada.admitMember({ principalHex: bob.publicKeyHex, role: 'writer' });
  await ada.sync(); await tabB.sync(); await ada.sync(); await tabB.sync();
  assert.equal(tabB.can('write'), true);
  // Ada's tab shows Bob's fork too: she types into it, and Bob reads that
  assert.equal((await submit(ada, [typed('bob-fork', '/model')])).outcome, 'accepted');
  await ada.sync(); await tabB.sync();
  // Before he types and unseen by him, her tab resizes it, and she types into her own Pi
  assert.equal((await submit(ada, [update('procs', 'resize', { pid: 'bob-fork', cols: 83, rows: 32, step: true })])).outcome, 'accepted');
  assert.equal((await submit(ada, [typed('pi', '/model')])).outcome, 'accepted');
  await ada.sync();
  const beta = await typeInWindow(tabB, 'bob-fork', '/model beta');
  assert.match(await stdoutOf(tabB, 'bob-fork'), /model:beta/u, 'Bob sees his input at once');
  for (let i = 0; i < 3; i++) { await tabB.sync(); await ada.sync(); }
  const final = await beta.finalized();
  assert.equal(final.outcome, 'accepted', `Bob's input is not refused for others' input: ${final.rejectionCode}`);
  // Both tabs, both reopened from their stores, and a cold replica: Ada's input ran first, Bob's after it
  const copies: Record<string, TestApp> = { bob: tabB, ada, 'bob reloaded': await open(bob, bobStore), 'ada reloaded': await open(owner, adaStore), cold: await open() };
  for (const [name, app] of Object.entries(copies)) {
    const stdout = await stdoutOf(app, 'bob-fork');
    assert.match(stdout, /model:beta/u, `${name} holds Bob's input`);
    const adas = stdout.indexOf('Current model: alpha'), bobs = stdout.lastIndexOf('Switched model to beta');
    assert.ok(adas >= 0 && bobs > adas, `${name} runs Ada's input, then Bob's`);
    assert.match(stdout, /83x32/u, `${name} has Ada's resize`);
  }
});
