// The Notebook window's kernel. Each run is one operation of an ordinary
// process in the `procs` topic (CPython running chronolog_kernel), executed by
// the browser that runs the cell and submitted with the kernel state it read.
// Peers see the recorded outputs in the shared notebook and may re-execute the
// operation. Nothing here hosts a kernel: between runs the process is a
// checkpoint in the log, and any member's browser can take the next run.
import { KERNEL_LIMITS, createKernelSession, interrupted, kernelBasis, kernelPending, kernelPid, kernelPointAt, sameKernelState } from '@chronolog/wasm-os/notebook-kernel';
import { externalizeOutputs, outputValue } from '@chronolog/wasm-os/notebook-outputs';
import { downloadProgress } from './download-progress.mjs';

export const NOTEBOOK_APP = 'notebook';
// The machine registers the CPython kernel program under this name (wm.apps).
export const KERNEL_PROGRAM = 'python-kernel';
const intents = new Set(['run', 'run-anyway', 'restore']);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const refusal = (code, message, extra = {}) => Object.assign(Error(message), { code, ...extra });
const OUTPUT_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/svg+xml']);
// How far back "as of" may reach: the kernel keeps a bounded history of its states anyway.
const AS_OF_MAX_MINUTES = 24 * 60;

// The app's request crosses an opaque sandbox: accept only its plain fields.
export function kernelRequest(request) {
  if (!record(request)) throw refusal('kernel:invalid_request', 'Unknown kernel request.');
  if (request.op === 'output') {
    const { mime, path, sha256, bytes } = request;
    if (!OUTPUT_MIMES.has(mime) || typeof path !== 'string' || !/^\/shared\/\.notebook-outputs\/[a-f0-9]{64}\.[a-z]{3}$/u.test(path) ||
        !/^[a-f0-9]{64}$/u.test(sha256 ?? '') || !Number.isSafeInteger(bytes) || bytes < 0)
      throw refusal('kernel:invalid_request', 'The notebook names an invalid stored output.');
    return { op: 'output', mime, ref: { path, sha256, bytes } };
  }
  if (request.op === 'trust') {
    if (typeof request.operationId !== 'string' || request.operationId.length > 128)
      throw refusal('kernel:invalid_request', 'The notebook names no run.');
    return { op: 'trust', operationId: request.operationId, by: typeof request.by === 'string' ? request.by.slice(0, 64) : null };
  }
  if (request.op === 'end-comparisons' || request.op === 'sweep-comparisons') return { op: request.op };
  if (request.op === 'end-as-of') {
    if (typeof request.cell !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/u.test(request.cell))
      throw refusal('kernel:invalid_request', 'The notebook names an invalid cell.');
    return { op: 'end-as-of', cell: request.cell };
  }
  if (request.op !== 'execute' && request.op !== 'execute-as-of') throw refusal('kernel:invalid_request', 'Unknown kernel request.');
  const { cell, source, named = null, intent = 'run' } = request;
  if (typeof cell !== 'string' || !/^[a-zA-Z0-9-_]{1,64}$/u.test(cell)) throw refusal('kernel:invalid_request', 'The request names no cell.');
  if (typeof source !== 'string' || source.length > KERNEL_LIMITS.source) throw refusal('kernel:source_limit', 'The cell is too long to run.');
  if (!intents.has(intent)) throw refusal('kernel:invalid_request', 'Unknown run intent.');
  if (named !== null && (!record(named) || typeof named.pid !== 'string' || typeof named.window !== 'string'))
    throw refusal('kernel:invalid_request', 'The notebook names an invalid kernel.');
  if (request.op === 'execute-as-of') {
    const { minutesAgo } = request;
    if (named === null) throw refusal('kernel:invalid_request', 'Run a cell first: there is no kernel to go back in.');
    if (!Number.isFinite(minutesAgo) || minutesAgo <= 0 || minutesAgo > AS_OF_MAX_MINUTES)
      throw refusal('kernel:invalid_request', 'Choose a time within the last day.');
    return { op: 'execute-as-of', cell, source, named, minutesAgo };
  }
  return { op: 'execute', cell, source, intent, named };
}

/**
 * kernelFor(win, mode) returns the window's kernel callback.
 *   programs()                     the machine's registered programs (wm.apps)
 *   read(mode, pid)                { proc }: the process as this tab's view holds it
 *   simulate(mode, submission)     the sandbox preview of an operation
 *   submit(mode, updates, options) sign and submit the operation
 *   permissions()                  process permissions for a new shared kernel
 *   writeFiles(mode, files)        write { path, bytes, mediaType } files to the shared drive
 *   readFile(mode, path)           a drive file's bytes (fetched from a peer when need be), or null
 *   who(mode)                      the display name of the person running cells here
 *   trust(mode, { operationId, by, mine })  the Desktop's trust badge of a signed run: { state, label, tone?, detail? }
 *   now()                          the time, for "as of" (Date.now)
 *   list(mode)                     every process, { [pid]: proc } (to find comparisons left running)
 *   deviceKey(mode)                this device's signing key, as forks record it in `ownerKey`
 *   onContentProgress(mode, fn)    the session's cold-read progress ({ ref, received, total?, done }) => unsubscribe
 */
const NO_FETCHES = Object.freeze({ requests: 0, wheels: [], bytes: 0, waiting: null, failed: [] });
export function notebookKernels({ programs, read, simulate, submit, permissions = async () => undefined, topic = 'procs',
  writeFiles = null, readFile = null, who = () => null, trust = null, now = () => Date.now(), list = null, deviceKey = null,
  onContentProgress = null }) {
  // The operations this tab signed: its device ran them.
  const signedHere = new Set();
  function transport(mode, runs = null) {
    return {
      async get(pid) { return (await read(mode, pid)).proc ?? null; },
      async apply(updates, { check, expected = null, signal = null }) {
        const args = updates[0].input.arguments;
        const { proc } = await read(mode, expected?.pid ?? args.pid);
        if (expected && !sameKernelState(kernelBasis(proc, expected.pid), expected))
          throw refusal('kernel:stale', 'Another run was accepted first.', { head: kernelBasis(proc, expected.pid) });
        // The preview and the signed operation share their id and time, so
        // the kernel draws the same random numbers and reads the same clock.
        const options = { operationId: 'kernel.' + crypto.randomUUID(), authorTimeMs: Date.now() };
        // A run's meaning depends on the kernel it runs on: its request lands only right after the
        // input that kernel had here (inputAfter, Chronolog bc14fd9c), so another run delivered first
        // refuses it (proc:input_moved, then kernel:stale below). Nothing else does: another
        // process's input, a step of this kernel, a resize or a drive write (no topic-wide assumption).
        let all = expected ? updates.map(update => update.command === 'deliver' && update.input.arguments.pid === expected.pid
          ? { ...update, input: { ...update.input, arguments: { ...update.input.arguments, inputAfter: proc?.lastInput ?? null } } } : update) : updates;
        const positioned = all;
        // Interrupt aborts the run this device prepares: on a run lane a one-shot run stops at once,
        // and an aborted preview or write leaves nothing behind.
        const abortable = signal ? { signal } : {};
        let preview = await simulate(mode, { updates: all, ...options, ...abortable });
        const refused = result => result?.outcomes?.length !== all.length || result.outcomes.find(item => item?.outcome !== 'accepted');
        if (refused(preview)) throw refusal('kernel:refused', String(refused(preview)?.reason ?? 'The kernel operation was refused.'));
        // A cell that wrote files under /mnt publishes them in the same operation.
        if (preview.states?.[topic]?.driveOutput?.commands?.length) {
          all = [...positioned, { topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } }];
          preview = await simulate(mode, { updates: all, ...options, ...abortable });
          if (refused(preview)) throw refusal('kernel:refused', String(refused(preview)?.reason ?? 'The kernel operation was refused.'));
        }
        const procs = preview.states?.[topic]?.procs ?? {};
        check(procs);
        // Interrupt: nothing was signed, so the kernel keeps its last checkpoint.
        if (signal?.aborted) throw interrupted();
        try {
          await submit(mode, all, { ...options, attest: true, ...abortable });
          // The run a cell's record names is the last operation it signed (after any spawn or fork).
          runs?.push({ operationId: options.operationId, at: options.authorTimeMs });
          signedHere.add(options.operationId);
        } catch (error) {
          if (signal?.aborted) throw interrupted();
          // The log refused the run's position: another run was accepted in between.
          const now = expected ? kernelBasis((await read(mode, expected.pid)).proc, expected.pid) : null;
          if (expected && !sameKernelState(now, expected)) throw refusal('kernel:stale', 'Another run was accepted first.', { head: now });
          throw error;
        }
        // A private window's sandbox runs the batch again under its own
        // operation id; its committed state answers, not the preview.
        return mode === 'private' ? null : procs;
      },
      // A cell that fetches (`%pip install`) waits for the owner's HTTP receipt; the owner's
      // device delivers it, and that step finishes the cell.
      async settled(pid, { signal = null, onStep = null, fromStep = null } = {}) {
        let seen = fromStep;
        for (;;) {
          const proc = (await read(mode, pid)).proc ?? null;
          if (proc?.step !== seen) { seen = proc?.step; onStep?.(proc); }
          // Waiting for the owner's HTTP receipt or for its processes, which this device's scheduler steps.
          if (!kernelPending(proc)) return proc;
          if (signal?.aborted) throw interrupted();
          await new Promise(resolve => setTimeout(resolve, 250));
        }
      },
    };
  }

  // Plots go to the shared drive as files named by their sha256; the notebook keeps a reference.
  async function stored(mode, reply) {
    // A private window has no shared drive to put them on: its outputs stay in its notebook.
    if (mode !== 'shared' || typeof writeFiles !== 'function') return reply;
    const { outputs, files } = await externalizeOutputs(reply.outputs);
    if (files.length === 0) return reply;
    await writeFiles(mode, files);
    return { ...reply, outputs };
  }

  // The kernel forks this tab made to compare a cell "as of" an earlier time, by window and cell.
  // Each is ended (SIGKILL) when its comparison closes, when the cell is compared again, and when
  // the window closes, so none runs on unseen.
  const comparisons = new Map();
  const comparisonsOf = (mode, win) => {
    const key = mode + ':' + win.id;
    if (!comparisons.has(key)) comparisons.set(key, new Map());
    return comparisons.get(key);
  };
  // A comparison's fork runs in a window of its own; the prefix keeps its pids apart from the
  // window's kernels however long the window id is.
  const asOfWindow = win => `asof-${win.id}`;

  /**
   * The comparison forks a closed tab or a crash left running: processes this device forked
   * (`parentPid` and `ownerKey`, as the process tree recorded the fork) whose pid is in this
   * window's comparison namespace and that no comparison open in this tab owns.
   */
  async function leftComparisons(mode, win) {
    if (typeof list !== 'function' || typeof deviceKey !== 'function') return [];
    const key = await deviceKey(mode);
    if (typeof key !== 'string' || !key) return [];
    const prefix = kernelPid(asOfWindow(win), 'x').slice(0, -1);
    const open = new Set(comparisonsOf(mode, win).values());
    return Object.values((await list(mode)) ?? {}).filter(proc => record(proc) && typeof proc.pid === 'string' &&
      typeof proc.parentPid === 'string' && proc.ownerKey === key && proc.pid.startsWith(prefix) &&
      !['exited', 'killed'].includes(proc.status) && !open.has(proc.pid)).map(proc => proc.pid);
  }

  async function endComparison(mode, win, cell) {
    const open = comparisonsOf(mode, win);
    const pid = open.get(cell);
    if (!pid) return false;
    const program = programs()?.[KERNEL_PROGRAM];
    const ended = await createKernelSession({ transport: transport(mode), window: asOfWindow(win),
      descriptorRef: program?.descriptorRef ?? null, topic }).end(pid);
    open.delete(cell);
    return ended;
  }

  // While a cell runs, what this device downloads for it (the Python image and packages a cold
  // kernel start reads) shows as bytes so far, out of a total only when every read declared one.
  // It stops listening once those reads are done, or when the cell ends.
  function watchDownloads(mode, report) {
    if (typeof onContentProgress !== 'function' || typeof report !== 'function') return { report, stop() {} };
    const tally = downloadProgress();
    const reading = new Set();
    let fetches = NO_FETCHES, download = null, off = null, stopped = false;
    const emit = () => report({ ...fetches, ...(download && { download }) });
    const stop = () => { if (!stopped) { stopped = true; off?.(); } };
    off = onContentProgress(mode, ({ ref, received, total, done }) => {
      if (stopped) return;
      const now = tally.update(ref, received, total);
      if (done) reading.delete(ref); else reading.add(ref);
      download = reading.size ? { received: now.received, total: now.total, fraction: now.fraction, text: now.text } : null;
      emit();
      if (!reading.size) stop();
    });
    if (stopped) off?.();
    return { report: value => { fetches = value; emit(); }, stop };
  }

  return function kernelFor(win, mode = win.isLocal ? 'private' : 'shared') {
    const handle = runRequest(win, mode);
    return async (raw, { signal = null, progress = null } = {}) => {
      const request = kernelRequest(raw);
      if (request.op !== 'execute' && request.op !== 'execute-as-of') return handle(request, { signal, progress });
      const loading = watchDownloads(mode, progress);
      try { return await handle(request, { signal, progress: loading.report }); } finally { loading.stop(); }
    };
  };

  function runRequest(win, mode) {
    return async (request, { signal = null, progress = null } = {}) => {
      if (request.op === 'end-as-of') return { ended: await endComparison(mode, win, request.cell) };
      if (request.op === 'sweep-comparisons') {
        const pids = await leftComparisons(mode, win);
        const session = createKernelSession({ transport: transport(mode), window: asOfWindow(win),
          descriptorRef: programs()?.[KERNEL_PROGRAM]?.descriptorRef ?? null, topic });
        let ended = 0;
        for (const pid of pids) if (await session.end(pid)) ended++;
        return { ended };
      }
      if (request.op === 'end-comparisons') {
        const cells = [...comparisonsOf(mode, win).keys()];
        const results = await Promise.allSettled(cells.map(cell => endComparison(mode, win, cell)));
        const failed = results.find(result => result.status === 'rejected');
        if (failed) throw failed.reason;
        return { ended: results.filter(result => result.value).length };
      }
      if (request.op === 'output') {
        if (typeof readFile !== 'function') throw refusal('kernel:no_output', 'This Desktop cannot read stored outputs.');
        const bytes = await readFile(mode, request.ref.path);
        if (!bytes) throw refusal('kernel:no_output', 'The plot is not on the shared drive (it may have been deleted).');
        return { value: await outputValue(request.mime, request.ref, bytes) };
      }
      if (request.op === 'trust') {
        const mine = signedHere.has(request.operationId);
        const answer = typeof trust === 'function' ? await trust(mode, { operationId: request.operationId, by: request.by, mine }) : null;
        if (!answer) return mine ? { state: 'ran-here', label: 'Ran here' } : { state: 'unknown', label: 'Not checked here' };
        return { state: String(answer.state), label: String(answer.label),
          ...(typeof answer.tone === 'string' && { tone: answer.tone }), ...(typeof answer.detail === 'string' && { detail: answer.detail }) };
      }
      const { cell, source, intent, named } = request;
      const program = programs()?.[KERNEL_PROGRAM];
      if (typeof program?.descriptorRef !== 'string')
        throw refusal('kernel:no_program', 'This Desktop has no CPython kernel program yet.');
      const runs = [];
      const granted = mode === 'shared' ? await permissions() : undefined;
      const session = (window, newId) => createKernelSession({
        transport: transport(mode, runs), window, descriptorRef: program.descriptorRef, topic,
        ...(mode === 'shared' && { permissions: granted }), ...(newId && { newId }),
      });
      if (request.op === 'execute-as-of') {
        // A fork of the kernel as it was then, in a window of its own: the present kernel and
        // the notebook's record stay as they are.
        const head = (await read(mode, named.pid)).proc ?? null;
        const point = kernelPointAt(head, now() - request.minutesAgo * 60_000, named.pid);
        if (!point) {
          const first = head?.stepHistory?.[0]?.timeMs;
          throw refusal('kernel:no_point', 'The kernel kept no state from that long ago' +
            (Number.isFinite(first) ? `; its earliest kept state is from ${new Date(first).toLocaleTimeString()}.` : '.'));
        }
        // Comparing the cell again replaces its comparison: the earlier fork ends first.
        await endComparison(mode, win, cell);
        // The fork's pid is known before it exists, so a run that fails after forking still ends it.
        const id = globalThis.crypto.randomUUID();
        comparisonsOf(mode, win).set(cell, kernelPid(asOfWindow(win), id));
        const result = await session(asOfWindow(win), () => id).execute({
          named: { ...named, ...point }, cell, source, intent: 'restore', signal, onProgress: progress,
        }).catch(async error => {
          await endComparison(mode, win, cell).catch(() => {});
          throw error;
        });
        return { reply: await stored(mode, result.reply), kernel: result.kernel, point: { step: point.step, timeMs: point.timeMs } };
      }
      const result = await session(win.id).execute({ named, cell, source, intent, signal, onProgress: progress });
      const ran = runs.at(-1);
      return {
        kernel: result.kernel, reply: await stored(mode, result.reply), decision: result.decision, requeued: result.requeued,
        ...(result.fetches && { fetches: result.fetches }),
        ...(ran && { run: { by: (await who(mode)) ?? 'someone', at: ran.at, operationId: ran.operationId } }),
      };
    };
  };
}
