// A program's files arrive on the drive however its process is started or continued: the desktop's two
// steppers and a real program on a real log.
import './helpers/public-sdk.ts';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { TestContext } from 'node:test';
import { createProcessCoprocessor } from '@chronolog/wasm-os/proc-coprocessor';
import type { ProcRecord } from '@chronolog/wasm-os/shapes';
import { importWasmOsModule } from '../../tools/cli/lib/wasm-os-runtime.ts';
import { processScheduler, processWake, wakeableHere } from '../../docs/tutorial/shared/helpers/process-scheduler.ts';
import type { ProcessWake } from '../../docs/tutorial/shared/helpers/process-scheduler.ts';
import { fake } from './helpers/fake.ts';
import { present } from './helpers/present.ts';

type WakeArgs = NonNullable<ProcessWake['args']>;

test('a window steps its long program alone, and the scheduler goes on when the window closes', { timeout: 30_000 }, async () => {
  const STEPS = 400;
  const CLOSED_AT = 200;
  const steps: { step: number; by: string }[] = [];
  let proc = fake<ProcRecord>({
    pid: 'p',
    incarnation: 1,
    step: 0,
    status: 'yielded',
    checkpointRoot: 'c0',
    pendingContinuation: { incarnation: 1, checkpointRoot: 'c0', stepId: 's0' },
  });
  const finished = Promise.withResolvers<null>();
  let shown = true;
  const take = async (by: string, args: WakeArgs) => {
    await null;
    assert.equal(args.fence?.consumedStepId, `s${proc.step}`, `a step of ${by} is the next one`);
    const step = proc.step + 1;
    steps.push({ step, by });
    proc = fake<ProcRecord>({
      ...proc,
      step,
      status: step === STEPS ? 'exited' : 'yielded',
      checkpointRoot: `c${step}`,
      pendingContinuation: step === STEPS ? null : { incarnation: 1, checkpointRoot: `c${step}`, stepId: `s${step}` },
    });
    if (step === CLOSED_AT) { shown = false; window.stop(); }
    if (step === STEPS) finished.resolve(null);
    schedule();
  };
  const clock = processScheduler({ dispatch: args => take('scheduler', args), onError: finished.reject });
  const schedule = () => clock.update(wakeableHere({ p: proc }, { shown: ['p'], stepped: shown ? ['p'] : [] }));
  const window = createProcessCoprocessor({
    pid: 'p',
    maxQuanta: Number.MAX_SAFE_INTEGER,
    getProc: () => proc,
    onError: finished.reject,
    async stepProc() {
      await take('window', present(processWake(proc, 0)?.args));
      return { stepped: true, yielded: proc.status === 'yielded', proc };
    },
  });
  schedule();
  window.start();
  await finished.promise;
  clock.close();
  assert.deepEqual(steps.map(s => s.step), Array.from({ length: STEPS }, (_, i) => i + 1), 'every step once');
  assert.deepEqual([...new Set(steps.slice(0, CLOSED_AT).map(s => s.by))], ['window']);
  assert.deepEqual([...new Set(steps.slice(CLOSED_AT).map(s => s.by))], ['scheduler']);
  const waiting: ProcRecord = { ...proc, status: 'waiting', nextDeadlineMs: 5 };
  assert.deepEqual(Object.keys(wakeableHere({ p: waiting }, { shown: ['p'], stepped: ['p'] })), ['p'], 'a deadline is still woken here');
});

const TTY = { cols: 80, rows: 24 };

/** A log with the desktop's OS and one real job program: awk, from the image. */
async function openDesktop(t: TestContext, program = 'awk') {
  const { createLog, createLogIdentity, LogApplicationSession, LogService } = await import('@chronolog/peer-session');
  const { MemoryBytesStore } = await import('@chronolog/peer-session/kernel');
  const { createOs, jobDescriptors } = await importWasmOsModule('os.mjs');
  const { putJobProgram } = await importWasmOsModule('jobs.mjs');
  const { readContinuationFile } = await importWasmOsModule('continuation-file.mjs');
  const { bindProcTree } = await importWasmOsModule('proc-tree.mjs');
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const identity = createLogIdentity();
  const genesis = await createLog(host, {
    creator: identity,
  });
  const app = await LogApplicationSession.open({
    genesis,
    host,
    identity,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    prefetch: false,
    derive: { policy: { mode: 'execute' } },
  });
  t.after(() => app.close());
  await app.sync();
  const image = join(import.meta.dirname, '../../node_modules/@chronolog/wasm-os-nixpkgs');
  const { file } = (JSON.parse(readFileSync(join(image, 'jobs.json'), 'utf8')) as { programs: Record<string, { file: string }> }).programs[program];
  const base = join(image, file.replace(/\.wasm$/u, ''));
  const descriptor = await putJobProgram(app.cas, readContinuationFile(JSON.parse(readFileSync(`${base}.json`, 'utf8')), new Uint8Array(readFileSync(`${base}.wasm`)), program));
  await createOs(app, { name: 'desktop', packages: {}, jobs: { [program]: descriptor } });
  const authority = app.session.authority as { latest(): { registers: { bindings: Map<string, { config: unknown }> } } };
  const { config } = present(authority.latest().registers.bindings.get('os/desktop'));
  await bindProcTree(app, { descriptors: jobDescriptors(config) });
  return app;
}

const reader = (log: { query(topic: string, input: object): Promise<unknown> }) => ({
  proc: async (pid: string): Promise<ProcRecord> => await log.query('procs', { query: 'get', arguments: { pid } }) as ProcRecord,
  file: async (path: string): Promise<{ text?: string; version?: number } | null> =>
    await log.query('vfs', { query: 'readRange', arguments: { path, encoding: 'utf8' } }).catch(() => null) as { text?: string; version?: number } | null,
});

const loop = (name: string, turns = 1_500_000): string[] => [
  'awk',
  `BEGIN { for (i = 0; i < ${turns}; i++) s += i; f = "/mnt/${name}.txt"; print "hi" > f; close(f); print "written"; for (i = 0; i < ${turns}; i++) s += i }`,
];

test('files a real program writes are there: at its start, after running for a while, private and shared', { timeout: 600_000 }, async t => {
  const { launchSharedTerminalJob } = await import('../../docs/tutorial/templates/desktop/terminal-launcher.ts');
  const { stepUpdate, submitPrivate } = await import('../../docs/tutorial/templates/desktop/process-submit.ts');
  const { terminalJobUpdates } = await import('../../docs/tutorial/shared/helpers/proc-operation.ts');
  const { createOsBridge } = await import('../../session/os-bridge.ts');
  const app = await openDesktop(t);
  const job = createOsBridge(app as unknown as Parameters<typeof createOsBridge>[0], { topic: 'os/desktop', procTopic: 'procs' }).job;
  const shared = reader(app);
  const start = (pid: string, argv: string[]) => launchSharedTerminalJob(fake({
    session: app,
    osTopic: 'os/desktop',
    processTreeTopic: () => 'procs',
    win: { id: pid, title: pid },
    pid,
    argv,
    cwd: '/mnt',
    tty: TTY,
    getGuests: () => null,
    roomProcessPermissions: () => ({}),
    terminalJobUpdates: (options: Parameters<typeof terminalJobUpdates>[0]) => terminalJobUpdates({ ...options, win: null }),
    jobFailure: (code: string) => new Error(code),
  }));

  await start('short', loop('short', 1));
  assert.equal((await shared.proc('short')).status, 'exited', 'it ended within its start');
  assert.equal((await shared.file('/short.txt'))?.text, 'hi\n');

  // Both steppers of a window submit the same step: one lands, with its files, and nothing is left for a later one
  await start('long', loop('long'));
  let turns = 0;
  for (let p = await shared.proc('long'); p.status === 'yielded'; p = await shared.proc('long')) {
    const step = [stepUpdate('procs', present(processWake(p, Date.now())?.args) as unknown as Parameters<typeof stepUpdate>[1])];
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

  const branch = await app.branch({ shared: false, follow: false });
  t.after(() => branch.close());
  const own = reader(branch as unknown as { query(topic: string, input: object): Promise<unknown> });
  const device = branch as unknown as Parameters<typeof submitPrivate>[0];
  await submitPrivate(device, fake(terminalJobUpdates({ topic: 'os/desktop', procTopic: 'procs', pid: 'mine', argv: loop('mine'), cwd: '/mnt', tty: TTY }) as unknown as Parameters<typeof submitPrivate>[1]));
  let steps = 0;
  for (let p = await own.proc('mine'); p.status === 'yielded'; p = await own.proc('mine'), steps++) {
    await submitPrivate(device, fake([stepUpdate('procs', present(processWake(p, Date.now())?.args) as unknown as Parameters<typeof stepUpdate>[1])]));
  }
  assert.ok(steps >= 2);
  assert.equal((await own.file('/mine.txt'))?.text, 'hi\n');
  assert.equal(await shared.file('/mine.txt'), null, 'and only there');
});

test('the scheduler’s steps grow with this device’s speed, and shrink when one writes too much', async () => {
  const settle = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
  const at = (step: number, fuelUsed: number, quantumFuel = 1_000_000_000) => fake<ProcRecord>({
    pid: 'p', incarnation: 1, step, fuelUsed: String(fuelUsed), status: 'yielded', checkpointRoot: `c${step}`, halt: fake<ProcRecord['halt']>({ quantumFuel }),
    pendingContinuation: { incarnation: 1, checkpointRoot: `c${step}`, stepId: `s${step}` },
  });
  let now = 0, wake: (() => void) | null = null, through = Promise.withResolvers<void>();
  const sizes: (number | undefined)[] = [];
  const clock = processScheduler({
    now: () => now,
    dispatch: args => { sizes.push(args.quantumFuel); return through.promise; },
    onError: assert.fail,
    set: run => { wake = run; return run; },
    clear: () => {},
  });
  const finish = async () => { through.resolve(); through = Promise.withResolvers<void>(); await settle(); };

  clock.update({ p: at(1, 0) });
  await settle();
  // The page shows the step before its write is through, as in a shared window
  now = 1000;
  clock.update({ p: at(2, 1_000_000_000) });
  await finish();
  // The write is through before the page shows the step, as in a private one
  now = 2000;
  await finish();
  clock.update({ p: at(3, 2_000_000_000) });
  await settle();
  assert.deepEqual(sizes, [undefined, undefined, 4_000_000_000], 'a slice that took a quarter of the time is four times as large');

  // What it writes is too much for one operation: again at once, with a quarter, and nothing is told
  through.reject(Object.assign(new Error('refused'), { code: 'vm:fuel_exhausted' }));
  through = Promise.withResolvers<void>();
  await settle();
  (wake as (() => void) | null)?.();
  await settle();
  assert.equal(sizes.at(-1), 1_000_000_000);
  clock.close();

  // A job with small slices of its own keeps them
  const small = processScheduler({ now: () => now, dispatch: args => { sizes.push(args.quantumFuel); }, onError: assert.fail });
  small.update({ p: at(1, 0, 6_000_000) });
  await settle();
  small.update({ p: at(2, 6_000_000, 6_000_000) });
  await settle();
  assert.deepEqual(sizes.slice(-2), [undefined, undefined]);
  small.close();
});
