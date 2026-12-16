// The Notebook window's kernel. Each run is one operation of an ordinary
// process in the `procs` topic (CPython running chronolog_kernel), executed by
// the browser that runs the cell and submitted with the kernel state it read.
// Peers see the recorded outputs in the shared notebook and may re-execute the
// operation. Nothing here hosts a kernel: between runs the process is a
// checkpoint in the log, and any member's browser can take the next run.
import { KERNEL_LIMITS, createKernelSession, interrupted, kernelBasis, kernelPending, kernelPid, kernelPointAt, kernelUpdates, parseKernelFrames, sameKernelState, waitingForHttp } from '@chronolog/wasm-os/notebook-kernel';
import { externalizeOutputs, outputValue } from '@chronolog/wasm-os/notebook-outputs';
import { downloadProgress } from './download-progress.mjs';
import { friendlyError } from './friendly-failures.mjs';

export const NOTEBOOK_APP = 'notebook';
export const NOTEBOOK_SIGNAL_FORMAT = 'chronolog-notebook-activity/v1';
export const notebookSignalTopic = pid => `os-nb-activity:${pid}`;
// The machine registers the CPython kernel program under this name (wm.apps).
export const KERNEL_PROGRAM = 'python-kernel';
const intents = new Set(['run', 'run-anyway', 'restore']);
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const refusal = (code, message, extra = {}) => Object.assign(Error(message), { code, ...extra });
const OUTPUT_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/svg+xml']);
const PID = /^[A-Za-z0-9._-]{1,64}$/u;
// How far back "as of" may reach: the kernel keeps a bounded history of its states anyway.
const AS_OF_MAX_MINUTES = 24 * 60;
const MAX_COOP_QUANTA = 16;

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
  if (request.op === 'end-comparisons' || request.op === 'sweep-comparisons' || request.op === 'warm-template') return { op: request.op };
  if (request.op === 'end-as-of') {
    if (typeof request.cell !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/u.test(request.cell))
      throw refusal('kernel:invalid_request', 'The notebook names an invalid cell.');
    return { op: 'end-as-of', cell: request.cell };
  }
  if (request.op === 'status') {
    if (!PID.test(request.pid ?? '')) throw refusal('kernel:invalid_request', 'The notebook names an invalid kernel.');
    return { op: 'status', pid: request.pid };
  }
  if (request.op === 'continue') {
    if (!PID.test(request.pid ?? '')) throw refusal('kernel:invalid_request', 'The notebook names an invalid kernel.');
    const maxQuanta = request.maxQuanta === undefined ? 8 : request.maxQuanta;
    if (!Number.isSafeInteger(maxQuanta) || maxQuanta < 1 || maxQuanta > MAX_COOP_QUANTA)
      throw refusal('kernel:invalid_request', 'Invalid cooperative step limit.');
    return {
      op: 'continue', pid: request.pid, maxQuanta,
      ...(typeof request.requestId === 'string' && request.requestId.length <= 128 && { requestId: request.requestId }),
      ...(typeof request.cell === 'string' && /^[a-zA-Z0-9-_]{1,64}$/u.test(request.cell) && { cell: request.cell }),
    };
  }
  if (request.op !== 'execute' && request.op !== 'execute-as-of') throw refusal('kernel:invalid_request', 'Unknown kernel request.');
  const { cell, source, named = null, intent = 'run', maxQuanta, stream } = request;
  if (typeof cell !== 'string' || !/^[a-zA-Z0-9-_]{1,64}$/u.test(cell)) throw refusal('kernel:invalid_request', 'The request names no cell.');
  if (typeof source !== 'string' || source.length > KERNEL_LIMITS.source) throw refusal('kernel:source_limit', 'The cell is too long to run.');
  if (!intents.has(intent)) throw refusal('kernel:invalid_request', 'Unknown run intent.');
  if (named !== null && (!record(named) || typeof named.pid !== 'string' || typeof named.window !== 'string'))
    throw refusal('kernel:invalid_request', 'The notebook names an invalid kernel.');
  if (maxQuanta !== undefined && (!Number.isSafeInteger(maxQuanta) || maxQuanta < 1 || maxQuanta > MAX_COOP_QUANTA))
    throw refusal('kernel:invalid_request', 'Invalid cooperative step limit.');
  if (request.op === 'execute-as-of') {
    const { minutesAgo } = request;
    if (named === null) throw refusal('kernel:invalid_request', 'Run a cell first: there is no kernel to go back in.');
    if (!Number.isFinite(minutesAgo) || minutesAgo <= 0 || minutesAgo > AS_OF_MAX_MINUTES)
      throw refusal('kernel:invalid_request', 'Choose a time within the last day.');
    return { op: 'execute-as-of', cell, source, named, minutesAgo };
  }
  return {
    op: 'execute', cell, source, intent, named,
    ...(maxQuanta !== undefined && maxQuanta > 1 && { maxQuanta }),
    ...(stream === true && { stream: true }),
  };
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
  onContentProgress = null, signals = null, autoCoprocess = false, leaseMs = 2500 }) {
  // The operations this tab signed: its device ran them.
  const signedHere = new Set();
  // Active local runs and ephemeral peer runs received over session.signals (Freedoom-style presence).
  const activeRuns = new Map();
  const remoteRuns = new Map();
  const remoteLeases = new Map(); // pid -> { peerId, by, step, leaseUntil }
  const watchedSignals = new Set();
  const statusListeners = new Map(); // `${mode}:${pid}` -> Set<fn>
  const coprocessors = new Map(); // pid -> { stop, tick, active }
  const localPeerId = 'peer-' + (globalThis.crypto?.randomUUID?.() ?? String(Math.random())).slice(0, 8);
  const REMOTE_TTL_MS = 30_000;

  function backupDelayMs(step) {
    let h = 2166136261 >>> 0;
    const s = `${localPeerId}:${step ?? 0}`;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return 40 + (h % 161);
  }

  function extractLiveStreams(proc) {
    if (!record(proc)) return { streams: [], activeCell: null };
    const frames = parseKernelFrames(proc.stdout ?? proc.stdoutDelta);
    let lastTerminal = -1;
    for (let i = frames.length - 1; i >= 0; i--) {
      if (frames[i].type === 'ready' || frames[i].type === 'execute_reply' || frames[i].type === 'refused') {
        lastTerminal = i;
        break;
      }
    }
    const streams = [];
    let activeCell = null;
    for (const frame of frames.slice(lastTerminal + 1)) {
      if (frame.type !== 'progress' || frame.event !== 'stream') continue;
      if ((frame.name !== 'stdout' && frame.name !== 'stderr') || typeof frame.text !== 'string' || !frame.text) continue;
      if (typeof frame.cell === 'string') activeCell = frame.cell;
      const last = streams.at(-1);
      if (last && last.name === frame.name) last.text += frame.text;
      else streams.push({ name: frame.name, text: frame.text });
    }
    return { streams, activeCell };
  }

  async function pushStatus(mode, pid) {
    const listeners = statusListeners.get(`${mode}:${pid}`);
    if (!listeners || listeners.size === 0) return;
    const status = await liveStatus(mode, pid).catch(() => null);
    if (!status) return;
    for (const fn of [...listeners]) {
      try { fn(status); } catch {}
    }
  }

  function mayAutoCoprocess() {
    return typeof autoCoprocess === 'function' ? Boolean(autoCoprocess()) : Boolean(autoCoprocess);
  }

  function ensureAutoCoprocessor(pid) {
    if (!mayAutoCoprocess() || !PID.test(pid ?? '') || coprocessors.has(pid)) return;
    let stopped = false;
    let stepping = false;
    let stepsTaken = 0;
    let timer = null;
    const clear = () => { if (timer !== null) { clearTimeout(timer); timer = null; } };
    const schedule = ms => {
      if (stopped) return;
      clear();
      timer = setTimeout(() => { timer = null; void tick(); }, Math.max(0, ms));
    };
    const tick = async () => {
      if (stopped || stepping || !mayAutoCoprocess() || activeRuns.has(pid)) return;
      const proc = (await read('shared', pid)).proc ?? null;
      if (!proc || proc.status !== 'yielded') {
        remoteLeases.delete(pid);
        stepsTaken = 0;
        return;
      }
      if (stepsTaken >= MAX_COOP_QUANTA) return;
      const lease = remoteLeases.get(pid);
      const t = now();
      if (lease && lease.step === proc.step && t < lease.leaseUntil) {
        schedule((lease.leaseUntil - t) + backupDelayMs(proc.step));
        return;
      }
      stepping = true;
      const by = (await who('shared')) ?? 'peer';
      const claimedStep = proc.step;
      sendSignal(pid, { status: 'stepping', step: claimedStep, peerId: localPeerId, by, leaseUntil: now() + leaseMs });
      void pushStatus('shared', pid);
      try {
        const tx = transport('shared');
        const nextProcs = await tx.apply(kernelUpdates.step({ topic, pid }), {
          expected: kernelBasis(proc, pid),
          check: () => {},
        });
        const next = nextProcs?.[pid] ?? (await read('shared', pid)).proc ?? null;
        stepsTaken += 1;
        void pushStatus('shared', pid);
        if (next?.status === 'yielded' && !stopped) schedule(0);
        else sendSignal(pid, { status: 'idle', step: next?.step ?? claimedStep, peerId: localPeerId, by });
      } catch (error) {
        if (error?.code === 'kernel:stale' && !stopped) schedule(0);
      } finally {
        stepping = false;
        void pushStatus('shared', pid);
      }
    };
    const handle = {
      get active() { return stepping; },
      tick,
      stop() {
        stopped = true;
        clear();
        coprocessors.delete(pid);
      },
    };
    coprocessors.set(pid, handle);
    void tick();
  }

  function watchSignal(pid) {
    if (!signals?.available || typeof signals.subscribe !== 'function' || !pid || watchedSignals.has(pid)) return;
    watchedSignals.add(pid);
    (async () => {
      try {
        for await (const frame of signals.subscribe({ topics: [notebookSignalTopic(pid)] })) {
          const p = frame?.payload;
          if (!record(p) || p.format !== NOTEBOOK_SIGNAL_FORMAT || p.pid !== pid) continue;
          if (p.peerId && p.peerId === localPeerId) continue;
          if (p.status === 'running' && typeof p.by === 'string') {
            remoteRuns.set(pid, { by: p.by.slice(0, 64), cell: typeof p.cell === 'string' ? p.cell : null, at: now() });
          } else if (p.status === 'stepping' && Number.isSafeInteger(p.step)) {
            remoteLeases.set(pid, {
              peerId: String(p.peerId ?? ''),
              by: String(p.by ?? 'someone').slice(0, 64),
              step: p.step,
              leaseUntil: Number.isFinite(p.leaseUntil) ? p.leaseUntil : now() + leaseMs,
            });
          } else {
            remoteRuns.delete(pid);
            if (!p.peerId || remoteLeases.get(pid)?.peerId === p.peerId) remoteLeases.delete(pid);
            coprocessors.get(pid)?.tick();
          }
          void pushStatus('shared', pid);
        }
      } catch {
        watchedSignals.delete(pid);
      }
    })();
  }

  function sendSignal(pid, payload) {
    if (!signals?.available || typeof signals.send !== 'function' || !pid) return;
    void signals.send({ topic: notebookSignalTopic(pid), payload: { format: NOTEBOOK_SIGNAL_FORMAT, pid, ...payload } }).catch(() => {});
  }

  function currentRunner(pid) {
    const local = activeRuns.get(pid);
    if (local) return local;
    const remote = remoteRuns.get(pid);
    if (remote && now() - remote.at <= REMOTE_TTL_MS) return remote;
    if (remote) remoteRuns.delete(pid);
    return null;
  }

  async function liveStatus(mode, pid) {
    if (mode === 'shared') watchSignal(pid);
    const proc = (await read(mode, pid)).proc ?? null;
    if (!record(proc)) {
      return { state: 'missing', pid, step: null, checkpointRoot: null, incarnation: null, ownerKey: null,
        canContinue: false, waitingForOtherOwner: false, waiting: null, running: currentRunner(pid) };
    }
    const basis = kernelBasis(proc, pid);
    const ownerKey = typeof proc.ownerKey === 'string' && proc.ownerKey ? proc.ownerKey : null;
    const myKey = typeof deviceKey === 'function' ? await deviceKey(mode) : null;
    const isEnded = proc.status === 'exited' || proc.status === 'killed';
    const isHttp = waitingForHttp(proc);
    const isPipe = proc.status === 'waiting' && proc.waitReason === 'pipe';
    const isYielded = proc.status === 'yielded';
    const state = isEnded ? 'ended' : isHttp ? 'waiting_http' : isPipe ? 'waiting_pipe' : isYielded ? 'yielded' : 'idle';
    const waitingForOtherOwner = Boolean(isHttp && typeof myKey === 'string' && myKey && ownerKey && ownerKey !== myKey);
    let waiting = null;
    if (isHttp) {
      const lastFetch = parseKernelFrames(proc.stdout ?? proc.stdoutDelta)
        .findLast(frame => frame.type === 'progress' && frame.event === 'fetch' && typeof frame.url === 'string');
      if (lastFetch) {
        waiting = decodeURIComponent(String(lastFetch.url).split(/[?#]/u)[0].split('/').filter(Boolean).at(-1) ?? lastFetch.url);
      }
    }
    const { streams, activeCell } = (isYielded || isHttp || isPipe) ? extractLiveStreams(proc) : { streams: [], activeCell: null };
    const localCoop = coprocessors.get(pid)?.active ? { by: 'this device' } : null;
    const remoteLease = remoteLeases.get(pid);
    const activeRemoteCoop = remoteLease && remoteLease.step === basis?.step && now() < remoteLease.leaseUntil
      ? { by: remoteLease.by } : null;
    if (mode === 'shared' && isYielded && mayAutoCoprocess()) ensureAutoCoprocessor(pid);
    return {
      state, pid: basis?.pid ?? pid, step: basis?.step ?? null, checkpointRoot: basis?.checkpointRoot ?? null,
      incarnation: basis?.incarnation ?? null, ownerKey, canContinue: isYielded && !kernelPending(proc), waitingForOtherOwner, waiting,
      running: currentRunner(pid),
      ...(localCoop || activeRemoteCoop ? { coprocessing: localCoop ?? activeRemoteCoop } : {}),
      ...(streams.length > 0 ? { streams, ...(activeCell && { activeCell }) } : {}),
    };
  }

  function transport(mode, runs = null, onProgress = null, template = null) {
    return {
      async get(pid) { return (await read(mode, pid)).proc ?? null; },
      async apply(updates, { check, expected = null, signal = null }) {
        const args = updates[0].input.arguments;
        const proc = expected ? (await read(mode, expected.pid)).proc : null;
        // Only the affected kernel is inspected by the caller. A fork
        // returns the new child, not its parent or the entire desktop.
        const selectProcess = { topic, pid: args.childPid ?? args.pid };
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
        // The shipping SDK forks a named checkpoint without changing its
        // permissions. Restore the room policy only on the fresh child, in
        // the very same operation used for preview and publication.
        if (template && args.pid === template.pid && updates[0].command === 'fork' &&
            !all.some(update => update.command === 'setPermissions')) {
          all = [...all, {topic, command:'setPermissions', input:{command:'setPermissions',
            arguments:{pid:args.childPid, permissions:template.permissions}}}];
        }
        const positioned = all;
        // Interrupt aborts the run this device prepares: on a run lane a one-shot run stops at once,
        // and an aborted preview or write leaves nothing behind.
        const abortable = signal ? { signal } : {};
        let preview = await simulate(mode, { updates: all, selectProcess, ...options, ...abortable });
        const refused = result => result?.outcomes?.length !== all.length || result.outcomes.find(item => item?.outcome !== 'accepted');
        const throwRefused = result => {
          const rawReason = String(refused(result)?.reason ?? 'The kernel operation was refused.');
          const friendly = friendlyError(rawReason);
          const message = friendly ? `${friendly.title} ${friendly.next} (${rawReason})` : rawReason;
          throw refusal('kernel:refused', message, { reason: rawReason });
        };
        if (refused(preview)) throwRefused(preview);
        // A cell that wrote files under /mnt publishes them in the same operation.
        if (preview.states?.[topic]?.driveOutput?.commands?.length) {
          all = [...positioned, { topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } }];
          preview = await simulate(mode, { updates: all, selectProcess, ...options, ...abortable });
          if (refused(preview)) throwRefused(preview);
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
      // device delivers it, and that step finishes the cell. If another peer owns the kernel,
      // notify the UI immediately so the user can fork onto their own kernel if the owner is offline.
      async settled(pid, { signal = null, onStep = null, fromStep = null } = {}) {
        let seen = fromStep;
        let warnedOtherOwner = false;
        const myKey = typeof deviceKey === 'function' ? await deviceKey(mode) : null;
        for (;;) {
          const proc = (await read(mode, pid)).proc ?? null;
          if (proc?.step !== seen) { seen = proc?.step; onStep?.(proc); }
          if (!warnedOtherOwner && waitingForHttp(proc) && typeof myKey === 'string' && myKey &&
              typeof proc?.ownerKey === 'string' && proc.ownerKey && proc.ownerKey !== myKey) {
            warnedOtherOwner = true;
            const lastFetch = parseKernelFrames(proc.stdout ?? proc.stdoutDelta)
              .findLast(frame => frame.type === 'progress' && frame.event === 'fetch' && typeof frame.url === 'string');
            const waiting = lastFetch
              ? decodeURIComponent(String(lastFetch.url).split(/[?#]/u)[0].split('/').filter(Boolean).at(-1) ?? lastFetch.url)
              : null;
            onProgress?.({ requests: waiting ? 1 : 0, wheels: [], bytes: 0, waiting, failed: [], waitingForOtherOwner: true });
          }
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

  function templatePidForKernel(descriptorRef) {
    if (typeof descriptorRef !== 'string' || !descriptorRef.startsWith('cas:sha256-')) return null;
    return `tpl-python-kernel-${descriptorRef.slice('cas:sha256-'.length, 'cas:sha256-'.length + 12)}`;
  }

  function isCleanTemplateProc(proc, descriptorRef) {
    if (!record(proc) || proc.status !== 'waiting' || !['stdin', 'input'].includes(proc.waitReason)) return false;
    if (typeof proc.descriptorRef === 'string' && proc.descriptorRef !== descriptorRef) return false;
    if (proc.lastInput != null || proc.inbox?.length) return false;
    const frames = parseKernelFrames(proc.stdout ?? proc.stdoutDelta);
    return frames.length > 0 && frames.at(-1)?.type === 'ready' && !frames.some(f => f.type === 'execute_reply' || f.type === 'refused');
  }

  async function warmSharedTemplate(mode) {
    const program = programs()?.[KERNEL_PROGRAM];
    if (typeof program?.descriptorRef !== 'string') {
      throw refusal('kernel:no_program', 'This Desktop has no CPython kernel program yet.');
    }
    const tplPid = templatePidForKernel(program.descriptorRef);
    const existing = (await read(mode, tplPid)).proc ?? null;
    if (isCleanTemplateProc(existing, program.descriptorRef)) {
      return { pid: tplPid, step: existing.step ?? null, checkpointRoot: existing.checkpointRoot ?? null, reused: true };
    }
    if (existing) {
      return { pid: tplPid, step: existing.step ?? null, checkpointRoot: existing.checkpointRoot ?? null, reused: false, skipped: 'dirty' };
    }
    const granted = mode === 'shared' ? await permissions() : undefined;
    const tplPerms = granted
      ? { ...granted, deliver: 'admins', signal: 'admins' }
      : { compute: 'writers', deliver: 'admins', signal: 'admins', fork: 'writers' };
    const tx = transport(mode);
    const spawned = await tx.apply(kernelUpdates.spawn({
      topic, pid: tplPid, descriptorRef: program.descriptorRef, permissions: tplPerms,
    }), { check: () => {} });
    let proc = spawned?.[tplPid] ?? (await tx.get(tplPid));
    for (let q = 1; !isCleanTemplateProc(proc, program.descriptorRef) && q < KERNEL_LIMITS.startQuanta; q++) {
      if (!proc || proc.status === 'exited' || proc.status === 'killed' || proc.status === 'waiting') break;
      const stepped = await tx.apply(kernelUpdates.step({ topic, pid: tplPid }), { check: () => {} });
      proc = stepped?.[tplPid] ?? (await tx.get(tplPid));
    }
    return { pid: tplPid, step: proc?.step ?? null, checkpointRoot: proc?.checkpointRoot ?? null, reused: false };
  }

  function kernelFor(win, mode = win.isLocal ? 'private' : 'shared') {
    const handle = runRequest(win, mode);
    return async (raw, { signal = null, progress = null } = {}) => {
      const request = kernelRequest(raw);
      if (request.op !== 'execute' && request.op !== 'execute-as-of') return handle(request, { signal, progress });
      const loading = watchDownloads(mode, progress);
      try { return await handle(request, { signal, progress: loading.report }); } finally { loading.stop(); }
    };
  }
  kernelFor.subscribeStatus = (mode, pid, listener) => {
    if (!PID.test(pid ?? '') || typeof listener !== 'function') return () => {};
    const key = `${mode}:${pid}`;
    let set = statusListeners.get(key);
    if (!set) statusListeners.set(key, set = new Set());
    set.add(listener);
    if (mode === 'shared') {
      watchSignal(pid);
      if (mayAutoCoprocess()) ensureAutoCoprocessor(pid);
    }
    void pushStatus(mode, pid);
    return () => {
      set.delete(listener);
      if (set.size === 0) {
        statusListeners.delete(key);
        if (mode === 'shared') coprocessors.get(pid)?.stop();
      }
    };
  };
  kernelFor.notifyProcessChange = (pid = null) => {
    for (const key of statusListeners.keys()) {
      const idx = key.indexOf(':');
      const mode = key.slice(0, idx);
      const targetPid = key.slice(idx + 1);
      if (pid && targetPid !== pid) continue;
      if (mode === 'shared') coprocessors.get(targetPid)?.tick();
      void pushStatus(mode, targetPid);
    }
  };
  const warming = new Map();
  kernelFor.warmTemplate = (mode = 'shared') => {
    const key = mode + ':' + programs()?.[KERNEL_PROGRAM]?.descriptorRef;
    if (!warming.has(key)) {
      warming.set(key, warmSharedTemplate(mode).finally(() => warming.delete(key)));
    }
    return warming.get(key);
  };
  kernelFor.templatePidFor = templatePidForKernel;
  return kernelFor;

  function runRequest(win, mode) {
    return async (request, { signal = null, progress = null } = {}) => {
      if (request.op === 'warm-template') {
        return warmSharedTemplate(mode);
      }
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
      if (request.op === 'status') {
        return liveStatus(mode, request.pid);
      }
      if (request.op === 'continue') {
        const runs = [];
        const tx = transport(mode, runs, progress);
        const session = createKernelSession({
          transport: tx, window: win.id, descriptorRef: programs()?.[KERNEL_PROGRAM]?.descriptorRef ?? null, topic,
        });
        const result = await session.continueRun({
          pid: request.pid, requestId: request.requestId ?? null, cell: request.cell ?? '',
          maxQuanta: request.maxQuanta, signal, onProgress: progress,
        });
        const ran = runs.at(-1);
        return {
          kernel: result.kernel,
          ...(result.reply && { reply: await stored(mode, result.reply) }),
          steps: result.steps ?? 0,
          ...(request.cell && { cell: request.cell }),
          ...(ran && { run: { by: (await who(mode)) ?? 'someone', at: ran.at, operationId: ran.operationId } }),
        };
      }
      const { cell, source, intent, named, maxQuanta, stream } = request;
      const program = programs()?.[KERNEL_PROGRAM];
      if (typeof program?.descriptorRef !== 'string')
        throw refusal('kernel:no_program', 'This Desktop has no CPython kernel program yet.');
      const runs = [];
      const granted = mode === 'shared' ? await permissions() : undefined;
      const tplPid = mode === 'shared' ? templatePidForKernel(program.descriptorRef) : null;
      const template = named === null && tplPid && request.op === 'execute' ? {
        pid: tplPid, permissions: granted ?? {compute:'writers',deliver:'writers',signal:'writers',fork:'writers'},
      } : null;
      // Never spawn a duplicate 21 MB CPython boot concurrently while background warmTemplate()
      // is already booting the shared template in this browser Worker. Await it (abortable) so
      // execute() immediately O(1) forks the freshly warmed kernel instead of doubling memory/stack.
      const warmKey = mode + ':' + program.descriptorRef;
      if (template && warming.has(warmKey)) {
        progress?.({ stage: 'warming', message: 'Starting shared Python kernel…' });
        const pendingWarm = warming.get(warmKey);
        if (signal) {
          if (signal.aborted) throw interrupted();
          await new Promise((resolve, reject) => {
            const onAbort = () => reject(interrupted());
            signal.addEventListener('abort', onAbort, { once: true });
            pendingWarm.then(
              () => { signal.removeEventListener('abort', onAbort); resolve(); },
              () => { signal.removeEventListener('abort', onAbort); resolve(); },
            );
          });
        } else {
          await pendingWarm.catch(() => {});
        }
      } else if (request.op === 'execute') {
        progress?.({ stage: named ? 'running' : 'starting', message: named ? 'Running cell…' : 'Starting Python kernel…' });
      }
      const session = (window, newId) => createKernelSession({
        transport: transport(mode, runs, progress, template), window, descriptorRef: program.descriptorRef, topic,
        ...(mode === 'shared' && { permissions: granted }),
        ...(template && { templatePid: template.pid }),
        ...(newId && { newId }),
      });
      const kernelSession = session(win.id);
      let effectiveNamed = named;
      // The new SDK checks the template and reseeds each fork. Older SDKs
      // need a named checkpoint to perform the same copy-on-write fork.
      if (template && typeof kernelSession.warmTemplate !== 'function') {
        const tplProc = (await read(mode, tplPid)).proc ?? null;
        if (isCleanTemplateProc(tplProc, program.descriptorRef)) {
          const readyFrame = parseKernelFrames(tplProc.stdout ?? tplProc.stdoutDelta).find(f => f.type === 'ready');
          effectiveNamed = {
            ...kernelBasis(tplProc, tplPid),
            window: '__template__',
            implementation: String(readyFrame?.implementation ?? 'python'),
            python: String(readyFrame?.python ?? ''),
            count: 0,
          };
        }
      }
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
      const pidKey = named?.pid ?? null;
      const runnerName = (await who(mode)) ?? 'someone';
      if (pidKey) {
        activeRuns.set(pidKey, { by: runnerName, cell, at: now() });
        if (mode === 'shared') sendSignal(pidKey, { status: 'running', by: runnerName, cell });
      }
      let result;
      try {
        result = await kernelSession.execute({
          named: effectiveNamed, cell, source, intent, signal, onProgress: progress,
          ...(maxQuanta !== undefined && maxQuanta > 1 && { maxQuanta }),
          ...(stream === true && { stream: true }),
        });
      } finally {
        if (pidKey) {
          activeRuns.delete(pidKey);
          if (mode === 'shared') sendSignal(pidKey, { status: 'idle', by: runnerName, cell });
        }
      }
      const ran = runs.at(-1);
      return {
        kernel: result.kernel, reply: await stored(mode, result.reply), decision: result.decision === 'spawn' && result.kernel?.forkedFromTemplate ? 'fork' : result.decision, requeued: result.requeued,
        ...(result.fetches && { fetches: result.fetches }),
        ...(ran && { run: { by: (await who(mode)) ?? 'someone', at: ran.at, operationId: ran.operationId } }),
      };
    };
  };
}

/**
 * Pre-boot the shared CPython notebook kernel template (`tpl-python-kernel-<hash>`) from a
 * native owner/admin session (`agent.mjs` or setup) so the very first browser visitor who runs a
 * Notebook cell gets an instant O(1) CoW fork instead of a ~25s cold boot.
 * Idempotent: returns `{ pid, reused: true }` immediately when a clean `ready` template exists.
 */
export async function ensureWarmNotebookKernel(app, { topic = 'procs', domain = 'os', wmTopic = 'wm', osTopic = 'os/desktop' } = {}) {
  const wm = await app.query(wmTopic, null).catch(() => null);
  let descriptorRef = wm?.apps?.[KERNEL_PROGRAM]?.descriptorRef ?? null;
  if (typeof descriptorRef !== 'string') {
    const pyJob = app.session?.authority?.latest?.()?.registers?.bindings?.get(osTopic)?.config?.jobs?.python3;
    descriptorRef = typeof pyJob === 'string' ? pyJob : pyJob?.descriptor ?? null;
  }
  if (typeof descriptorRef !== 'string' || !descriptorRef.startsWith('cas:sha256-')) {
    return { pid: null, skipped: 'no_kernel_program' };
  }
  const tplPid = `tpl-python-kernel-${descriptorRef.slice('cas:sha256-'.length, 'cas:sha256-'.length + 12)}`;
  const isClean = proc => {
    if (!record(proc) || proc.status !== 'waiting' || !['stdin', 'input'].includes(proc.waitReason)) return false;
    if (typeof proc.descriptorRef === 'string' && proc.descriptorRef !== descriptorRef) return false;
    if (proc.lastInput != null || proc.inbox?.length) return false;
    const frames = parseKernelFrames(proc.stdout ?? proc.stdoutDelta);
    return frames.length > 0 && frames.at(-1)?.type === 'ready' && !frames.some(f => f.type === 'execute_reply' || f.type === 'refused');
  };
  const existing = await app.query(topic, { query: 'get', arguments: { pid: tplPid } }).catch(() => null);
  if (isClean(existing)) return { pid: tplPid, step: existing.step ?? null, reused: true };
  if (existing && existing.status !== 'exited' && existing.status !== 'killed') {
    return { pid: tplPid, step: existing.step ?? null, reused: false, skipped: 'dirty' };
  }
  const tplPerms = { compute: 'writers', deliver: 'admins', signal: 'admins', fork: 'writers' };
  const apply = async updates => {
    const op = await app.submit({ domain, operationId: `kernel.prewarm.${crypto.randomUUID()}`, attest: true, updates });
    const done = await op.materialized();
    if (done.outcome !== 'accepted') throw refusal('kernel:refused', String(done.rejectionCode ?? 'prewarm refused'));
    await app.caughtUp?.();
    return app.query(topic, { query: 'get', arguments: { pid: tplPid } }).catch(() => null);
  };
  let proc = await apply(kernelUpdates.spawn({ topic, pid: tplPid, descriptorRef, permissions: tplPerms }));
  for (let q = 1; !isClean(proc) && q < KERNEL_LIMITS.startQuanta; q++) {
    if (!proc || proc.status === 'exited' || proc.status === 'killed' || proc.status === 'waiting') break;
    proc = await apply(kernelUpdates.step({ topic, pid: tplPid }));
  }
  return { pid: tplPid, step: proc?.step ?? null, reused: false, ready: isClean(proc) };
}
