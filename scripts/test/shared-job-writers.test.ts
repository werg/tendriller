// Two people type into one shared shell. A step's writes go out as its signer's, so what the shell
// writes for one of them waits (`waitsFor`) until a device of theirs signs a step: the kit's scheduler
// sends it, and nobody else's step moves it. A real log and the image's shell.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import type { LogApplicationSession } from '@chronolog/peer-session';
import type { ProcRecord } from '@chronolog/wasm-os/shapes';
import { importWasmOsModule } from '../../tools/cli/lib/wasm-os-runtime.ts';
import { processScheduler, processWake, wakeableHere, writerWait } from '../../docs/tutorial/shared/helpers/process-scheduler.ts';
import type { ScheduledProc } from '../../docs/tutorial/shared/helpers/process-scheduler.ts';
import { present } from './helpers/present.ts';

type Shell = ProcRecord & ScheduledProc;

/** Ada's shell `sh-1`, which all members may type into and step, with Ada's and Bob's devices. */
async function sharedShell(t: TestContext) {
  const { admitPrincipal, createLog, createLogIdentity, LogApplicationSession, LogService, notaryPolicy } = await import('@chronolog/peer-session');
  const { MemoryBytesStore } = await import('@chronolog/peer-session/kernel');
  const { createOs, jobDescriptors } = await importWasmOsModule('os.mjs');
  const { bindOsVfs } = await importWasmOsModule('os-browser.mjs');
  const { execOnOs, putJobProgram } = await importWasmOsModule('jobs.mjs');
  const { readContinuationFile } = await importWasmOsModule('continuation-file.mjs');
  const { bindProcTree, deliverToProc } = await importWasmOsModule('proc-tree.mjs');
  const { osBuiltins } = await importWasmOsModule('sql.mjs');

  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() }), owner = createLogIdentity();
  const genesis = await createLog(host, { finality: notaryPolicy(host.identity.publicKeyHex, { quietMs: 2_500, intervalMs: 0 }), creator: owner });
  const apps: LogApplicationSession[] = [];
  const open = async (identity = createLogIdentity()) => {
    if (identity !== owner) await admitPrincipal(host, genesis.logId, { admitter: owner, principalHex: identity.publicKeyHex, role: 'writer' });
    const app = await LogApplicationSession.open({ genesis, host, identity, store: new MemoryBytesStore(), syncIntervalMs: 0, prefetch: false, builtins: osBuiltins(), derive: { policy: { mode: 'execute' } } });
    t.after(() => app.close());
    await app.sync();
    await app.caughtUp();
    apps.push(app);
    return app;
  };
  const sync = async () => { for (const app of [...apps, ...apps]) await app.sync(); };

  const admin = await open(owner);
  await bindOsVfs(admin, { accountsTopic: 'os/desktop' });
  const image = join(import.meta.dirname, '../../node_modules/@chronolog/wasm-os-nixpkgs');
  const { file: job } = present((JSON.parse(readFileSync(join(image, 'jobs.json'), 'utf8')) as { programs: Record<string, { file: string }> }).programs.sh);
  const base = join(image, job.replace(/\.wasm$/u, ''));
  const sh = await putJobProgram(admin.cas, readContinuationFile(JSON.parse(readFileSync(`${base}.json`, 'utf8')), new Uint8Array(readFileSync(`${base}.wasm`)), 'sh'));
  await createOs(admin, { name: 'desktop', packages: {}, jobs: { sh } });
  const authority = admin.session.authority as unknown as { latest(): { registers: { bindings: Map<string, { config: unknown }> } } };
  await bindProcTree(admin, { descriptors: jobDescriptors(present(authority.latest().registers.bindings.get('os/desktop')).config as Parameters<typeof jobDescriptors>[0]) });
  await sync();

  const ada = await open(), bob = await open();
  await execOnOs(ada, { name: 'desktop', argv: ['sh'], pid: 'sh-1', tty: { cols: 80, rows: 24 }, permissions: { compute: 'writers', deliver: 'writers', signal: 'writers' } });
  const proc = async (app: LogApplicationSession) => present(await app.query('procs', { query: 'get', arguments: { pid: 'sh-1' } }) as Shell | null);
  const step = async (app: LogApplicationSession, args: object) => {
    const sent = await app.submit({ operationId: `step.${crypto.randomUUID()}`, updates: [{ topic: 'procs', command: 'step', input: { command: 'step', arguments: args as Record<string, never> } }] });
    const done = await sent.materialized();
    await sync();
    return done.outcome === 'accepted' ? 'accepted' : String(done.rejectionCode);
  };
  const type = async (app: LogApplicationSession, data: string) => {
    await sync();
    await deliverToProc(app, { pid: 'sh-1', kind: 'stdin', data, step: true });
    await sync();
  };
  /** The file's text and who wrote it, or null. */
  const file = async (path: string) => {
    if (await admin.query('vfs', { query: 'stat', arguments: { path } }) === null) return null;
    const { updatedBy } = await admin.query('vfs', { query: 'stat', arguments: { path } }) as { updatedBy: string };
    const { text } = await admin.query('vfs', { query: 'readRange', arguments: { path, encoding: 'utf8' } }) as { text: string };
    return [text, updatedBy === ada.id ? 'ada' : updatedBy === bob.id ? 'bob' : updatedBy];
  };
  return { sync, ada, bob, proc, step, type, file };
}

test('two accounts type into one shared shell: each one’s device steps what waits for it, and nobody else’s does', { timeout: 240_000 }, async t => {
  const g = await sharedShell(t), { ada, bob } = g;
  const names = (account: string) => account === ada.id ? 'Ada' : account === bob.id ? 'Bob' : 'somebody';

  // Ada's `sleep` ends in a step that Bob's device signs, so the shell cannot write what comes after it
  await g.type(ada, 'sleep 1; echo mine > /mnt/mine\r');
  const asleep = await g.proc(bob), due = present(asleep.nextDeadlineMs ?? null);
  while (Date.now() < due) await new Promise(resolve => setTimeout(resolve, due - Date.now()));
  assert.equal(await g.step(bob, present(processWake(asleep, Date.now(), bob.id)?.args)), 'accepted');

  // It waits: Bob's device has nothing to send, says whose it waits for, and a step of theirs is refused
  const waiting = await g.proc(bob);
  assert.deepEqual([waiting.status, waiting.waitReason, waiting.waitsFor], ['waiting', 'writer', [ada.id]]);
  assert.equal(processWake(waiting, Date.now(), bob.id), null);
  assert.deepEqual(Object.keys(wakeableHere({ 'sh-1': waiting }, { account: bob.id })), []);
  assert.deepEqual(writerWait(waiting, bob.id, names), { blocked: true, text: 'Waiting for Ada\'s device. It goes on by itself when they have it open.' });
  assert.match(await g.step(bob, { pid: 'sh-1' }), /proc:input_pending/u);
  assert.equal(await g.file('/mine'), null);
  const tree = await bob.query('procs', { query: 'tree', arguments: {} }) as { pid: string; waitsFor?: string[] }[];
  assert.deepEqual(tree.find(row => row.pid === 'sh-1')?.waitsFor, [ada.id], 'a tree’s row names whom it waits for too');

  // Ada's device shows no window of it and nothing is typed there: its scheduler sends the step
  assert.equal(writerWait(waiting, ada.id, names), null);
  const mine = wakeableHere({ 'sh-1': await g.proc(ada) }, { account: ada.id });
  assert.deepEqual(Object.keys(mine), ['sh-1']);
  const sent = Promise.withResolvers<{ args: object; outcome: string }>();
  const clock = processScheduler({
    account: () => ada.id,
    onError: sent.reject,
    dispatch: async args => sent.resolve({ args, outcome: await g.step(ada, args) }),
  });
  t.after(clock.close);
  clock.update(mine);
  assert.deepEqual(await sent.promise, { args: { pid: 'sh-1' }, outcome: 'accepted' }, 'with no fence');
  const after = await g.proc(ada);
  assert.deepEqual([after.status, after.waitReason, after.waitsFor], ['waiting', 'stdin', undefined]);
  assert.deepEqual(await g.file('/mine'), ['mine\n', 'ada']);

  // Then Bob types, and the shell is Bob's until somebody else does
  await g.type(bob, 'echo yours > /mnt/yours\r');
  assert.deepEqual(await g.file('/yours'), ['yours\n', 'bob']);
});

test('a job of which only a part waits says so, and an ended one says nothing', () => {
  const prompt: ScheduledProc = { pid: 'sh', status: 'waiting', waitReason: 'stdin', waitsFor: ['ada'] };
  assert.deepEqual(writerWait(prompt, 'bob', () => 'Ada'), { blocked: false, text: 'Part of it waits for Ada\'s device. It goes on by itself when they have it open.' });
  assert.match(present(writerWait(prompt, 'bob', () => 'Ada', { local: true })).text, /cannot see this private copy/u);
  assert.equal(writerWait({ ...prompt, status: 'exited' }, 'bob'), null);
  assert.equal(processWake({ ...prompt, status: 'killed' }, 0, 'ada'), null);
  // A device that doesn't know its account yet claims nothing
  assert.equal(processWake(prompt, 0), null);
});
