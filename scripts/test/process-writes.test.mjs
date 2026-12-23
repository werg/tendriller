// A program's files arrive on the drive however its process is started or continued: the shared
// function (contract/process-writes.mjs), the desktop's two steppers, and a real program on a real log.
import './helpers/public-sdk.mjs';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createProcessCoprocessor } from '@chronolog/wasm-os/proc-coprocessor';
import { importWasmOsModule } from '../../tools/cli/lib/wasm-os-runtime.mjs';
import { preparedProcessWrites, withProcessWrites } from '../../contract/process-writes.mjs';
import { processScheduler, processWake, wakeableHere } from '../../docs/tutorial/shared/helpers/process-scheduler.mjs';
import { fake } from './helpers/fake.mjs';
import { present } from './helpers/present.mjs';

/** @import { TestContext } from 'node:test' */
/** @typedef {import('@chronolog/wasm-os/shapes').ProcRecord} ProcRecord */

const update = (/** @type {string} */ topic, /** @type {string} */ command, args = {}) => ({ topic, command, input: { command, arguments: args } });
const wrote = { procs: {}, driveOutput: { commands: [{ command: 'writeFile' }] } };
const accepted = (/** @type {readonly unknown[]} */ updates, /** @type {Record<string, unknown>} */ states) => ({ outcomes: updates.map(() => ({ outcome: 'accepted' })), states });

test('a submission that runs programs applies what each process tree wrote, once', async () => {
  const seen = [];
  const run = async (/** @type {ReturnType<typeof update>[]} */ updates, /** @type {Record<string, unknown>} */ states) =>
    (await withProcessWrites({ operationId: 'op', updates }, { async simulate(one) { seen.push(one.operationId); return accepted(one.updates, states); } })).submission.updates.slice(updates.length);
  assert.deepEqual(await run([update('procs', 'step')], { procs: wrote }), [update('vfs', 'applyFrom', { topic: 'procs' })]);
  assert.deepEqual(await run([update('procs', 'step')], { procs: { procs: {}, driveOutput: null } }), []);
  assert.deepEqual(await run([update('os/dev', 'exec'), update('a', 'applyFrom', { topic: 'os/dev' }), update('b', 'signal')], { a: wrote, b: { ...wrote, drive: 'disk' }, 'os/dev': { driveOutput: wrote.driveOutput } }),
    [update('vfs', 'applyFrom', { topic: 'a' }), update('disk', 'applyFrom', { topic: 'b' })]);
  assert.deepEqual(await run([update('procs', 'step'), update('vfs', 'applyFrom', { topic: 'procs' })], { procs: wrote }), []);
  assert.deepEqual(new Set(seen), new Set(['op']), 'the preview has the write\'s own id');
  seen.length = 0;
  await run([update('wm', 'openWindow'), update('procs', 'fork')], {});
  assert.deepEqual(seen, [], 'nothing runs, so nothing is previewed');
});

test('a write takes the time it was tried at while its session syncs, and leaves the time to the log otherwise', async () => {
  const at = async (/** @type {{ online: boolean, syncError?: string | null } | undefined} */ status, own = {}) =>
    (await withProcessWrites(/** @type {{ updates: ReturnType<typeof update>[], authorTimeMs?: number }} */ ({ updates: [update('procs', 'spawn')], ...own }),
      { ...(status ? { status } : {}), simulate: async one => ({ authorTimeMs: 7, ...accepted(one.updates, { procs: wrote }) }) })).submission.authorTimeMs;
  assert.equal(await at({ online: true, syncError: null }), 7, 'its program runs once');
  assert.equal(await at(undefined), 7, 'a branch has no signers to be late for');
  // The log writes one it dated itself again when it came too late, and refuses any other
  assert.equal(await at({ online: false }), undefined);
  assert.equal(await at({ online: true, syncError: 'fetch failed' }), undefined);
  assert.equal(await at({ online: false }, { authorTimeMs: 3 }), 3, 'a time the caller chose stays');
});

test('a refused preview leaves the submission as it was and says why', async () => {
  const submission = { updates: [update('procs', 'step'), update('wm', 'closeWindow')] };
  const refuse = { simulate: async () => ({ outcomes: [{ outcome: 'rejected', reason: 'ATOMIC_FACT_ROLLED_BACK' }, { outcome: 'rejected', reason: 'proc:continuation_fenced' }] }) };
  const answer = await withProcessWrites(submission, refuse);
  assert.equal(answer.submission, submission);
  assert.equal(answer.refused, 'proc:continuation_fenced');
  await assert.rejects(preparedProcessWrites(submission, refuse), { code: 'proc:continuation_fenced', outcome: 'rejected' });
});

test('a window steps its long program alone, and the scheduler goes on when the window closes', { timeout: 30_000 }, async () => {
  const STEPS = 400, CLOSED_AT = 200;
  const steps = /** @type {{ step: number, by: string }[]} */ ([]);
  let proc = /** @type {ProcRecord} */ (fake({ pid: 'p', incarnation: 1, step: 0, status: 'yielded', checkpointRoot: 'c0', pendingContinuation: { incarnation: 1, checkpointRoot: 'c0', stepId: 's0' } }));
  const finished = Promise.withResolvers();
  let shown = true;
  const take = async (/** @type {string} */ by, /** @type {NonNullable<import('../../docs/tutorial/shared/helpers/process-scheduler.mjs').ProcessWake['args']>} */ args) => {
    await null;
    assert.equal(args.fence.consumedStepId, `s${proc.step}`, `a step of ${by} is the next one`);
    const step = proc.step + 1;
    steps.push({ step, by });
    proc = fake({ ...proc, step, status: step === STEPS ? 'exited' : 'yielded', checkpointRoot: `c${step}`, pendingContinuation: step === STEPS ? null : { incarnation: 1, checkpointRoot: `c${step}`, stepId: `s${step}` } });
    if (step === CLOSED_AT) { shown = false; window.stop(); }
    if (step === STEPS) finished.resolve(null);
    schedule();
  };
  const clock = processScheduler({ dispatch: args => take('scheduler', args), onError: finished.reject });
  const schedule = () => clock.update(wakeableHere({ p: proc }, { shown: ['p'], stepped: shown ? ['p'] : [] }));
  const window = createProcessCoprocessor({ pid: 'p', maxQuanta: Number.MAX_SAFE_INTEGER, getProc: () => proc, onError: finished.reject,
    async stepProc() { await take('window', present(processWake(proc, 0)?.args)); return { stepped: true, yielded: proc.status === 'yielded', proc }; } });
  schedule();
  window.start();
  await finished.promise;
  clock.close();
  assert.deepEqual(steps.map(s => s.step), Array.from({ length: STEPS }, (_, i) => i + 1), 'every step once');
  assert.deepEqual([...new Set(steps.slice(0, CLOSED_AT).map(s => s.by))], ['window']);
  assert.deepEqual([...new Set(steps.slice(CLOSED_AT).map(s => s.by))], ['scheduler']);
  const waiting = /** @type {ProcRecord} */ ({ ...proc, status: 'waiting', nextDeadlineMs: 5 });
  assert.deepEqual(Object.keys(wakeableHere({ p: waiting }, { shown: ['p'], stepped: ['p'] })), ['p'], 'a deadline is still woken here');
});

const TTY = { cols: 80, rows: 24 };
/** A log with the desktop's OS and one real job program: awk, from the image. @param {TestContext} t @param {string} [program] */
async function openDesktop(t, program = 'awk') {
  const { createLog, createLogIdentity, LogApplicationSession, LogService } = await import('@chronolog/peer-session');
  const { MemoryBytesStore } = await import('@chronolog/peer-session/kernel');
  const { createOs, jobDescriptors } = await importWasmOsModule('os.mjs');
  const { putJobProgram } = await importWasmOsModule('jobs.mjs');
  const { bindProcTree } = await importWasmOsModule('proc-tree.mjs');
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const identity = createLogIdentity();
  const genesis = await createLog(host, { creator: identity, domains: [{ domain: 'os', isDefaultDomain: true, privacy: { content: 'public' }, topics: ['vfs', 'os/desktop', 'procs'] }] });
  const app = await LogApplicationSession.open({ genesis, host, identity, store: new MemoryBytesStore(), syncIntervalMs: 0, prefetch: false, derive: { policy: { mode: 'execute' }, attest: true } });
  t.after(() => app.close());
  await app.sync();
  const image = join(import.meta.dirname, '../../node_modules/@chronolog/wasm-os-nixpkgs');
  const { file } = JSON.parse(readFileSync(join(image, 'jobs.json'), 'utf8')).programs[program];
  const base = join(image, file.replace(/\.wasm$/u, ''));
  const descriptor = await putJobProgram(app.cas, { ...JSON.parse(readFileSync(`${base}.json`, 'utf8')), bytes: new Uint8Array(readFileSync(`${base}.wasm`)) });
  await createOs(app, { name: 'desktop', packages: {}, jobs: { [program]: descriptor } });
  const { config } = present(/** @type {any} */ (app.session.authority).latest().registers.bindings.get('os/desktop'));
  await bindProcTree(app, { descriptors: jobDescriptors(config) });
  return app;
}
/** @param {{ query(topic: string, input: object): Promise<unknown> }} log */
const reader = log => ({
  proc: async (/** @type {string} */ pid) => /** @type {ProcRecord} */ (await log.query('procs', { query: 'get', arguments: { pid } })),
  file: async (/** @type {string} */ path) => /** @type {{ text?: string, version?: number } | null} */ (await log.query('vfs', { query: 'readRange', arguments: { path, encoding: 'utf8' } }).catch(() => null)),
});
const loop = (/** @type {string} */ name, turns = 1_500_000) => ['awk', `BEGIN { for (i = 0; i < ${turns}; i++) s += i; f = "/mnt/${name}.txt"; print "hi" > f; close(f); print "written"; for (i = 0; i < ${turns}; i++) s += i }`];

test('files a real program writes are there: at its start, after running for a while, private and shared', { timeout: 600_000 }, async t => {
  const { launchSharedTerminalJob } = await import('../../docs/tutorial/templates/desktop/terminal-launcher.mjs');
  const { stepUpdate, submitPrivate } = await import('../../docs/tutorial/templates/desktop/process-submit.mjs');
  const { terminalJobUpdates } = await import('../../docs/tutorial/shared/helpers/proc-operation.mjs');
  const { createOsBridge } = await import('../../session/os-bridge.mjs');
  const app = await openDesktop(t);
  const job = createOsBridge(/** @type {any} the bridge reads part of a session */ (app), { topic: 'os/desktop', domain: 'os', procTopic: 'procs' }).job;
  const shared = reader(app);
  const start = (/** @type {string} */ pid, /** @type {string[]} */ argv) => launchSharedTerminalJob(fake({ session: app, snapshot: null, osTopic: 'os/desktop', processTreeTopic: () => 'procs',
    win: { id: pid, title: pid }, pid, argv, cwd: '/mnt', tty: TTY, member: true, getGuests: () => null, roomProcessPermissions: () => ({}),
    terminalJobUpdates: (/** @type {Parameters<typeof terminalJobUpdates>[0]} */ options) => terminalJobUpdates({ ...options, win: null }), jobFailure: (/** @type {string} */ code) => new Error(code) }));

  await start('short', loop('short', 1));
  assert.equal((await shared.proc('short')).status, 'exited', 'it ended within its start');
  assert.equal((await shared.file('/short.txt'))?.text, 'hi\n');

  // Both steppers of a window submit the same step: one lands, with its files, and nothing is left for a later one
  await start('long', loop('long'));
  let turns = 0;
  for (let p = await shared.proc('long'); p.status === 'yielded'; p = await shared.proc('long')) {
    const step = [stepUpdate('procs', present(processWake(p, Date.now())?.args))];
    // The first to answer may be displaced by the other, so both can report success: one step is what counts
    const both = await Promise.allSettled([job.submitBatch(step), job.submitBatch(step)]);
    assert.ok(both.some(one => one.status === 'fulfilled'));
    await app.sync();
    assert.equal((await shared.proc('long')).step, p.step + 1, 'the program moves one step');
    turns++;
  }
  assert.ok(turns >= 2, `it ran for ${turns} steps after its start`);
  assert.equal((await shared.file('/long.txt'))?.text, 'hi\n');
  assert.equal((await shared.file('/long.txt'))?.version, 1, 'written once');

  const branch = await app.branch({ domain: 'os', shared: false, follow: false });
  t.after(() => branch.close());
  const own = reader(/** @type {any} a branch answers `query` too */ (branch)), device = /** @type {any} as the Desktop holds it */ (branch);
  await submitPrivate(device, fake(terminalJobUpdates({ topic: 'os/desktop', procTopic: 'procs', pid: 'mine', argv: loop('mine'), cwd: '/mnt', tty: TTY })));
  let steps = 0;
  for (let p = await own.proc('mine'); p.status === 'yielded'; p = await own.proc('mine'), steps++)
    await submitPrivate(device, fake([stepUpdate('procs', present(processWake(p, Date.now())?.args))]));
  assert.ok(steps >= 2);
  assert.equal((await own.file('/mine.txt'))?.text, 'hi\n');
  assert.equal(await shared.file('/mine.txt'), null, 'and only there');
});
