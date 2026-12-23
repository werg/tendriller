import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { ensureWarmNotebookKernel } from '@chronolog/wasm-os/notebook-kernel';
import { stepOutputReader } from '@chronolog/wasm-os/run-output';
import { KERNEL_PROGRAM, kernelRequest, notebookKernels } from '../../docs/tutorial/templates/desktop/notebook-host.mjs';
import { EXPLORE_NOTEBOOK, EXPLORE_NOTEBOOK_PATH, EXPLORE_NOTEBOOK_TEXT } from '../../docs/tutorial/templates/desktop/notebook-seed.mjs';
import { fromIpynb } from '../../docs/tutorial/shared/helpers/ipynb-lens.mjs';
import { fake } from './helpers/fake.mjs';

/** @typedef {import('@chronolog/wasm-os/notebook-kernel').KernelName & { count: number, forkedFromTemplate?: boolean }} Kernel */
/**
 * What a notebook is answered. Each request op fills its own fields (notebook-host.mjs
 * `runRequest`); a test reads those of the op it sent.
 * @typedef {object} Answer
 * @property {string} decision
 * @property {boolean} requeued
 * @property {Kernel} kernel
 * @property {import('@chronolog/wasm-os/notebook-kernel').KernelReply} reply
 * @property {number} steps
 * @property {{ pid: string, request: string, at: number }} run
 * @property {{ state: string, label: string }} trust
 * @property {{ step: number, timeMs: number }} point
 * @property {string} skipped
 * @property {number} ended
 * @property {string} state
 * @property {string} label
 * @property {string} [signer]
 * @property {boolean} canContinue
 * @property {boolean} waitingForOtherOwner
 * @property {string | null} waiting
 * @property {{ by: string, cell: string | null, at: number, starting?: boolean, mine: boolean } | null} running
 */
/** @typedef {import('../../docs/tutorial/templates/desktop/notebook-host.mjs').PageSignals} PageSignals */
/** @typedef {Error & { code: string, reason?: string }} Refusal */
const kernels = (/** @type {Parameters<typeof notebookKernels>[0]} */ deps) =>
  /** @type {((win: import('../../docs/tutorial/templates/desktop/desktop-store.mjs').DesktopWindow, mode?: 'shared' | 'private') =>
    (raw: unknown, options?: { signal?: AbortSignal, progress?: import('../../docs/tutorial/templates/desktop/notebook-host.mjs').OnProgress }) => Promise<Answer>)
    & ReturnType<typeof notebookKernels>} */ (notebookKernels(deps));

// A process tree that answers each delivered request with a kernel reply frame.
// A cell whose source is `plot` displays a 12 KB PNG.
const PLOT = Buffer.alloc(12 * 1024, 7).toString('base64');
const digest = text => createHash('sha256').update(text).digest('hex');
const root = (pid, step) => 'cas:sha256-' + createHash('sha256').update(pid + '/' + step).digest('hex');
function fakeDesktop({ drive = false } = {}) {
  const procs = {};
  const blobs = /** @type {Map<string, string>} */ (new Map());
  const clock = { now: 1_000_000 };
  const log = { simulated: [], submitted: [] };
  const frame = body => '\x1echronolog-kernel/1 ' + JSON.stringify(body) + '\n';
  const kept = proc => proc.stepHistory.push({ step: proc.step, stepId: proc.step, checkpointRoot: proc.checkpointRoot, timeMs: clock.now, stdout: proc.stdout });
  // A stand-in for the digest of a reply (kernel-runs.mjs replyText; the Desktop's view computes the cell's)
  function apply(state, updates, opId = 'preview', operation = null) {
    const next = structuredClone(state);
    for (const { command, input: { arguments: args } } of updates) {
      if (command === 'spawn') {
        // The process tree keeps the boot profile, and marks a root tpl-* spawn (an administrator's) as a shared template.
        next[args.pid] = { pid: args.pid, descriptorRef: args.descriptorRef, argv: args.argv, env: args.env, cwd: args.cwd,
          ...(args.pid.startsWith('tpl-') && { sharedTemplate: true }), status: 'waiting', waitReason: 'stdin', step: 1, incarnation: 0, stepHistory: [],
          checkpointRoot: root(args.pid, 1), stdout: frame({ type: 'ready', implementation: 'python', python: '3.13', execution_count: 0 }) };
        kept(next[args.pid]);
      } else if (command === 'fork') {
        const from = next[args.pid];
        const at = from.stepHistory.find(entry => entry.step === args.fromStep && entry.checkpointRoot === args.fromCheckpointRoot);
        if (!at) throw Error('no such step');
        next[args.childPid] = { ...structuredClone(from), sharedTemplate: undefined, pid: args.childPid, step: at.step, checkpointRoot: at.checkpointRoot,
          stdout: at.stdout, count: at.count, stepHistory: [], parentPid: args.pid, ownerKey: desk.author };
        kept(next[args.childPid]);
      } else if (command === 'signal') {
        if (args.signal === 'SIGKILL') Object.assign(next[args.pid], { status: 'killed', waitReason: null, exitCode: 137 });
      } else if (command === 'step') {
        const proc = next[args.pid];
        if (proc && proc.status === 'yielded') {
          proc.step += 1;
          proc.status = 'waiting';
          proc.waitReason = 'stdin';
          proc.checkpointRoot = root(proc.pid, proc.step);
          kept(proc);
        }
      } else if (command === 'deliver') {
        const proc = next[args.pid];
        // The process tree's input position (Chronolog bc14fd9c): a deliver naming the input it follows lands only right after it
        if (args.inputAfter !== undefined && args.inputAfter !== (proc.lastInput ?? null)) throw Object.assign(Error('proc:input_moved'), { code: 'proc:input_moved' });
        proc.lastInput = opId;
        const request = JSON.parse(args.data);
        proc.count = (proc.count ?? 0) + 1;
        proc.step += 1;
        proc.checkpointRoot = root(proc.pid, proc.step);
        const outputs = request.source === 'big' ? [{ output_type: 'stream', name: 'stdout', text: 'x'.repeat(40_000) }] : request.source === 'plot'
          ? [{ output_type: 'display_data', data: { 'image/png': PLOT, 'text/plain': '<Figure 1>' }, metadata: {} }]
          : [{ output_type: 'stream', name: 'stdout', text: request.source + ' #' + proc.count + '\n' }];
        const printed = frame({ type: 'execute_reply', id: request.id, cell: request.cell, status: 'ok', execution_count: proc.count, outputs });
        // A step's text that is too long is kept as its end and a blob
        const long = printed.length > 32_768 && { stdoutDeltaBytes: printed.length, stdoutDeltaRef: 'cas:sha256-' + digest(printed) };
        if (long && opId !== 'preview') blobs.set(long.stdoutDeltaRef, printed);
        Object.assign(proc, { stdoutDeltaRef: undefined, stdoutDeltaBytes: undefined }, long);
        proc.stdoutDelta = printed.slice(-32_768);
        // The process tree's record of the run (kernel-runs.mjs): its fact, signer, source and reply
        proc.kernelRuns = [...(proc.kernelRuns ?? []), { id: request.id, cell: request.cell, source: digest(request.source),
          fact: digest(opId), author: desk.author, operation, at: clock.now,
          ...(long ? { replyRef: long.stdoutDeltaRef } : { reply: digest(JSON.stringify(outputs)), count: proc.count, status: 'ok' }) }];
        proc.stdout += proc.stdoutDelta;
        kept(proc);
        proc.stepHistory.at(-1).count = proc.count;
      }
    }
    return next;
  }
  const desk = {
    log, procs, blobs, clock, refuse: null, author: 'device-a', procsLast: null,
    deps: {
      now: () => clock.now,
      list: async () => structuredClone(procs),
      deviceKey: () => desk.author,
      programs: () => ({ [KERNEL_PROGRAM]: { descriptorRef: 'cas:sha256-' + 'a'.repeat(64), kind: 'program' } }),
      // `reads`: the topic's last write, which a run must not assume (it did until the kernel named its last input)
      async read(_mode, pid) { return { proc: structuredClone(procs[pid] ?? null), reads: { procs: desk.procsLast } }; },
      async simulate(_mode, submission) {
        log.simulated.push(submission);
        if (desk.refuse?.(submission)) return { outcomes: submission.updates.map(() => ({ outcome: 'rejected', reason: 'proc:signal_denied' })) };
        return { outcomes: submission.updates.map(() => ({ outcome: 'accepted' })),
          states: { procs: { procs: apply(procs, submission.updates), ...(drive && { driveOutput: { commands: [{}] } }) } } };
      },
      async submit(mode, updates, options) {
        // Another tab's write the log orders first, unseen here
        await desk.before?.();
        // A refused write (the process tree threw, or a topic moved under an assumption) is not in the log
        for (const { topic, lastOpId } of options.assumes ?? [])
          if (topic === 'procs' && lastOpId !== desk.procsLast) throw Object.assign(Error('ASSUMPTION_FAILED:procs'), { code: 'ASSUMPTION_FAILED' });
        const next = apply(procs, updates, 'op-' + (log.submitted.length + 1), options.operationId);
        log.submitted.push({ mode, updates, options });
        Object.assign(procs, next);
        desk.procsLast = 'op-' + log.submitted.length;
      },
    },
  };
  return desk;
}

test('kernel requests from the sandbox are checked field by field', () => {
  assert.deepEqual(kernelRequest({ op: 'execute', cell: 'c1', source: '1', extra: 'dropped' }),
    { op: 'execute', cell: 'c1', source: '1', intent: 'run', named: null });
  for (const bad of [null, { op: 'shell' }, { op: 'execute', cell: '../x', source: '' }, { op: 'execute', cell: 'c', source: 1 },
    { op: 'execute', cell: 'c', source: '', intent: 'always' }, { op: 'execute', cell: 'c', source: '', named: { pid: 1 } }])
    assert.throws(() => kernelRequest(bad), error => /** @type {Refusal} */ (error).code?.startsWith('kernel:'));
});

test('a run previews and signs one operation with the same id and time, placed right after its kernel\'s last input', async () => {
  const desk = fakeDesktop();
  const kernelFor = kernels(desk.deps);
  const run = kernelFor({ id: 'w1', kind: 'notebook' }, 'shared');
  const first = await run({ op: 'execute', cell: 'a', source: 'x = 1' }).catch(error => error);
  // spawn, then the run
  assert.equal(first.decision, 'spawn', first.message);
  assert.equal(first.reply.status, 'ok');
  const second = await run({ op: 'execute', cell: 'b', source: 'x', named: first.kernel });
  assert.equal(second.decision, 'run');
  assert.equal(second.kernel.count, 2);
  const last = desk.log.submitted.at(-1);
  const preview = desk.log.simulated.at(-1);
  assert.equal(desk.log.simulated.length,3);
  assert.deepEqual(preview.selectProcess,{topic:'procs',pid:second.kernel.pid});
  assert.equal(last.options.selectProcess,undefined);
  assert.equal(last.options.operationId, preview.operationId, 'the signed run is the previewed run');
  assert.equal(last.options.authorTimeMs, preview.authorTimeMs);
  assert.equal(last.options.attest, true);
  assert.equal(last.options.assumes, undefined, 'no topic-wide assumption');
  assert.equal(last.updates[0].command, 'deliver');
  assert.equal(last.updates[0].input.arguments.inputAfter, 'op-' + (desk.log.submitted.length - 1), 'right after the first run');
});

test('a run on a state another run replaced is refused; Run anyway takes the current kernel', async () => {
  const desk = fakeDesktop();
  const run = kernels(desk.deps)({ id: 'w1', kind: 'notebook' }, 'shared');
  const first = await run({ op: 'execute', cell: 'a', source: 'x = 1' });
  await run({ op: 'execute', cell: 'b', source: 'x = 2', named: first.kernel });
  const signed = desk.log.submitted.length;
  const stale = await run({ op: 'execute', cell: 'c', source: 'x', named: first.kernel }).then(() => null, error => error);
  assert.equal(stale?.code, 'kernel:stale');
  assert.equal(desk.log.submitted.length, signed, 'nothing is signed for a stale run');
  const anyway = await run({ op: 'execute', cell: 'c', source: 'x', named: first.kernel, intent: 'run-anyway' });
  assert.equal(anyway.requeued, true);
});

// A kernel run assumed the procs and vfs topics' last writes, so any other tab's terminal input,
// resize or file write between this tab's view and its write refused the run. It names its kernel's
// last input instead (Chronolog bc14fd9c, as typed input does since c06d21ca).
test('a run lands though another process got input or the drive changed meanwhile; another run on its kernel first makes it stale', async () => {
  const desk = fakeDesktop();
  const run = kernels(desk.deps)({ id: 'w1', kind: 'notebook' }, 'shared');
  const first = await run({ op: 'execute', cell: 'a', source: 'x = 1' });
  desk.procs.shell = { pid: 'shell', status: 'waiting', step: 1, stdout: '' };
  // Someone types into another terminal after this tab looked, and the log orders it first
  desk.before = async () => { desk.before = null; desk.procs.shell.lastInput = desk.procsLast = 'op-other'; desk.procs.shell.step += 1; };
  const second = await run({ op: 'execute', cell: 'b', source: 'x', named: first.kernel }).catch(error => error);
  assert.equal(second.decision, 'run', `the run lands though another process got input: ${second.message}`);
  assert.equal(second.kernel.count, 2, 'the run lands on its kernel');
  // Another tab's run on this kernel is ordered first: this one is refused, never run on a moved kernel
  const signed = desk.log.submitted.length;
  desk.before = async () => {
    desk.before = null;
    const k = desk.procs[second.kernel.pid];
    desk.procsLast = 'op-other-run';
    Object.assign(k, { lastInput: 'op-other-run', step: k.step + 1, checkpointRoot: root(k.pid, k.step + 1), count: k.count + 1 });
  };
  const moved = await run({ op: 'execute', cell: 'c', source: 'x', named: second.kernel }).then(() => null, error => error);
  assert.equal(moved?.code, 'kernel:stale', 'a run after another run on its kernel is stale');
  assert.equal(desk.log.submitted.length, signed, 'nothing of the stale run lands');
});

test('an interrupted run is not signed, and files a cell writes publish with it', async () => {
  const desk = fakeDesktop({ drive: true });
  const run = kernels(desk.deps)({ id: 'w1', kind: 'notebook' }, 'shared');
  const first = await run({ op: 'execute', cell: 'a', source: 'open("/mnt/shared/x", "w")' });
  assert.deepEqual(desk.log.submitted.at(-1).updates.map(update => update.command), ['deliver', 'applyFrom']);
  const stop = new AbortController();
  stop.abort();
  const signed = desk.log.submitted.length;
  const interrupted = await run({ op: 'execute', cell: 'b', source: 'x', named: first.kernel }, { signal: stop.signal }).then(() => null, error => error);
  assert.equal(interrupted?.code, 'kernel:interrupted');
  assert.equal(desk.log.submitted.length, signed);
});

test('Interrupt aborts the run this device prepares: its signal reaches the preview and the write, and an aborted write is an interrupt', async () => {
  const desk = fakeDesktop();
  const run = kernels(desk.deps)({ id: 'w1', kind: 'notebook' }, 'shared');
  const stop = new AbortController();
  const first = await run({ op: 'execute', cell: 'a', source: 'x' }, { signal: stop.signal });
  const cellPreviews = desk.log.simulated.filter(submission => submission.updates[0].command === 'deliver');
  const cellWrites = desk.log.submitted.filter(({ updates }) => updates[0].command === 'deliver');
  assert.ok(cellPreviews.length > 0 && cellPreviews.every(submission => submission.signal === stop.signal), 'the cell\'s preview gets the signal');
  assert.ok(cellWrites.length === 1 && cellWrites[0].options.signal === stop.signal, 'the cell\'s write gets the signal');
  // The user interrupts while the device prepares the write (a one-shot run on the run lane).
  const signed = desk.log.submitted.length;
  const submit = desk.deps.submit;
  desk.deps.submit = async (_mode, _updates, options) => { stop.abort(); throw options.signal.reason; };
  const interrupted = await kernels(desk.deps)({ id: 'w1', kind: 'notebook' }, 'shared')({ op: 'execute', cell: 'b', source: 'y', named: first.kernel }, { signal: stop.signal })
    .then(() => null, error => error);
  assert.equal(interrupted?.code, 'kernel:interrupted', 'an aborted write is an interrupt, not a failure');
  assert.equal(desk.log.submitted.length, signed);
  desk.deps.submit = submit;
});

test('a cold kernel start shows the bytes it downloads, with no total for a package, and stops listening when the reads are done', async () => {
  const desk = fakeDesktop();
  const listeners = new Set();
  const reports = [];
  let unsubscribed = 0, afterDone = null;
  desk.deps.onContentProgress = (_mode, listener) => { listeners.add(listener); return () => { unsubscribed++; listeners.delete(listener); }; };
  const emit = event => { for (const listener of [...listeners]) listener(event); };
  const simulate = desk.deps.simulate;
  desk.deps.simulate = async (mode, submission) => {
    if (submission.updates[0].command === 'spawn') {
      // The kernel's first step reads the Python image, a package tree: bytes, never a total.
      emit({ ref: 'cas:sha256-' + '1'.repeat(64), received: 4_000_000, done: false });
      emit({ ref: 'cas:sha256-' + '1'.repeat(64), received: 12_000_000, done: false });
      emit({ ref: 'cas:sha256-' + '1'.repeat(64), received: 12_400_000, done: true });
      afterDone = listeners.size;
    }
    return simulate(mode, submission);
  };
  const run = kernels(desk.deps)({ id: 'w1', kind: 'notebook' }, 'shared');
  const first = await run({ op: 'execute', cell: 'a', source: 'x' }, { progress: value => reports.push(value) });
  const downloads = reports.filter(value => value.download).map(value => value.download);
  assert.deepEqual(downloads.map(d => d.received), [4_000_000, 12_000_000], 'bytes so far, as the reads report them');
  assert.ok(downloads.every(d => d.total === null && d.fraction === null && !/ of /u.test(d.text)), 'a package has no total: no "of", no percent');
  assert.equal(downloads.at(-1).text, "Downloading · 12 MB so far");
  assert.equal(reports.at(-1).download, undefined, 'once the reads are done the cell shows no download');
  assert.equal(afterDone, 0, 'it stops listening when the reads are done, before the cell ends');
  assert.equal(unsubscribed, 1);
  // A warm run downloads nothing and leaves no listener behind.
  reports.length = 0;
  await run({ op: 'execute', cell: 'b', source: 'y', named: first.kernel }, { progress: value => reports.push(value) });
  assert.equal(reports.filter(value => value.download).length, 0);
  assert.equal(listeners.size, 0, 'the listener ends with the cell');
  assert.equal(unsubscribed, 2);
});

test('a run names who ran it and its signed operation, and a large plot is stored on the shared drive by sha256', async () => {
  const desk = fakeDesktop();
  const drive = new Map();
  const deps = { ...desk.deps, who: () => 'Ana',
    writeFiles: async (_mode, files) => { for (const file of files) drive.set(file.path, file.bytes); },
    readFile: async (_mode, path) => drive.get(path) ?? null };
  const run = kernels(deps)({ id: 'w1', kind: 'notebook' }, 'shared');
  const first = await run({ op: 'execute', cell: 'a', source: 'plot' });
  const signed = desk.log.submitted.at(-1).options;
  const request = JSON.parse(desk.log.submitted.at(-1).updates.at(-1).input.arguments.data).id;
  assert.deepEqual(first.run, { pid: first.kernel.pid, request, at: signed.authorTimeMs },
    'the cell names its run in the process tree, and nothing about who ran it');
  const sha = createHash('sha256').update(Buffer.from(PLOT, 'base64')).digest('hex');
  const ref = { path: `/shared/.notebook-outputs/${sha}.png`, sha256: sha, bytes: 12 * 1024 };
  assert.deepEqual(first.reply.outputs, [{ output_type: 'display_data', data: { 'text/plain': '<Figure 1>' }, metadata: { 'chronolog/files': { 'image/png': ref } } }]);
  assert.deepEqual([...drive.keys()], [ref.path]);
  assert.deepEqual(await run({ op: 'output', mime: 'image/png', ...ref }), { value: PLOT }, 'the cell reads its plot back');

  drive.set(ref.path, new Uint8Array(ref.bytes));
  const changed = await run({ op: 'output', mime: 'image/png', ...ref }).then(() => null, error => error);
  assert.equal(changed?.code, 'output:mismatch', 'a file that is not the plot is not shown');
  drive.delete(ref.path);
  assert.equal((await run({ op: 'output', mime: 'image/png', ...ref }).then(() => null, error => error))?.code, 'kernel:no_output');
  for (const bad of [{ ...ref, path: '/shared/../etc/passwd' }, { ...ref, path: '/mnt/x.png' }, { ...ref, mime: 'text/html' }])
    assert.throws(() => kernelRequest({ op: 'output', mime: 'image/png', ...bad }), error => /** @type {Refusal} */ (error).code === 'kernel:invalid_request');

  const local = kernels(deps)({ id: 'w2', kind: 'notebook', isLocal: true }, 'private');
  const privateRun = await local({ op: 'execute', cell: 'a', source: 'plot' }).catch(error => error);
  assert.equal(privateRun.reply?.outputs?.[0]?.data?.['image/png'], PLOT, 'a private window keeps its plots in its notebook');
  const named = { op: 'trust', pid: first.kernel.pid, request };
  assert.deepEqual(await run(named), { state: 'ran-here', label: 'Ran here' }, 'this tab signed it');
  assert.equal((await run({ ...named, request: 'someone-else' })).label, 'No signed run found');
});

test('as of a time runs the cell on a fork of the kernel from then, and the present kernel stays as it is', async () => {
  const desk = fakeDesktop();
  const run = kernels(desk.deps)({ id: 'w1', kind: 'notebook' }, 'shared');
  let kernel = (await run({ op: 'execute', cell: 'a', source: 'x' })).kernel;
  desk.clock.now += 60_000;
  kernel = (await run({ op: 'execute', cell: 'a', source: 'x', named: kernel })).kernel;
  desk.clock.now += 10 * 60_000;
  kernel = (await run({ op: 'execute', cell: 'a', source: 'x', named: kernel })).kernel;
  const present = structuredClone(desk.procs[kernel.pid]);

  const then = await run({ op: 'execute-as-of', cell: 'a', source: 'x', named: kernel, minutesAgo: 5 });
  assert.equal(then.point.step, 3, 'the last state between cells at least 5 minutes old');
  assert.deepEqual(then.reply.outputs, [{ output_type: 'stream', name: 'stdout', text: 'x #3\n' }]);
  assert.equal(then.kernel.window, 'asof-w1');
  assert.notEqual(then.kernel.pid, kernel.pid);
  assert.deepEqual(desk.log.submitted.at(-1).updates.map(update => update.command), ['fork', 'deliver']);
  assert.equal(desk.log.submitted.at(-1).updates[0].input.arguments.fromStep, 3);
  assert.deepEqual(desk.procs[kernel.pid], present, 'the present kernel is not touched');
  assert.equal(then.run, undefined, 'a comparison is not a run of the notebook');

  const signed = desk.log.submitted.length;
  const early = await run({ op: 'execute-as-of', cell: 'a', source: 'x', named: kernel, minutesAgo: 60 }).then(() => null, error => error);
  assert.equal(early?.code, 'kernel:no_point');
  assert.match(early.message, /kept no state from that long ago; its earliest kept state is from /);
  assert.equal(desk.log.submitted.length, signed, 'nothing is forked or signed');
  for (const bad of [{ minutesAgo: 0 }, { minutesAgo: 'x' }, { minutesAgo: 5, named: null }])
    assert.throws(() => kernelRequest({ op: 'execute-as-of', cell: 'a', source: 'x', named: kernel, ...bad }), error => /** @type {Refusal} */ (error).code === 'kernel:invalid_request');
});

test('a comparison\'s kernel fork ends when it closes, when the cell is compared again and when the window closes', async () => {
  const desk = fakeDesktop();
  const kernelFor = kernels(desk.deps);
  const run = kernelFor({ id: 'w1', kind: 'notebook' }, 'shared');
  let kernel = (await run({ op: 'execute', cell: 'a', source: 'x' })).kernel;
  desk.clock.now += 10 * 60_000;
  kernel = (await run({ op: 'execute', cell: 'b', source: 'y', named: kernel })).kernel;
  const running = () => Object.values(desk.procs).filter(proc => proc.status !== 'killed').map(proc => proc.pid).sort();

  const first = await run({ op: 'execute-as-of', cell: 'a', source: 'x', named: kernel, minutesAgo: 5 });
  assert.deepEqual(running(), [first.kernel.pid, kernel.pid].sort());
  assert.deepEqual(await run({ op: 'end-as-of', cell: 'a' }), { ended: true });
  assert.equal(desk.procs[first.kernel.pid].status, 'killed', 'a real end of the process, signed like any operation');
  assert.deepEqual(desk.log.submitted.at(-1).updates.map(update => [update.command, update.input.arguments]),
    [['signal', { pid: first.kernel.pid, signal: 'SIGKILL' }]]);
  assert.deepEqual(running(), [kernel.pid], 'the present kernel runs on');
  assert.deepEqual(await run({ op: 'end-as-of', cell: 'a' }), { ended: false }, 'closing it again ends nothing');

  // Reopening forks again; comparing the cell once more replaces that fork.
  const second = await run({ op: 'execute-as-of', cell: 'a', source: 'x', named: kernel, minutesAgo: 5 });
  const third = await run({ op: 'execute-as-of', cell: 'a', source: 'x', named: kernel, minutesAgo: 5 });
  assert.notEqual(second.kernel.pid, first.kernel.pid);
  assert.equal(desk.procs[second.kernel.pid].status, 'killed');
  const other = await run({ op: 'execute-as-of', cell: 'b', source: 'y', named: kernel, minutesAgo: 5 });
  assert.deepEqual(running(), [kernel.pid, third.kernel.pid, other.kernel.pid].sort());

  // A refused end commits nothing and keeps the comparison, so closing the window ends it later.
  desk.refuse = submission => submission.updates.some(update => update.command === 'signal');
  const refused = await run({ op: 'end-as-of', cell: 'b' }).then(() => null, error => error);
  assert.equal(refused?.code, 'kernel:refused');
  assert.equal(desk.procs[other.kernel.pid].status, 'waiting');
  desk.refuse = null;
  assert.deepEqual(await kernelFor({ id: 'w1', kind: 'notebook' }, 'shared')({ op: 'end-comparisons' }), { ended: 2 });
  assert.deepEqual(running(), [kernel.pid], 'closing the window ends every comparison it made');
  assert.deepEqual(await run({ op: 'end-comparisons' }), { ended: 0 });
  assert.throws(() => kernelRequest({ op: 'end-as-of', cell: '../a' }), error => /** @type {Refusal} */ (error).code === 'kernel:invalid_request');
});

test('opening a notebook ends the comparison forks this device left running, and nothing else', async () => {
  const desk = fakeDesktop();
  const before = kernels(desk.deps)({ id: 'w1', kind: 'notebook' }, 'shared');
  let kernel = (await before({ op: 'execute', cell: 'a', source: 'x' })).kernel;
  desk.clock.now += 10 * 60_000;
  kernel = (await before({ op: 'execute', cell: 'b', source: 'y', named: kernel })).kernel;
  const left = await before({ op: 'execute-as-of', cell: 'a', source: 'x', named: kernel, minutesAgo: 5 });
  desk.author = 'device-b';
  const peers = await kernels(desk.deps)({ id: 'w1', kind: 'notebook' }, 'shared')({ op: 'execute-as-of', cell: 'a', source: 'x', named: kernel, minutesAgo: 5 });
  desk.author = 'device-a';
  // A process in the namespace that is no fork, and the window's own kernel restored by a fork.
  desk.procs['nb-asof-w1-spawned'] = { pid: 'nb-asof-w1-spawned', status: 'waiting', ownerKey: 'device-a', stepHistory: [] };
  const earlier = desk.procs[kernel.pid].stepHistory.find(entry => entry.step === 2);
  const restored = (await before({ op: 'execute', cell: 'b', source: 'y', named: { ...kernel, step: 2, checkpointRoot: earlier.checkpointRoot },
    intent: 'restore' })).kernel;
  assert.ok(desk.procs[restored.pid].parentPid, 'the restored kernel is a fork by this device too');

  // The tab reloads: a new host, with one comparison opened before the sweep reaches it.
  const after = kernels(desk.deps)({ id: 'w1', kind: 'notebook' }, 'shared');
  const open = await after({ op: 'execute-as-of', cell: 'b', source: 'y', named: kernel, minutesAgo: 5 });
  const signed = desk.log.submitted.length;
  assert.deepEqual(await after({ op: 'sweep-comparisons' }), { ended: 1 });
  assert.deepEqual(desk.log.submitted.slice(signed).map(entry => entry.updates.map(update => [update.command, update.input.arguments])),
    [[['signal', { pid: left.kernel.pid, signal: 'SIGKILL' }]]]);
  assert.equal(desk.procs[left.kernel.pid].status, 'killed');
  assert.equal(desk.procs[peers.kernel.pid].status, 'waiting', "another device's comparison is its own");
  assert.equal(desk.procs['nb-asof-w1-spawned'].status, 'waiting', 'a pid in the namespace is not enough');
  assert.equal(desk.procs[restored.pid].status, 'waiting', "the window's kernel is not a comparison");
  assert.equal(desk.procs[open.kernel.pid].status, 'waiting', 'an open comparison is kept');
  assert.deepEqual(await after({ op: 'sweep-comparisons' }), { ended: 0 });
});

test('a Desktop without the kernel program says so', async () => {
  const desk = fakeDesktop();
  const run = kernels({ ...desk.deps, programs: () => ({}) })({ id: 'w1', kind: 'notebook' }, 'shared');
  const error = await run({ op: 'execute', cell: 'a', source: '1' }).then(() => null, error => error);
  assert.equal(error?.code, 'kernel:no_program');
  assert.equal(desk.log.simulated.length, 0);
});

test('the seeded notebook is a valid nbformat 4.5 file whose cells keep their ids', () => {
  assert.equal(EXPLORE_NOTEBOOK_PATH, '/shared/demo/explore.ipynb');
  const doc = fromIpynb(EXPLORE_NOTEBOOK_TEXT);
  assert.deepEqual(doc.cells.map(cell => cell.id), EXPLORE_NOTEBOOK.cells.map(cell => cell.id));
  const sources = doc.cells.map(cell => cell.source).join('\n');
  assert.match(sources, /\/mnt\/shared\/sales\.csv/);
  assert.match(sources, /random\.Random\(seed\)/);
  assert.match(sources, /except ImportError/);
  assert.match(sources, /Fork/);
});

test('status and continue support peer inspection of yielded kernels and cross-owner HTTP waits', async () => {
  assert.deepEqual(kernelRequest({ op: 'status', pid: 'nb-w1-1' }), { op: 'status', pid: 'nb-w1-1' });
  assert.deepEqual(kernelRequest({ op: 'continue', pid: 'nb-w1-1', maxQuanta: 4 }), { op: 'continue', pid: 'nb-w1-1', maxQuanta: 4 });
  assert.throws(() => kernelRequest({ op: 'status', pid: '../bad' }), error => /** @type {Refusal} */ (error).code === 'kernel:invalid_request');
  assert.throws(() => kernelRequest({ op: 'continue', pid: 'nb-w1-1', maxQuanta: 99 }), error => /** @type {Refusal} */ (error).code === 'kernel:invalid_request');
  assert.throws(() => kernelRequest({ op: 'execute', cell: 'c1', source: '1', maxQuanta: 0 }), error => /** @type {Refusal} */ (error).code === 'kernel:invalid_request');

  const desk = fakeDesktop();
  // Support `step` in the fake process tree for cooperative continuation
  const origSim = desk.deps.simulate;
  const origSub = desk.deps.submit;
  const stepApply = updates => {
    for (const u of updates) {
      if (u.command === 'step') {
        const p = desk.procs[u.input.arguments.pid];
        if (p && p.status === 'yielded') {
          p.step += 1;
          p.status = 'waiting';
          p.waitReason = 'stdin';
          p.checkpointRoot = root(p.pid, p.step);
        }
      }
    }
  };
  // A partial fake: a preview of these writes answers fewer fields than `fakeDesktop`'s own
  desk.deps.simulate = fake(async (mode, sub) => {
    if (sub.updates.some(u => u.command === 'step')) {
      const copy = structuredClone(desk.procs);
      for (const u of sub.updates) {
        if (u.command === 'step' && copy[u.input.arguments.pid]) {
          copy[u.input.arguments.pid].step += 1;
          copy[u.input.arguments.pid].status = 'waiting';
          copy[u.input.arguments.pid].waitReason = 'stdin';
          copy[u.input.arguments.pid].checkpointRoot = root(u.input.arguments.pid, copy[u.input.arguments.pid].step);
        }
      }
      return { outcomes: sub.updates.map(() => ({ outcome: 'accepted' })), states: { procs: { procs: copy } } };
    }
    return origSim(mode, sub);
  });
  desk.deps.submit = async (mode, updates, options) => {
    if (updates.some(u => u.command === 'step')) {
      stepApply(updates);
      desk.log.submitted.push({ mode, updates, options });
      return;
    }
    return origSub(mode, updates, options);
  };

  const host = kernels(desk.deps);
  const peerA = host({ id: 'w1', kind: 'notebook' }, 'shared');
  const first = await peerA({ op: 'execute', cell: 'c1', source: 'x = 1' });
  const pid = first.kernel.pid;
  desk.procs[pid].ownerKey = 'device-a';

  // Simulate Peer A's kernel waiting on an HTTP fetch: Peer B sees waitingForOtherOwner = true
  desk.procs[pid].status = 'waiting';
  desk.procs[pid].waitReason = 'http:r1';
  desk.procs[pid].stdout += '\x1echronolog-kernel/1 ' + JSON.stringify({ type: 'progress', id: 'r1', event: 'fetch', url: 'https://pypi.org/simple/numpy-2.0.whl' }) + '\n';
  desk.author = 'device-b';
  const peerB = host({ id: 'w1', kind: 'notebook' }, 'shared');
  const httpStatus = await peerB({ op: 'status', pid });
  assert.equal(httpStatus.state, 'waiting_http');
  assert.equal(httpStatus.waitingForOtherOwner, true);
  assert.equal(httpStatus.waiting, 'numpy-2.0.whl');

  // Simulate Peer A's kernel yielded mid-computation: Peer B sees canContinue = true and cooperatively steps it
  desk.procs[pid].status = 'yielded';
  desk.procs[pid].waitReason = 'quantum';
  // A scheduler yield is still pending. Only a full quantum can be resumed here.
  assert.equal((await peerB({ op: 'status', pid })).canContinue, false);
  desk.procs[pid].halt = { quantumFuel: 100 };
  desk.procs[pid].fuelUsed = 100;
  const yStatus = await peerB({ op: 'status', pid });
  assert.equal(yStatus.state, 'yielded');
  assert.equal(yStatus.canContinue, true);
  const continued = await peerB({ op: 'continue', pid, maxQuanta: 4 });
  assert.equal(continued.steps, 1);
  assert.equal(desk.procs[pid].status, 'waiting');
});

test('provisional signals broadcast in-flight cell execution across peers immediately', async () => {
  const desk = fakeDesktop();
  const listeners = new Map();
  // Partial fakes: the three members the host uses, with no delivery receipts
  const makeSignals = () => /** @type {typeof fake<PageSignals>} */ (fake)({
    available: true,
    async send(topic, payload) {
      for (const fn of listeners.get(topic) ?? []) fn({ payload });
      return {};
    },
    subscribe({ topics, signal }) {
      const queue = [];
      let wake = null;
      const push = frame => { queue.push(frame); wake?.(); wake = null; };
      for (const t of topics) {
        if (!listeners.has(t)) listeners.set(t, new Set());
        listeners.get(t).add(push);
      }
      signal?.addEventListener('abort', () => {
        for (const t of topics) listeners.get(t).delete(push);
        wake?.();
      }, { once: true });
      return {
        async *[Symbol.asyncIterator]() {
          while (!signal?.aborted) {
            if (queue.length) yield queue.shift();
            else await new Promise(r => { wake = r; });
          }
        },
      };
    },
  });
  const signals = makeSignals();
  let root = 'kernel-root';
  const rootPidFor = () => root;
  const peerA = kernels({ ...desk.deps, who: () => 'Ada', rootPidFor, signals })({ id: 'w1', kind: 'notebook' }, 'shared');
  const hostB = kernels({ ...desk.deps, who: () => 'Bo', rootPidFor, signals });
  const peerB = hostB({ id: 'w1', kind: 'notebook' }, 'shared');
  const first = await peerA({ op: 'execute', cell: 'c1', source: 'x = 1' });
  const pid = first.kernel.pid;
  const leave = hostB.subscribeStatus('shared', pid, () => {});
  const leaveSecond = hostB.subscribeStatus('shared', pid, () => {});
  assert.equal((await peerB({ op: 'status', pid })).running, null);
  // Pause Peer A mid-execution so Peer B observes live running status via signal
  let release;
  const paused = new Promise(r => { release = r; });
  desk.before = async () => { await paused; };
  const runningPromise = peerA({ op: 'execute', cell: 'c2', source: 'x = 2', named: first.kernel });
  await new Promise(r => setTimeout(r, 20));
  const midStatus = await peerB({ op: 'status', pid });
  assert.deepEqual({ by: midStatus.running?.by, cell: midStatus.running?.cell }, { by: 'Ada', cell: 'c2' });
  const privateView = hostB({ id: 'private', kind: 'notebook' }, 'private');
  assert.equal((await privateView({ op: 'status', pid })).running, null);
  release();
  await runningPromise;
  await new Promise(r => setTimeout(r, 20));
  assert.equal((await peerB({ op: 'status', pid })).running, null);
  const channel = listeners.get('proc-tree/kernel-root');
  assert.equal(channel.size, 1);
  leave();
  assert.equal(channel.size, 1);
  root = 'restored-root';
  hostB.notifyProcessChange(pid);
  assert.equal(channel.size, 0, 'a restored process binding releases the provisional group');
  const restored = listeners.get('proc-tree/restored-root');
  assert.equal(restored.size, 1);
  leaveSecond();
  assert.equal(restored.size, 0);
  assert.equal(channel.size, 0);
  await peerB({ op: 'status', pid });
  assert.equal(channel.size, 0, 'a one-off status read must not leave a subscription behind');
});

test('notebookKernels pushes live kernel-status with streams and auto-coprocesses yielded shared kernels', async () => {
  const desk = fakeDesktop();
  const host = kernels({ ...desk.deps, who: () => 'Ada', autoCoprocess: true });
  const winRun = host({ id: 'w1', kind: 'notebook' }, 'shared');

  // kernelRequest accepts stream: true on execute requests
  const parsed = /** @type {{ stream?: boolean }} */ (kernelRequest({ op: 'execute', cell: 'c1', source: 'print(1)', stream: true }));
  assert.equal(parsed.stream, true);

  // Spawn a kernel, then put it into yielded state with incremental stream progress frames
  const first = await winRun({ op: 'execute', cell: 'c1', source: 'x = 1' });
  const pid = first.kernel.pid;
  const mark = '\x1echronolog-kernel/1 ';
  const streamFrame = mark + JSON.stringify({ type: 'progress', id: 'req-s', cell: 'c2', event: 'stream', name: 'stdout', text: 'step 1...\n' }) + '\n';
  const cur = desk.procs[pid];
  desk.procs[pid] = { ...cur, status: 'yielded', step: cur.step + 1, stdout: cur.stdout + streamFrame };

  // Subscribing pushes live status with extracted streams AND auto-coprocesses the yielded kernel
  const pushed = [];
  const unsub = host.subscribeStatus('shared', pid, status => pushed.push(status));
  await new Promise(r => setTimeout(r, 40));
  unsub();

  assert.ok(pushed.length >= 1, 'subscribeStatus pushes live kernel status immediately');
  assert.ok(pushed.some(s => s.activeCell === 'c2' && s.streams?.[0]?.text === 'step 1...\n'),
    'live status surfaces streamed cell stdout before completion');
  // Auto-coprocessor stepped the yielded kernel back to waiting/idle
  assert.equal(desk.procs[pid].status, 'waiting', 'auto-coprocessor stepped yielded shared kernel cleanly');
});

test('a shared kernel whose next step always fails is stepped once, however often the page updates', async () => {
  const desk = fakeDesktop(), submit = desk.deps.submit;
  let steps = 0;
  const host = kernels({ ...desk.deps, autoCoprocess: true, submit: async (/** @type {Parameters<typeof submit>} */ ...args) => {
    if (args[1].some(update => update.command === 'step')) {
      steps++;
      throw Object.assign(Error('proc:wasi:output_too_large'), { outcome: 'rejected' });
    }
    return submit(...args);
  } });
  const { kernel: { pid } } = await host({ id: 'w1', kind: 'notebook' }, 'shared')({ op: 'execute', cell: 'c1', source: 'x = 1' });
  desk.procs[pid] = { ...desk.procs[pid], status: 'yielded', step: desk.procs[pid].step + 1 };
  const leave = host.subscribeStatus('shared', pid, () => {});
  for (let i = 0; i < 4; i++) { await new Promise(r => setTimeout(r, 15)); host.notifyProcessChange(pid); }
  await new Promise(r => setTimeout(r, 15));
  assert.equal(steps, 1);
  desk.procs[pid] = { ...desk.procs[pid], step: desk.procs[pid].step + 1 };
  host.notifyProcessChange(pid);
  await new Promise(r => setTimeout(r, 15));
  assert.equal(steps, 2, 'its next state is stepped');
  leave();
});

test('notebookKernels warmTemplate boots once with write-protected permissions and O(1) forks for subsequent notebooks', async () => {
  const desk = fakeDesktop();
  const host = kernels({ ...desk.deps, who: () => 'Ada' });

  // Pre-warm the shared python-kernel template once
  const warmed = await host.warmTemplate('shared');
  assert.equal(warmed.reused, false);
  const spawnsAfterWarm = desk.log.submitted.filter(s => s.updates.some(u => u.command === 'spawn')).length;
  assert.equal(spawnsAfterWarm, 1);

  // Calling warmTemplate again is O(1) idempotent
  const warmed2 = await host.warmTemplate('shared');
  assert.equal(warmed2.reused, true);
  assert.equal(warmed2.pid, warmed.pid);

  // Launching two different notebook windows automatically O(1) forks from the template with ZERO extra spawns
  const win1 = host({ id: 'nb-a', kind: 'notebook' }, 'shared');
  const win2 = host({ id: 'nb-b', kind: 'notebook' }, 'shared');
  const r1 = await win1({ op: 'execute', cell: 'c1', source: '1+1' });
  const r2 = await win2({ op: 'execute', cell: 'c1', source: '2+2' });
  assert.equal(r1.decision, 'fork', 'first notebook O(1) forks the pre-warmed template');
  assert.equal(r2.decision, 'fork', 'second notebook O(1) forks the same pre-warmed template');
  assert.notEqual(r1.kernel.pid, r2.kernel.pid);
  const sdk = await import('@chronolog/wasm-os/notebook-kernel');
  if (sdk.isCleanKernelTemplate) {
    const requests = desk.log.submitted.flatMap(s=>s.updates.filter(u=>u.command==='deliver')
      .map(u=>JSON.parse(u.input.arguments.data)));
    assert.ok(requests[0].reseed, 'native template fork must reseed the first request');
    assert.notEqual(requests[0].reseed, requests[1].reseed);
  }
  const totalSpawns = desk.log.submitted.filter(s => s.updates.some(u => u.command === 'spawn')).length;
  assert.equal(totalSpawns, 1, 'zero extra cold spawns across all notebook windows');
});

test('concurrent notebook opens share a single warm-up and only the fork receives interactive permissions', async () => {
  const desk = fakeDesktop();
  const permissions = { compute: 'writers', deliver: 'anyone', signal: 'owner', fork: 'anyone' };
  const host = kernels({ ...desk.deps, permissions: async () => permissions });
  const [a,b] = await Promise.all([host.warmTemplate(),host.warmTemplate()]);
  assert.equal(a.pid,b.pid);
  assert.equal(desk.log.submitted.length,1);
  assert.equal(desk.log.submitted[0].updates[0].input.arguments.permissions.deliver,'admins');
  const result = await host({id:'nb-launch',kind:'notebook'},'shared')({op:'execute',cell:'c1',source:'1+1'});
  const fork = desk.log.submitted.find(s => s.updates[0].command==='fork');
  assert.deepEqual(fork.updates.map(u=>u.command),['fork','setPermissions','deliver']);
  assert.deepEqual(fork.updates[1].input.arguments,{pid:result.kernel.pid,permissions});
  desk.procs[a.pid].inbox = [{kind:'stdin',data:'pending'}];
  assert.equal((await host.warmTemplate()).skipped,'dirty');
});

test('a member the process tree refuses a template seed to warms nothing and runs the notebook on a cold kernel', async () => {
  const desk = fakeDesktop();
  // The process tree boots a shared tpl-* template only for an administrator.
  desk.deps.simulate = (simulate => async (mode, submission) => {
    if (submission.updates.some(u => u.command === 'spawn' && u.input.arguments.pid.startsWith('tpl-'))) {
      desk.log.simulated.push(submission);
      return { outcomes: submission.updates.map(() => ({ outcome: 'rejected', reason: 'proc:template_admin_required' })) };
    }
    return simulate(mode, submission);
  })(desk.deps.simulate);
  const host = kernels({ ...desk.deps });
  const warmed = await host.warmTemplate('private');
  assert.equal(warmed.skipped, 'admin_required', 'a refused seed is a skipped warm-up, not an error');
  assert.equal(warmed.reused, false);
  assert.equal(desk.log.submitted.length, 0, 'a refused seed commits nothing');
  const viaRequest = await host({ id: 'nb-member', kind: 'notebook' }, 'private')({ op: 'warm-template' });
  assert.equal(viaRequest.skipped, 'admin_required', 'the notebook\'s own warm-up request does not throw either');
  const result = await host({ id: 'nb-member', kind: 'notebook' }, 'shared')({ op: 'execute', cell: 'c1', source: '1+1' });
  assert.equal(result.decision, 'spawn', 'the run launches its kernel cold');
  assert.equal(result.reply.status, 'ok');
  assert.equal(desk.log.submitted[0].updates[0].command, 'spawn');
  assert.ok(!desk.log.submitted[0].updates[0].input.arguments.pid.startsWith('tpl-'), 'the cold kernel is the window\'s own, not a template');
  assert.ok(!desk.log.submitted.some(s => s.updates.some(u => u.command === 'fork')), 'nothing forks a template that does not exist');
});

test('clicking Run while warmTemplate is still booting awaits the warm-up instead of double-spawning CPython', async () => {
  const desk = fakeDesktop();
  let releaseWarm;
  const origSimulate = desk.deps.simulate;
  let heldFirstSpawn = false;
  desk.deps.simulate = async (mode, req) => {
    if (!heldFirstSpawn && req.updates.some(u => u.command === 'spawn')) {
      heldFirstSpawn = true;
      await new Promise(resolve => { releaseWarm = resolve; });
    }
    return origSimulate(mode, req);
  };
  const host = kernels({ ...desk.deps });
  const warmPromise = host.warmTemplate('shared');
  // Wait a microtask so warmTemplate enters simulate(spawn)
  await new Promise(r => setTimeout(r, 10));
  const seenProgress = [];
  const runPromise = host({ id: 'nb-race', kind: 'notebook' }, 'shared')(
    { op: 'execute', cell: 'c1', source: '6*7' },
    { progress: p => seenProgress.push(p) },
  );
  await new Promise(r => setTimeout(r, 10));
  assert.ok(seenProgress.some(p => p?.stage === 'warming'), 'reports warming progress immediately');
  releaseWarm();
  await warmPromise;
  const result = await runPromise;
  assert.equal(result.decision, 'fork', 'execute O(1) forks the awaited template instead of double-spawning');
  const totalSpawns = desk.log.submitted.filter(s => s.updates.some(u => u.command === 'spawn')).length;
  assert.equal(totalSpawns, 1, 'exactly one CPython spawn occurred');
});

test('a proc:wasi:run_failed refusal surfaces plain words while preserving the original code', async () => {
  const desk = fakeDesktop();
  desk.deps.simulate = async () => ({ outcomes: [{ outcome: 'rejected', reason: 'proc:wasi:run_failed' }] });
  const host = kernels({ ...desk.deps });
  await assert.rejects(
    host({ id: 'nb-fail', kind: 'notebook' }, 'shared')({ op: 'execute', cell: 'c1', source: '1+1' }),
    error => {
      const err = /** @type {Refusal} */ (error);
      return err.code === 'kernel:refused' && err.reason === 'proc:wasi:run_failed' &&
        /program stopped/u.test(err.message) && err.message.includes('proc:wasi:run_failed');
    },
  );
});

test('ensureWarmNotebookKernel pre-boots tpl-python-kernel once and reuses it on repeat calls', async () => {
  const descriptorRef = 'cas:sha256-' + 'b'.repeat(64);
  const procs = {};
  let spawns = 0;
  const fakeApp = {
    async query(topic, q) {
      if (topic === 'wm') return { apps: { [KERNEL_PROGRAM]: { descriptorRef } } };
      if (topic === 'proc-tree/' + q.arguments.pid && q?.query === 'get') return procs[q.arguments.pid] ?? null;
      return null;
    },
    async submit({ updates }) {
      for (const u of updates) {
        if (u.topic === 'proc-tree/' + u.input.arguments.pid && u.command === 'spawn') {
          spawns += 1;
          const a = u.input.arguments;
          procs[a.pid] = {
            pid: a.pid, descriptorRef: a.descriptorRef, status: 'waiting', waitReason: 'stdin',
            sharedTemplate: a.pid.startsWith('tpl-'), argv: a.argv, env: a.env, cwd: a.cwd, permissions: a.permissions,
            step: 1, checkpointRoot: 'cas:sha256-' + '1'.repeat(64),
            stdout: '\x1echronolog-kernel/1 ' + JSON.stringify({ type: 'ready', implementation: 'python', python: '3.13' }) + '\n',
          };
        }
      }
      return { materialized: async () => ({ outcome: 'accepted' }) };
    },
  };
  const os = /** @type {import('@chronolog/wasm-os/shapes').OsApp} partial fake */ (/** @type {unknown} */ (fakeApp));
  const first = await ensureWarmNotebookKernel(os);
  assert.equal(first.reused, false);
  assert.equal(first.ready, true);
  assert.equal(spawns, 1);
  const second = await ensureWarmNotebookKernel(os);
  assert.equal(second.reused, true);
  assert.equal(second.pid, first.pid);
  assert.equal(spawns, 1, 'repeat pre-warm must not spawn a second template');
});

test('a refused delivery inside an atomic template fork commits nothing and never retries cold spawn', async () => {
  const desk = fakeDesktop();
  const simulate = desk.deps.simulate;
  const host = kernels({ ...desk.deps, simulate: async (mode, submission) => {
    if (submission.updates.some(u => u.command === 'deliver')) {
      return {
        outcomes: submission.updates.map(u => u.command === 'deliver'
          ? { outcome: 'rejected', reason: 'proc:compute_denied' }
          : { outcome: 'rejected', reason: 'ATOMIC_FACT_ROLLED_BACK' }),
      };
    }
    return simulate(mode, submission);
  } });
  await host.warmTemplate('shared');
  const win = host({ id: 'nb-retry', kind: 'notebook' }, 'shared');
  await assert.rejects(win({ op: 'execute', cell: 'c1', source: '1' }), { code: 'kernel:refused' });
  assert.deepEqual(desk.log.submitted.map(s => s.updates[0].command), ['spawn']);
});

test('private mode O(1) forks an inherited warm template atomically in one commit without redundant readback', async () => {
  const desk = fakeDesktop();
  const host = kernels(desk.deps);
  // Seed a clean warm template (as inherited read-only from the shared domain in a private branch).
  await host.warmTemplate('shared');
  const readsBefore = [];
  const origRead = desk.deps.read;
  const privateHost = kernels({
    ...desk.deps,
    read: async (mode, pid) => { readsBefore.push({ mode, pid }); return origRead(mode, pid); },
  });
  const win = privateHost({ id: 'nb-priv', kind: 'notebook', isLocal: true }, 'private');
  const first = await win({ op: 'execute', cell: 'c1', source: '40+2' });
  assert.equal(first.decision, 'fork');
  assert.equal(first.reply.outputs[0].text, '40+2 #1\n');
  const privSubmits = desk.log.submitted.filter(s => s.mode === 'private');
  assert.equal(privSubmits.length, 1, 'private first cell commits fork+setPermissions+deliver in 1 atomic op');
  assert.deepEqual(privSubmits[0].updates.map(u => u.command), ['fork', 'setPermissions', 'deliver']);
  // Verify no redundant post-submit read() of the newly forked child PID happened.
  assert.equal(readsBefore.some(r => r.pid === first.kernel.pid), false, 'returns preview procs directly without extra read');
});

test('notebook startup reports a failed warm read and clears the outstanding warm-up', async () => {
  const desk = fakeDesktop();
  const failure = new Error('CAS read failed');
  const read = desk.deps.read;
  let rejectRead;
  const blocked = new Promise((_, reject) => { rejectRead = reject; });
  let first = true;
  const host = kernels({ ...desk.deps, read: (...args) => {
    if (!first) return read(...args);
    first = false;
    return blocked;
  } });
  const warm = host.warmTemplate('shared');
  const win = host({ id: 'nb-failed', kind: 'notebook' }, 'shared');
  const pending = win({ op: 'execute', cell: 'c1', source: '1' });
  await Promise.resolve();
  rejectRead(failure);
  await Promise.all([assert.rejects(warm, err => err === failure), assert.rejects(pending, err => err === failure)]);
  assert.equal(desk.log.submitted.length, 0);
  assert.equal((await host.warmTemplate('shared')).reused, false);
});

test('warm-up surfaces a failed boot and never presents it as a ready checkpoint', async () => {
  const desk = fakeDesktop();
  const simulate = desk.deps.simulate;
  const host = kernels({ ...desk.deps, async simulate(mode, request) {
    const preview = await simulate(mode, request);
    const pid = /** @type {string} */ (request.updates[0].input.arguments.pid);
    Object.assign(preview.states.procs.procs[pid], { status: 'exited', stdout: '', stderr: 'boot failed' });
    return preview;
  } });
  await assert.rejects(host.warmTemplate(), error => /** @type {Refusal} */ (error).code === 'kernel:start' && /** @type {Refusal} */ (error).message.includes('boot failed'));
  assert.equal(desk.log.submitted.length, 0);
});

test('a lost submission response retains its original error when the kernel advanced', async () => {
  const desk = fakeDesktop();
  const run = kernels(desk.deps)({ id: 'w1', kind: 'notebook' }, 'shared');
  const first = await run({ op: 'execute', cell: 'a', source: '1' });
  const failure = Error('lost acknowledgement');
  const submit = desk.deps.submit;
  const host = kernels({ ...desk.deps, async submit(...args) {
    await submit(...args);
    throw failure;
  } });
  await assert.rejects(host({ id: 'w1', kind: 'notebook' }, 'shared')({ op: 'execute', cell: 'b', source: '2', named: first.kernel }),
    error => error === failure);
});

test('execute returns inline trust badge directly in the reply without requiring a follow-up trust RPC', async () => {
  const desk = fakeDesktop();
  const asked = [];
  const run = kernels({
    ...desk.deps,
    trust: async (_mode, info) => {
      asked.push(info);
      return { state: 'ran-here', label: 'Ran in your browser', tone: 'ok', detail: 'You made this.' };
    },
  })({ id: 'w1', kind: 'notebook' }, 'shared');
  const first = await run({ op: 'execute', cell: 'a', source: '1+1' });
  assert.deepEqual(asked, [{ signerKey: null, factId: null, mine: true, output: 'matches' }],
    'this tab signed the run, and the cell shows its reply as stored here');
  assert.deepEqual(first.trust, { state: 'ran-here', label: 'Ran in your browser', tone: 'ok', detail: 'You made this.' });
});

test("a cell's badge reads its run's record: the signer and fact come from the process tree, and its outputs are compared with the run's reply", async () => {
  const desk = fakeDesktop();
  const asked = [];
  const deps = { ...desk.deps, trust: async (_mode, info) => { asked.push(info); return { state: 'signed', label: 'Signed', signer: 'Ada', extra: 1 }; } };
  // Ada's device runs a cell; Bo's Desktop opens the notebook
  desk.author = 'ada-key';
  const ada = await kernels(deps)({ id: 'w1', kind: 'notebook' }, 'shared')({ op: 'execute', cell: 'a', source: 'hello' });
  const record = desk.procs[ada.kernel.pid].kernelRuns.at(-1);
  desk.author = 'bo-key';
  const bo = kernels(deps)({ id: 'w1', kind: 'notebook' }, 'shared');
  const outputs = digest(JSON.stringify([{ output_type: 'stream', name: 'stdout', text: 'hello #1\n' }]));
  const check = async (cell, label) => {
    asked.length = 0;
    const answer = await bo({ op: 'trust', pid: ada.run.pid, request: ada.run.request, ...cell });
    assert.equal(asked.length, 1, label);
    return [asked[0], answer];
  };

  const [honest, answer] = await check({ outputs, source: digest('hello') }, 'an honest cell');
  assert.deepEqual(honest, { signerKey: 'ada-key', factId: record.fact, mine: false, output: 'matches' },
    "the signer and fact are the run's, and the output is what it printed");
  assert.deepEqual(answer, { state: 'signed', label: 'Signed', signer: 'Ada' }, 'the answer carries its words and the signer only');

  const [forged] = await check({ outputs: digest('20600'), source: digest('hello') }, 'a forged output');
  assert.deepEqual([forged.signerKey, forged.output], ['ada-key', 'differs'], "a cell claiming Ada's run with other outputs is flagged");
  const [earlier] = await check({ outputs, source: digest('hello!') }, 'an edited source');
  assert.equal(earlier.output, 'earlier', "the run's output, of an earlier version of the source");
  const [unchecked] = await check({ outputs: null, source: digest('hello') }, 'a plot not on the drive');
  assert.equal(unchecked.output, 'unchecked');

  // A document names the runner's words, never who ran: a `by` it carries is not read
  const claimed = await bo({ op: 'trust', pid: ada.run.pid, request: ada.run.request, outputs, source: digest('hello'), by: 'Mallory', signerKey: 'mallory-key' });
  assert.deepEqual(asked.at(-1).signerKey, 'ada-key', "the document's claims about the signer are not read");
  assert.equal(claimed.signer, 'Ada');
  const missing = await bo({ op: 'trust', pid: ada.run.pid, request: 'made-up', outputs, source: digest('hello') });
  assert.deepEqual([missing.state, missing.label], ['unknown', 'No signed run found'], 'a run the kernel does not record is no run');
  assert.throws(() => kernelRequest({ op: 'trust', operationId: 'op-1', by: 'Ada' }), error => /** @type {Refusal} */ (error).code === 'kernel:invalid_request',
    'a run is named by its kernel and request');

  // Ada's own Desktop knows the run as its own
  desk.author = 'ada-key';
  asked.length = 0;
  await kernels(deps)({ id: 'w1', kind: 'notebook' }, 'shared')({ op: 'trust', pid: ada.run.pid, request: ada.run.request, outputs, source: digest('hello') });
  assert.equal(asked[0].mine, true, "the run's signer is this device");
});

test('a reply longer than a process record keeps shows, and its badge compares what the blob holds', async () => {
  const desk = fakeDesktop();
  const asked = [];
  let reads = 0;
  const deps = { ...desk.deps, trust: async (_mode, info) => { asked.push(info.output); return { state: 'signed', label: 'Signed' }; },
    printed: () => stepOutputReader(fake({ content: { get: async (/** @type {unknown} */ hash) => {
      reads++;
      const text = desk.blobs.get('cas:sha256-' + hash);
      return text === undefined ? null : new TextEncoder().encode(text);
    } } })) };
  const run = kernels(deps)({ id: 'w1', kind: 'notebook' }, 'shared');
  const first = await run({ op: 'execute', cell: 'a', source: 'big' });
  assert.equal(first.reply.outputs[0].text, 'x'.repeat(40_000));
  const next = await run({ op: 'execute', cell: 'b', source: 'small', named: first.kernel });
  assert.equal(next.reply.outputs[0].text, 'small #2\n');

  // As the view writes the outputs it digests: an object's keys in order
  const outputs = digest(JSON.stringify([{ name: 'stdout', output_type: 'stream', text: 'x'.repeat(40_000) }]));
  const named = { op: 'trust', pid: first.run.pid, request: first.run.request, outputs, source: digest('big') };
  // Another tab: it has read nothing yet
  const other = kernels(deps)({ id: 'w1', kind: 'notebook' }, 'shared');
  const held = new Map(desk.blobs);
  asked.length = 0;
  desk.blobs.clear();
  await other(named);
  for (const [ref, text] of held) desk.blobs.set(ref, text);
  await other(named);
  const before = reads;
  await other({ ...named, outputs: digest('forged') });
  assert.deepEqual(asked, ['unchecked', 'matches', 'differs']);
  assert.equal(reads, before, 'a long reply is read once');
});

test('a run whose record arrives after the notebook that names it: the badge is asked for again', async () => {
  const digest = text => createHash('sha256').update(text).digest('hex');
  const desk = fakeDesktop();
  desk.author = 'ada-key';
  const ada = await kernels(desk.deps)({ id: 'w1', kind: 'notebook' }, 'shared')({ op: 'execute', cell: 'a', source: 'hello' });
  // Bo's tab has the notebook, and the kernel as it was before the run
  let arrived = false;
  const host = kernels({ ...desk.deps, trust: async () => ({ state: 'signed', label: 'Signed' }), read: async (mode, pid) => {
    const { proc } = await desk.deps.read(mode, pid);
    return { proc: arrived || !proc ? proc : { ...proc, kernelRuns: [] } };
  } });
  desk.author = 'bo-key';
  const bo = host({ id: 'w1', kind: 'notebook' }, 'shared');
  const epochs = [];
  const stop = host.subscribeStatus('shared', ada.run.pid, status => epochs.push(status.trustEpoch ?? 0));
  const settled = () => new Promise(resolve => setTimeout(resolve, 20));
  const ask = () => bo({ op: 'trust', pid: ada.run.pid, request: ada.run.request, outputs: null, source: digest('hello') });
  assert.equal((await ask()).label, 'No signed run found');
  host.notifyProcessChange();
  await settled();
  assert.equal(epochs.at(-1) ?? 0, 0, 'a change that brings no awaited run asks for nothing');
  arrived = true;
  host.notifyProcessChange();
  await settled();
  assert.equal(epochs.at(-1), 1, 'the record arrived: the notebook is told to ask again');
  assert.equal((await ask()).label, 'Signed');
  host.notifyProcessChange();
  await settled();
  assert.equal(epochs.at(-1), 1, 'and once');
  stop?.();
});

test('window-level subscription pushes live running status even on the very first run before any kernel pid exists', async () => {
  const desk = fakeDesktop();
  const listeners = new Map();
  // A partial fake: the three members the host uses, with no delivery receipts
  const signals = /** @type {typeof fake<PageSignals>} */ (fake)({
    available: true,
    async send(topic, payload) {
      for (const fn of listeners.get(topic) ?? []) fn({ payload });
      return {};
    },
    subscribe({ topics, signal }) {
      const queue = [];
      let wake = null;
      const push = frame => { queue.push(frame); wake?.(); wake = null; };
      for (const t of topics) {
        if (!listeners.has(t)) listeners.set(t, new Set());
        listeners.get(t).add(push);
      }
      signal?.addEventListener('abort', () => {
        for (const t of topics) listeners.get(t).delete(push);
        wake?.();
      }, { once: true });
      return {
        async *[Symbol.asyncIterator]() {
          while (!signal?.aborted) {
            if (queue.length) yield queue.shift();
            else await new Promise(r => { wake = r; });
          }
        },
      };
    },
  });
  const hostA = kernels({ ...desk.deps, who: () => 'Ada', signals });
  const hostB = kernels({ ...desk.deps, who: () => 'Bo', signals });
  const pushed = [];
  const unsub = hostB.subscribeStatus('shared', { winId: 'nb-fresh', pid: null }, st => pushed.push(st));
  await new Promise(r => setTimeout(r, 15));

  let release;
  const paused = new Promise(r => { release = r; });
  desk.before = async () => { await paused; };
  const firstRun = hostA({ id: 'nb-fresh', kind: 'notebook' }, 'shared')({ op: 'execute', cell: 'cell-1', source: '1 + 1' });
  await new Promise(r => setTimeout(r, 25));

  const active = pushed.findLast(st => st.running);
  assert.ok(active, 'Peer B receives live running state even before any kernel pid exists');
  assert.equal(active.running.by, 'Ada');
  assert.equal(active.running.cell, 'cell-1');
  assert.equal(active.running.starting, true);
  assert.equal(active.running.mine, false);

  release();
  await firstRun;
  await new Promise(r => setTimeout(r, 25));
  assert.equal(pushed.at(-1)?.running, null, 'running status clears cleanly to null once peer finishes');
  unsub();
  assert.equal(listeners.get('notebook/nb-fresh')?.size ?? 0, 0, 'window signal listener cleans up on unsubscribe');
});
