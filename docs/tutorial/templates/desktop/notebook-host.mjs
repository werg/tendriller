import { processTreeTopic } from '@chronolog/wasm-os/jobs';
// The Notebook window's kernel. Each run is one operation of an ordinary
// process on its root's topic (CPython running chronolog_kernel), executed by
// the browser that runs the cell and submitted with the kernel state it read.
// Peers see the recorded outputs in the shared notebook and may re-execute the
// operation. Nothing here hosts a kernel: between runs the process is a
// checkpoint in the log, and any member's browser can take the next run.
import { KERNEL_LIMITS, createKernelSession, interrupted, isCleanKernelTemplate, kernelBasis, kernelPending, kernelPid, kernelPointAt, kernelRunReply, kernelUpdates, parseKernelFrames, sameKernelState, waitingForHttp } from '@chronolog/wasm-os/notebook-kernel';
import { isCleanTemplateProcess } from '@chronolog/wasm-os/proc-templates';
import { failsAlways } from '@chronolog/wasm-os/step-refusals';
import { externalizeOutputs, outputValue } from '@chronolog/wasm-os/notebook-outputs';
import { downloadProgress } from './download-progress.mjs';
import { friendlyError } from './friendly-failures.mjs';

/** @typedef {import('./desktop-store.mjs').DesktopWindow} DesktopWindow */
/** @typedef {import('@chronolog/wasm-os/notebook-kernel').KernelProc} KernelProc */
/** A run as the process tree records it: `source` and `reply` are digests, `replyRef` in place of `reply` the blob of a long
 * one (Chronolog OS kernel-runs.mjs, which it does not export).
 * @typedef {{ id: string, operation: string | null, author: string, fact: string, source: string, reply?: string, replyRef?: string }} RecordedRun */
/** Answers a process with all its last step printed (Chronolog OS `stepOutputReader`). @typedef {ReturnType<typeof import('@chronolog/wasm-os/run-output').stepOutputReader>} OutputReader */
/** @typedef {import('@chronolog/wasm-os/notebook-kernel').KernelProcs} KernelProcs */
/** @typedef {import('@chronolog/wasm-os/notebook-kernel').KernelName} KernelName */
/** @typedef {import('@chronolog/wasm-os/notebook-kernel').KernelUpdate} KernelUpdate */
/** @typedef {import('@chronolog/wasm-os/notebook-kernel').KernelTransport} KernelTransport */
/** @typedef {import('@chronolog/wasm-os/notebook-kernel').KernelReply} KernelReply */
/** @typedef {import('@chronolog/wasm-os/notebook-kernel').KernelStream} KernelStream */
/** @typedef {import('@chronolog/wasm-os/notebook-kernel').KernelError} KernelError */
/** @typedef {import('@chronolog/wasm-os/notebook-kernel').OnKernelProgress} OnKernelProgress */
/** How a run's progress reaches the cell: what the kernel reports, or what this host does first. @typedef {(progress: Parameters<OnKernelProgress>[0] | { stage: string, message: string }) => void} OnProgress */
/** @typedef {'shared' | 'private'} Mode where a window's kernel lives */
/**
 * The app's request, its fields checked (`kernelRequest`).
 * @typedef {{ op: 'output', mime: string, ref: { path: string, sha256: string, bytes: number } } |
 *   { op: 'trust', pid: string, request: string, outputs: string | null, source: string | null } |
 *   { op: 'end-comparisons' | 'sweep-comparisons' | 'warm-template' } |
 *   { op: 'end-as-of', cell: string } |
 *   { op: 'status', pid: string } |
 *   { op: 'continue', pid: string, maxQuanta: number, requestId?: string, cell?: string } |
 *   { op: 'execute-as-of', cell: string, source: string, named: KernelName, minutesAgo: number } |
 *   { op: 'execute', cell: string, source: string, intent: string, named: KernelName | null, maxQuanta?: number, stream?: boolean }} KernelRequest
 */
/** @typedef {{ outcome?: string, reason?: string, rejectionCode?: string }} Outcome one update of a preview */
/** What the sandbox preview of an operation answers. @typedef {{ outcomes?: Outcome[], states?: Record<string, { procs?: KernelProcs, driveOutput?: { commands?: unknown[] } } | undefined> } | null | undefined} Preview */
/** @typedef {{ operationId: string, authorTimeMs: number, signal?: AbortSignal }} SubmitOptions */
/** @typedef {{ operationId: string, at: number }} SignedRun */
/** What the desktop's trust badge of a run is read from. @typedef {{ signerKey: string | null, factId: string | null, mine: boolean, output: string }} RunEvidence */
/** @typedef {{ pid: string, permissions: object }} Template */
/** @typedef {{ by: string, cell: string | null, at: number, starting: boolean }} LocalRun */
/** A run another device reports over signals. @typedef {LocalRun & { peerId: string, seenAt: number }} RemoteRun */
/** @typedef {import('@tendriller/core/browser-owner').BrowserPageSession['signals']} PageSignals */
/** Hears a kernel's status (`liveStatus`). @typedef {(status: Record<string, unknown>) => unknown} StatusListener */

export const NOTEBOOK_APP = 'notebook';
export const NOTEBOOK_SIGNAL_FORMAT = 'chronolog-notebook-activity/v1';
// The activity of one kernel is disposable. Only the durable reducer can
// accept a step. Presence in this group grants no read or write permission.
// The machine registers the CPython kernel program under this name (wm.apps).
export const KERNEL_PROGRAM = 'python-kernel';
const intents = new Set(['run', 'run-anyway', 'restore']);
/** @returns {value is Record<string, unknown>} */
function record(/** @type {unknown} */ value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
const refusal = (/** @type {string} */ code, /** @type {string} */ message, /** @type {Partial<KernelError> & { head?: unknown }} */ extra = {}) => Object.assign(Error(message), { code, ...extra });
const OUTPUT_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/svg+xml']);
const PID = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,64}$/u;
// How far back "as of" may reach: the kernel keeps a bounded history of its states anyway.
const AS_OF_MAX_MINUTES = 24 * 60;
const MAX_COOP_QUANTA = 16;

/** The app's request crosses an opaque sandbox: accept only its plain fields. @returns {KernelRequest} */
export function kernelRequest(/** @type {unknown} */ request) {
  if (!record(request)) throw refusal('kernel:invalid_request', 'Unknown kernel request.');
  if (request.op === 'output') {
    const { mime, path, sha256, bytes } = request;
    if (!OUTPUT_MIMES.has(/** @type {string} */ (mime)) || typeof path !== 'string' || !/^\/shared\/\.notebook-outputs\/[a-f0-9]{64}\.[a-z]{3}$/u.test(path) ||
        !/^[a-f0-9]{64}$/u.test(/** @type {string} */ (sha256 ?? '')) || !Number.isSafeInteger(bytes) || /** @type {number} */ (bytes) < 0)
      throw refusal('kernel:invalid_request', 'The notebook names an invalid stored output.');
    // Checked above: `has` and `test` answer true only for the right types
    return { op: 'output', mime: /** @type {string} */ (mime), ref: { path, sha256: /** @type {string} */ (sha256), bytes: /** @type {number} */ (bytes) } };
  }
  if (request.op === 'trust') {
    // A cell's run: the kernel and request it names, and digests of what the cell shows now
    const name = (/** @type {unknown} */ value) => typeof value === 'string' && value.length > 0 && value.length <= 128;
    const digest = (/** @type {unknown} */ value) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value) ? value : null;
    if (!name(request.pid) || !name(request.request))
      throw refusal('kernel:invalid_request', 'The notebook names no run.');
    return { op: 'trust', pid: /** @type {string} */ (request.pid), request: /** @type {string} */ (request.request), outputs: digest(request.outputs), source: digest(request.source) };
  }
  if (request.op === 'end-comparisons' || request.op === 'sweep-comparisons' || request.op === 'warm-template') return { op: request.op };
  if (request.op === 'end-as-of') {
    if (typeof request.cell !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/u.test(request.cell))
      throw refusal('kernel:invalid_request', 'The notebook names an invalid cell.');
    return { op: 'end-as-of', cell: request.cell };
  }
  if (request.op === 'status') {
    if (!PID.test(/** @type {string} coerced by `test` */ (request.pid ?? ''))) throw refusal('kernel:invalid_request', 'The notebook names an invalid kernel.');
    return { op: 'status', pid: /** @type {string} */ (request.pid) };
  }
  if (request.op === 'continue') {
    if (!PID.test(/** @type {string} coerced by `test` */ (request.pid ?? ''))) throw refusal('kernel:invalid_request', 'The notebook names an invalid kernel.');
    const maxQuanta = /** @type {number} checked below */ (request.maxQuanta === undefined ? 8 : request.maxQuanta);
    if (!Number.isSafeInteger(maxQuanta) || maxQuanta < 1 || maxQuanta > MAX_COOP_QUANTA)
      throw refusal('kernel:invalid_request', 'Invalid cooperative step limit.');
    return {
      op: 'continue', pid: /** @type {string} */ (request.pid), maxQuanta,
      ...(typeof request.requestId === 'string' && request.requestId.length <= 128 && { requestId: request.requestId }),
      ...(typeof request.cell === 'string' && /^[a-zA-Z0-9-_]{1,64}$/u.test(request.cell) && { cell: request.cell }),
    };
  }
  if (request.op !== 'execute' && request.op !== 'execute-as-of') throw refusal('kernel:invalid_request', 'Unknown kernel request.');
  const { cell, source, named = null, intent = 'run', maxQuanta, stream } = request;
  if (typeof cell !== 'string' || !/^[a-zA-Z0-9-_]{1,64}$/u.test(cell)) throw refusal('kernel:invalid_request', 'The request names no cell.');
  if (typeof source !== 'string' || source.length > KERNEL_LIMITS.source) throw refusal('kernel:source_limit', 'The cell is too long to run.');
  if (!intents.has(/** @type {string} */ (intent))) throw refusal('kernel:invalid_request', 'Unknown run intent.');
  if (named !== null && (!record(named) || typeof named.pid !== 'string' || typeof named.window !== 'string'))
    throw refusal('kernel:invalid_request', 'The notebook names an invalid kernel.');
  const quanta = /** @type {number | undefined} checked here */ (maxQuanta);
  if (quanta !== undefined && (!Number.isSafeInteger(quanta) || quanta < 1 || quanta > MAX_COOP_QUANTA))
    throw refusal('kernel:invalid_request', 'Invalid cooperative step limit.');
  if (request.op === 'execute-as-of') {
    const { minutesAgo } = request;
    if (named === null) throw refusal('kernel:invalid_request', 'Run a cell first: there is no kernel to go back in.');
    const minutes = /** @type {number} checked here */ (minutesAgo);
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > AS_OF_MAX_MINUTES)
      throw refusal('kernel:invalid_request', 'Choose a time within the last day.');
    // `pid` and `window` were checked above; the kernel session checks the state it names
    return { op: 'execute-as-of', cell, source, named: /** @type {KernelName} */ (named), minutesAgo: minutes };
  }
  return {
    op: 'execute', cell, source, intent: /** @type {string} */ (intent), named: /** @type {KernelName | null} */ (named),
    ...(quanta !== undefined && quanta > 1 && { maxQuanta: quanta }),
    ...(stream === true && { stream: true }),
  };
}

// What a result's trust badge reads of this browser's work (`trustBadge`): steps it ran, ran again, checked
// a proof of, found different, or still waits for. A step it merely trusts names no check of its own, and a
// fact folded or a step claimed changes no badge, so neither counts here.
const CHECK_COUNTERS = ['executedSteps', 'verifiedSteps', 'provenSteps', 'overturnedSteps', 'pendingSteps'];

/**
 * Tells `onChange` when what this browser checked may have changed. `poke()` says the log changed: the
 * counters (`costs()`: `session.costs()`) are read once it has been quiet for `delayMs`, and a change in
 * any of `CHECK_COUNTERS` calls `onChange`. `checked()` says a Verify or proof check ended, which calls
 * `onChange` whatever it found. The first reading only sets what later ones are compared with.
 * @param {{ costs: () => unknown, onChange: () => void, delayMs?: number, setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>, clearTimer?: (timer: ReturnType<typeof setTimeout>) => void }} options
 * @returns {{ poke(): void, checked(): void, stop(): void }}
 */
export function createTrustWatch({ costs, onChange, delayMs = 1500, setTimer = setTimeout, clearTimer = clearTimeout }) {
  let mark = /** @type {string | null} */ (null), timer = /** @type {ReturnType<typeof setTimeout> | null} */ (null), stopped = false;
  const read = async () => {
    const now = /** @type {Record<string, unknown> | null | undefined} */ (await costs());
    return CHECK_COUNTERS.map(name => (Number.isFinite(now?.[name]) ? /** @type {Record<string, unknown>} finite, so there */ (now)[name] : '-')).join('|');
  };
  const look = async () => {
    timer = null;
    if (stopped) return;
    let now;
    try { now = await read(); } catch { return; }
    const was = mark;
    mark = now;
    if (was !== null && was !== now && !stopped) onChange();
  };
  const cancel = () => { if (timer !== null) clearTimer(timer); timer = null; };
  return {
    poke() {
      if (stopped) return;
      cancel();
      timer = setTimer(() => { void look(); }, delayMs);
    },
    checked() {
      if (stopped) return;
      cancel();
      onChange();
      // What the check changed is not news again at the next look
      void read().then(now => { mark = now; }, () => {});
    },
    stop() { stopped = true; cancel(); },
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
 *   printed(mode)                  answers a process with all its last step printed, for a reply longer than its record keeps
 *   who(mode)                      the display name of the person running cells here
 *   trust(mode, { signerKey, factId, mine, output })  the Desktop's trust badge of a signed run: { state, label, tone?, detail? }.
 *                                  The run is the process tree's record of it (kernel-runs.mjs), never the notebook's
 *                                  word; `output` compares the cell with the run's reply: matches, earlier, differs,
 *                                  unchecked (some of it is not on this device) or pending (no reply yet)
 *   checks                         { costs(), onChecked(fn), delayMs? }: what this browser has checked (`demand.costs`) and when a Verify or
 *                                  proof check ends; the notebook is told to ask for its trust badges again when that changes
 *   now()                          the time, for "as of" (Date.now)
 *   list(mode)                     every process, { [pid]: proc } (to find comparisons left running)
 *   deviceKey(mode)                this device's signing key, as forks record it in `ownerKey`
 *   onContentProgress(mode, fn)    the session's cold-read progress ({ ref, received, total?, done }) => unsubscribe
 */
const NO_FETCHES = Object.freeze({ requests: 0, wheels: [], bytes: 0, waiting: null, failed: [] });
/**
 * @param {object} options
 * @param {() => Record<string, unknown> | null | undefined} options.programs
 * @param {(mode: Mode, pid: string) => Promise<{ proc?: KernelProc | null }>} options.read
 * @param {(mode: Mode, submission: { updates: KernelUpdate[], selectProcess: { topic: string, pid: unknown } } & SubmitOptions) => Promise<Preview>} options.simulate
 * @param {(mode: Mode, updates: KernelUpdate[], options: SubmitOptions & { attest: true }) => unknown} options.submit
 * @param {() => Promise<{ compute?: unknown, fork?: unknown } | null | undefined>} [options.permissions]
 * @param {string} [options.topic]
 * @param {(mode: Mode, pid: unknown) => string} [options.topicFor]
 * @param {(mode: Mode, pid: unknown, topic: string) => unknown} [options.onTree]
 * @param {((mode: Mode, files: { path: string, bytes: Uint8Array, mediaType: string }[]) => unknown) | null} [options.writeFiles]
 * @param {((mode: Mode, path: string) => Promise<unknown>) | null} [options.readFile]
 * @param {(mode: Mode) => OutputReader} [options.printed]
 * @param {(mode: Mode) => string | null | undefined | Promise<string | null | undefined>} [options.who]
 * @param {((mode: Mode, run: RunEvidence) => Promise<{ state: unknown, label: unknown, tone?: unknown, detail?: unknown, signer?: unknown } | null | undefined>) | null} [options.trust]
 * @param {{ costs: () => unknown, onChecked?: (fn: () => void) => unknown, delayMs?: number } | null} [options.checks]
 * @param {() => number} [options.now]
 * @param {((mode: Mode) => Promise<Record<string, Partial<KernelProc>> | null | undefined>) | null} [options.list]
 * @param {((mode: Mode) => unknown) | null} [options.deviceKey]
 * @param {(error: unknown, operation: string) => unknown} [options.onError]
 * @param {((mode: Mode, listener: (read: { ref: string, received: number, total?: number | null, done?: boolean }) => void) => (() => void) | null | undefined) | null} [options.onContentProgress]
 * @param {PageSignals | null} [options.signals]
 * @param {(pid: string) => string} [options.rootPidFor]
 * @param {boolean | (() => boolean)} [options.autoCoprocess]
 * @param {number} [options.leaseMs]
 */
export function notebookKernels({ programs, read, simulate, submit, permissions = async () => undefined, topic = 'procs', topicFor = () => topic, onTree = () => {},
  writeFiles = null, readFile = null, printed = () => async proc => proc, who = () => null, trust = null, checks = null, now = () => Date.now(), list = null, deviceKey = null,
  onError = (error, operation) => console.warn(operation, error),
  onContentProgress = null, signals = null, rootPidFor = pid => pid, autoCoprocess = false, leaseMs = 2500 }) {
  // The operations this tab signed: its device ran them.
  /** @type {Set<unknown>} */
  const signedHere = new Set();
  // Counts the changes of what this browser checked (`kernelFor.trustChanged`): the status it pushes carries
  // it, and a notebook that sees it move asks for the trust badges it holds again
  let trustEpoch = 0;
  // Runs a notebook named whose record had not reached this tab: a notebook's text and its kernel's
  // record come in separate facts, in either order. The badge is asked for again when one arrives.
  /** @type {Map<string, { mode: Mode, pid: string, request: string }>} by `${mode}:${pid}:${request}` */
  const awaitedRuns = new Map();
  const AWAITED_RUNS_KEPT = 256;
  const runOf = async (/** @type {Mode} */ mode, /** @type {string} */ pid, /** @type {string} */ request) => {
    const runs = /** @type {{ kernelRuns?: RecordedRun[] } | null | undefined} */ ((await read(mode, pid))?.proc)?.kernelRuns;
    return (Array.isArray(runs) ? runs : []).find(item => item?.id === request) ?? null;
  };
  /** @type {Map<Mode, OutputReader>} */
  const outputs = new Map();
  const outputOf = (/** @type {Mode} */ mode) => {
    const reader = outputs.get(mode) ?? printed(mode);
    outputs.set(mode, reader);
    return reader;
  };
  // The digests of long replies, which are read from their blobs
  /** @type {Map<string, string>} by `${replyRef}:${request}` */
  const longReplies = new Map();
  const replyOf = async (/** @type {Mode} */ mode, /** @type {RecordedRun} */ run) => {
    const key = `${run.replyRef}:${run.id}`;
    const reply = longReplies.get(key) ?? await kernelRunReply(run, outputOf(mode));
    if (run.replyRef !== undefined && reply !== null) {
      longReplies.set(key, reply);
      if (longReplies.size > AWAITED_RUNS_KEPT) longReplies.delete(/** @type {string} not empty */ (longReplies.keys().next().value));
    }
    return reply;
  };
  // Active local runs and ephemeral peer runs received over session.signals (Freedoom-style presence).
  /** @type {Map<string, LocalRun>} by `${mode}:${pid}` or `${mode}:win:${winId}` */
  const activeRuns = new Map();
  /** @type {Map<string, RemoteRun>} by pid or `win:${winId}` */
  const remoteRuns = new Map();
  /** @type {Map<string, { peerId: string, by: string, step: unknown, leaseUntil: number }>} by pid */
  const remoteLeases = new Map();
  /** @type {Map<string, { address: string, controller: AbortController }>} by pid */
  const watchedSignals = new Map();
  /** @type {Map<string, { address: string, controller: AbortController }>} by window id */
  const watchedWinSignals = new Map();
  /** @type {Map<string, Set<StatusListener>>} by `${mode}:${pid}` */
  const statusListeners = new Map();
  /** @type {Map<string, Set<{ fn: StatusListener, pid: string | null }>>} by `${mode}:${winId}` */
  const winStatusListeners = new Map();
  /** @type {Map<string, { readonly active: boolean, tick: () => unknown, stop: () => void }>} by pid */
  const coprocessors = new Map();
  const localPeerId = 'peer-' + (globalThis.crypto?.randomUUID?.() ?? String(Math.random())).slice(0, 8);
  const REMOTE_TTL_MS = 30_000;
  const RUN_HEARTBEAT_MS = 8_000;
  const notebookWindowTopic = (/** @type {unknown} */ winId) => {
    const clean = String(winId ?? '').replace(/[^A-Za-z0-9_.:-]/gu, '_').slice(0, 120);
    return clean ? `notebook/${clean}` : null;
  };

  function backupDelayMs(/** @type {unknown} */ step) {
    let h = 2166136261 >>> 0;
    const s = `${localPeerId}:${step ?? 0}`;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return 40 + (h % 161);
  }

  function extractLiveStreams(/** @type {KernelProc | null} */ proc) {
    /** @type {KernelStream[]} */
    const streams = [];
    let activeCell = /** @type {string | null} */ (null);
    if (!record(proc)) return { streams, activeCell };
    const frames = parseKernelFrames(proc.stdout ?? proc.stdoutDelta);
    let lastTerminal = -1;
    for (let i = frames.length - 1; i >= 0; i--) {
      if (frames[i].type === 'ready' || frames[i].type === 'execute_reply' || frames[i].type === 'refused') {
        lastTerminal = i;
        break;
      }
    }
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

  async function pushStatus(/** @type {Mode} */ mode, /** @type {string} */ pid) {
    const listeners = statusListeners.get(`${mode}:${pid}`);
    /** @type {{ winId: string, entry: { fn: StatusListener, pid: string | null } }[]} */
    const winEntries = [];
    for (const [key, set] of winStatusListeners) {
      if (!key.startsWith(`${mode}:`)) continue;
      for (const entry of set) if (entry.pid === pid) winEntries.push({ winId: key.slice(mode.length + 1), entry });
    }
    if ((!listeners || listeners.size === 0) && winEntries.length === 0) return;
    const status = await liveStatus(mode, pid).catch(error => {
      onError(error, 'Reading notebook status');
      return null;
    });
    if (!status) return;
    const called = new Set();
    for (const { winId, entry } of winEntries) {
      called.add(entry.fn);
      const merged = status.running ? status : { ...status, running: currentRunner(mode, pid, winId) };
      try { entry.fn(merged); } catch (error) { onError(error, 'Updating notebook status'); }
    }
    if (listeners) {
      for (const fn of [...listeners]) {
        if (called.has(fn)) continue;
        try { fn(status); } catch (error) { onError(error, 'Updating notebook status'); }
      }
    }
  }

  async function pushWindowStatus(/** @type {Mode} */ mode, /** @type {string} */ winId) {
    const set = winStatusListeners.get(`${mode}:${winId}`);
    if (!set || set.size === 0) return;
    for (const entry of [...set]) {
      const status = entry.pid
        ? await liveStatus(mode, entry.pid, winId).catch(error => { onError(error, 'Reading notebook status'); return null; })
        : {
          state: 'missing', pid: null, step: null, checkpointRoot: null, incarnation: null, ownerKey: null,
          canContinue: false, waitingForOtherOwner: false, waiting: null, running: currentRunner(mode, null, winId), trustEpoch,
        };
      if (!status) continue;
      try { entry.fn(status); } catch (error) { onError(error, 'Updating notebook status'); }
    }
  }

  function mayAutoCoprocess() {
    return typeof autoCoprocess === 'function' ? Boolean(autoCoprocess()) : Boolean(autoCoprocess);
  }

  function ensureAutoCoprocessor(/** @type {string} */ pid) {
    if (!mayAutoCoprocess() || !PID.test(pid ?? '') || coprocessors.has(pid)) return;
    let stopped = false;
    let stepping = false;
    let reading = false;
    let pending = false;
    const controller = new AbortController();
    let stepsTaken = 0;
    /** The kernel state whose next step its program always fails: not submitted again, though the page updates. @type {ReturnType<typeof kernelBasis>} */
    let failed = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer = null;
    const clear = () => { if (timer !== null) { clearTimeout(timer); timer = null; } };
    const schedule = (/** @type {number} */ ms) => {
      if (stopped) return;
      clear();
      timer = setTimeout(() => { timer = null; void tick(); }, Math.max(0, ms));
    };
    const tick = async () => {
      if (stopped || stepping || !mayAutoCoprocess() || activeRuns.has('shared:' + pid)) return;
      if (reading) { pending = true; return; }
      reading = true;
      let proc;
      try { proc = (await read('shared', pid))?.proc; }
      catch (error) { if (!stopped) onError(error, 'Reading shared kernel'); return; }
      finally {
        reading = false;
        if (pending) { pending = false; schedule(0); }
      }
      if (stopped || stepping || !mayAutoCoprocess() || activeRuns.has('shared:' + pid)) return;
      if (!proc || proc.status !== 'yielded') {
        remoteLeases.delete(pid);
        stepsTaken = 0;
        return;
      }
      if (stepsTaken >= MAX_COOP_QUANTA || sameKernelState(failed, kernelBasis(proc, pid))) return;
      const lease = remoteLeases.get(pid);
      const t = now();
      if (lease && lease.step === proc.step && t < lease.leaseUntil) {
        schedule((lease.leaseUntil - t) + backupDelayMs(proc.step));
        return;
      }
      stepping = true;
      try {
        const by = (await who('shared')) ?? 'peer';
        if (stopped || !mayAutoCoprocess() || activeRuns.has('shared:' + pid)) return;
        const claimedStep = proc.step;
        sendSignal(pid, { status: 'stepping', step: claimedStep, by });
        void pushStatus('shared', pid);
        const tx = transport('shared');
        const nextProcs = await tx.apply(kernelUpdates.step({ topic, pid }), {
          expected: kernelBasis(proc, pid),
          signal: controller.signal,
          check: () => {},
        });
        const next = nextProcs?.[pid] ?? (await read('shared', pid)).proc ?? null;
        stepsTaken += 1;
        void pushStatus('shared', pid);
        if (next?.status === 'yielded' && !stopped) schedule(0);
        else sendSignal(pid, { status: 'idle', step: next?.step ?? claimedStep, by });
      } catch (error) {
        if (/** @type {KernelError | null | undefined} */ (error)?.code === 'kernel:stale' && !stopped) schedule(0);
        else if (!stopped) {
          if (failsAlways(/** @type {Error} */ (error))) failed = kernelBasis(proc, pid);
          onError(error, 'Stepping shared kernel');
        }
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
        controller.abort();
        clear();
        coprocessors.delete(pid);
      },
    };
    coprocessors.set(pid, handle);
    void tick();
  }

  function watchSignal(/** @type {string} */ pid) {
    if (!signals?.available || typeof signals.subscribe !== 'function' || !pid) return;
    const previous = watchedSignals.get(pid);
    let address;
    try { address = processTreeTopic(rootPidFor(pid)); } catch (error) { onError(error, 'Opening notebook activity'); }
    if (previous?.address === address) return;
    if (previous) {
      previous.controller.abort();
      watchedSignals.delete(pid);
      remoteRuns.delete(pid);
      remoteLeases.delete(pid);
    }
    if (!address) return;
    const watch = { address, controller: new AbortController() };
    watchedSignals.set(pid, watch);
    (async () => {
      try {
        for await (const frame of signals.subscribe({ topics: [address], signal: watch.controller.signal })) {
          if (watch.controller.signal.aborted) break;
          const p = frame?.payload;
          if (!record(p) || p.format !== NOTEBOOK_SIGNAL_FORMAT || p.pid !== pid) continue;
          if (typeof p.peerId !== 'string' || !p.peerId || p.peerId.length > 64 || p.peerId === localPeerId) continue;
          if (p.status === 'running' && typeof p.by === 'string') {
            remoteRuns.set(pid, {
              peerId: p.peerId,
              by: p.by.slice(0, 64),
              cell: typeof p.cell === 'string' ? p.cell : null,
              starting: p.starting === true,
              at: Number.isSafeInteger(p.startedAt) ? /** @type {number} */ (p.startedAt) : now(),
              seenAt: now(),
            });
          } else if (p.status === 'stepping' && Number.isSafeInteger(p.step)) {
            remoteLeases.set(pid, {
              peerId: p.peerId,
              by: String(p.by ?? 'someone').slice(0, 64),
              step: p.step,
              leaseUntil: now() + leaseMs,
            });
          } else if (p.status === 'idle') {
            if (remoteRuns.get(pid)?.peerId === p.peerId) remoteRuns.delete(pid);
            if (remoteLeases.get(pid)?.peerId === p.peerId) remoteLeases.delete(pid);
            coprocessors.get(pid)?.tick();
          } else continue;
          void pushStatus('shared', pid);
        }
      } catch (error) {
        if (!watch.controller.signal.aborted) onError(error, 'Receiving notebook activity');
      }
      finally {
        if (watchedSignals.get(pid) === watch) watchedSignals.delete(pid);
      }
    })();
  }

  function watchWindowSignal(/** @type {string} */ winId) {
    if (!signals?.available || typeof signals.subscribe !== 'function' || !winId) return;
    const address = notebookWindowTopic(winId);
    if (!address || watchedWinSignals.get(winId)?.address === address) return;
    const watch = { address, controller: new AbortController() };
    watchedWinSignals.set(winId, watch);
    const winKey = `win:${winId}`;
    (async () => {
      try {
        for await (const frame of signals.subscribe({ topics: [address], signal: watch.controller.signal })) {
          if (watch.controller.signal.aborted) break;
          const p = frame?.payload;
          if (!record(p) || p.format !== NOTEBOOK_SIGNAL_FORMAT || p.winId !== winId) continue;
          if (typeof p.peerId !== 'string' || !p.peerId || p.peerId.length > 64 || p.peerId === localPeerId) continue;
          if (p.status === 'running' && typeof p.by === 'string') {
            const info = {
              peerId: p.peerId,
              by: p.by.slice(0, 64),
              cell: typeof p.cell === 'string' ? p.cell : null,
              starting: p.starting === true,
              at: Number.isSafeInteger(p.startedAt) ? /** @type {number} */ (p.startedAt) : now(),
              seenAt: now(),
            };
            remoteRuns.set(winKey, info);
            if (typeof p.pid === 'string' && PID.test(p.pid)) remoteRuns.set(p.pid, info);
          } else if (p.status === 'idle') {
            if (remoteRuns.get(winKey)?.peerId === p.peerId) remoteRuns.delete(winKey);
            if (typeof p.pid === 'string' && remoteRuns.get(p.pid)?.peerId === p.peerId) remoteRuns.delete(p.pid);
          } else continue;
          void pushWindowStatus('shared', winId);
          if (typeof p.pid === 'string' && PID.test(p.pid)) void pushStatus('shared', p.pid);
        }
      } catch (error) {
        if (!watch.controller.signal.aborted) onError(error, 'Receiving notebook activity');
      } finally {
        if (watchedWinSignals.get(winId) === watch) watchedWinSignals.delete(winId);
      }
    })();
  }

  function sendSignal(/** @type {string | null} */ pid, /** @type {Record<string, unknown>} */ payload, /** @type {{ winId?: string | null }} */ { winId = null } = {}) {
    if (!signals?.available || typeof signals.send !== 'function') return;
    /** @type {Set<string>} */
    const topics = new Set();
    if (pid) {
      try { topics.add(processTreeTopic(rootPidFor(pid))); } catch (error) { onError(error, 'Sending notebook activity'); }
    }
    const winTopic = winId ? notebookWindowTopic(winId) : null;
    if (winTopic) topics.add(winTopic);
    for (const address of topics) {
      void Promise.resolve().then(() => signals.send(address, {
        ...payload, format: NOTEBOOK_SIGNAL_FORMAT,
        ...(pid ? { pid } : {}),
        ...(winId ? { winId } : {}),
        peerId: localPeerId,
      })).catch(error => onError(error, 'Sending notebook activity'));
    }
  }

  function currentRunner(/** @type {Mode} */ mode, /** @type {string | null} */ pid, /** @type {string | null} */ winId = null) {
    const local = (pid ? activeRuns.get(`${mode}:${pid}`) : null) ?? (winId ? activeRuns.get(`${mode}:win:${winId}`) : null);
    if (local) return { by: local.by, cell: local.cell, at: local.at, ...(local.starting ? { starting: true } : {}), mine: true };
    if (mode !== 'shared') return null;
    const keys = [pid, winId ? `win:${winId}` : null].filter(Boolean);
    for (const key of /** @type {string[]} */ (keys)) {
      const remote = remoteRuns.get(key);
      if (!remote) continue;
      if (now() - (remote.seenAt ?? remote.at) <= REMOTE_TTL_MS) {
        return { by: remote.by, cell: remote.cell, at: remote.at, ...(remote.starting ? { starting: true } : {}), mine: false };
      }
      remoteRuns.delete(key);
    }
    return null;
  }

  async function liveStatus(/** @type {Mode} */ mode, /** @type {string | null} */ pid, /** @type {string | null} */ winId = null) {
    return { ...(await kernelStatus(mode, pid, winId)), trustEpoch };
  }

  async function kernelStatus(/** @type {Mode} */ mode, /** @type {string | null} */ pid, /** @type {string | null} */ winId = null) {
    const proc = pid ? ((await read(mode, pid)).proc ?? null) : null;
    if (mode === 'shared' && pid && (statusListeners.has(`shared:${pid}`) || [...winStatusListeners.values()].some(set => [...set].some(e => e.pid === pid)))) {
      // `read()` may have discovered the warm template's `proc-tree/tpl-*` topic for a forked kernel.
      watchSignal(pid);
    }
    if (!record(proc)) {
      return { state: 'missing', pid: pid ?? null, step: null, checkpointRoot: null, incarnation: null, ownerKey: null,
        canContinue: false, waitingForOtherOwner: false, waiting: null, running: currentRunner(mode, pid, winId) };
    }
    // A process was read, so it has a pid
    const found = /** @type {string} */ (pid);
    const basis = kernelBasis(proc, found);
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
        waiting = decodeURIComponent(String(lastFetch.url).split(/[?#]/u)[0].split('/').filter(Boolean).at(-1) ?? /** @type {string} */ (lastFetch.url));
      }
    }
    const { streams, activeCell } = (isYielded || isHttp || isPipe) ? extractLiveStreams(proc) : { streams: [], activeCell: null };
    const localCoop = mode === 'shared' && coprocessors.get(found)?.active ? { by: 'this device' } : null;
    const remoteLease = mode === 'shared' && remoteLeases.get(found);
    const activeRemoteCoop = remoteLease && remoteLease.step === basis?.step && now() < remoteLease.leaseUntil
      ? { by: remoteLease.by } : null;
    if (mode === 'shared' && isYielded && statusListeners.has('shared:' + pid)) ensureAutoCoprocessor(found);
    return {
      state, pid: basis?.pid ?? pid, step: basis?.step ?? null, checkpointRoot: basis?.checkpointRoot ?? null,
      incarnation: basis?.incarnation ?? null, ownerKey, canContinue: isYielded && !kernelPending(proc), waitingForOtherOwner, waiting,
      running: currentRunner(mode, pid, winId),
      ...(localCoop || activeRemoteCoop ? { coprocessing: localCoop ?? activeRemoteCoop } : {}),
      ...(streams.length > 0 ? { streams, ...(activeCell && { activeCell }) } : {}),
    };
  }

  const waitForProcessCatchup = async (/** @type {Mode} */ mode, /** @type {{ pid: string, step?: number | null, incarnation?: number | null, checkpointRoot?: string | null }} */ expected, /** @type {AbortSignal | null} */ signal) => {
    if (mode !== 'shared' || !expected?.pid) return null;
    let proc = (await read(mode, expected.pid)).proc ?? null;
    if (sameKernelState(kernelBasis(proc, expected.pid), expected)) return proc;
    // If the shared notebook checkpoint (`wm`) arrived slightly ahead of the kernel's
    // `proc-tree/*` topic, wait briefly for `proc-tree` to catch up instead of throwing a
    // false `kernel:stale` ("the kernel moved on"). Never wait if `proc` has already moved ahead.
    const wantStep = Number(expected.step ?? 0);
    const deadline = now() + 5000;
    while (!signal?.aborted && (!proc || (proc.step ?? 0) < wantStep) && now() < deadline) {
      await new Promise(/** @param {(value?: undefined) => void} resolve */ resolve => {
        const timer = setTimeout(resolve, 150);
        signal?.addEventListener?.('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      if (signal?.aborted) break;
      proc = (await read(mode, expected.pid)).proc ?? null;
      if (sameKernelState(kernelBasis(proc, expected.pid), expected)) return proc;
    }
    return proc;
  };

  /** @returns {Required<KernelTransport>} */
  function transport(/** @type {Mode} */ mode, /** @type {SignedRun[] | null} */ runs = null, /** @type {OnKernelProgress | null} */ onProgress = null, /** @type {Template | null} */ template = null) {
    const whole = async (/** @type {KernelProc | null} */ proc, options = {}) => (await outputOf(mode)(proc, options)) ?? null;
    const wholeOf = async (/** @type {KernelProcs} */ procs, /** @type {unknown} */ selected, options = {}) => {
      const pid = String(selected);
      const proc = await whole(procs[pid] ?? null, options);
      return proc === (procs[pid] ?? null) ? procs : { ...procs, [pid]: /** @type {KernelProc} */ (proc) };
    };
    return {
      async get(pid) { return whole((await read(mode, pid)).proc ?? null); },
      async apply(updates, { check, expected = null, signal = null }) {
        const args = updates[0].input.arguments;
        const topic = topicFor(mode, args.pid);
        updates = updates.map(update => ({ ...update, topic }));
        const proc = expected
          ? (mode === 'shared' ? await waitForProcessCatchup(mode, expected, signal) : (await read(mode, expected.pid)).proc)
          : null;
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
        // permissions. Restore the room/private policy right after `fork` (never
        // after `deliver`) on the fresh child, in the same atomic operation.
        if (template && args.pid === template.pid && updates[0].command === 'fork' &&
            !all.some(update => update.command === 'setPermissions')) {
          const setPerm = { topic, command: 'setPermissions', input: { command: 'setPermissions',
            arguments: { pid: args.childPid, permissions: template.permissions } } };
          all = [all[0], setPerm, ...all.slice(1)];
        }
        const positioned = all;
        // Interrupt aborts the run this device prepares: on a run lane a one-shot run stops at once,
        // and an aborted preview or write leaves nothing behind.
        const abortable = signal ? { signal } : {};
        let preview = await simulate(mode, { updates: all, selectProcess, ...options, ...abortable });
        const refused = (/** @type {Preview} */ result) => result?.outcomes?.length !== all.length || result.outcomes.find(item => item?.outcome !== 'accepted');
        const throwRefused = (/** @type {Preview} */ result) => {
          const rejected = result?.outcomes?.find(item => item?.outcome !== 'accepted' &&
            !['ATOMIC_FACT_ROLLED_BACK', 'ATOMIC_FACT_SKIPPED_AFTER_FAILURE'].includes(/** @type {string} */ (item?.reason ?? item?.rejectionCode)))
            ?? result?.outcomes?.find(item => item?.outcome !== 'accepted');
          const rawReason = String(rejected?.reason ?? rejected?.rejectionCode ?? 'The kernel operation was refused.');
          const friendly = friendlyError(rawReason);
          const message = friendly ? `${friendly.title} ${friendly.next} (${rawReason})` : rawReason;
          const forkOutcome = result?.outcomes?.[0];
          const forkItselfRefused = Boolean(
            template && args.pid === template.pid && updates[0].command === 'fork' &&
            forkOutcome?.outcome !== 'accepted' &&
            !['ATOMIC_FACT_ROLLED_BACK', 'ATOMIC_FACT_SKIPPED_AFTER_FAILURE'].includes(/** @type {string} */ (forkOutcome?.reason ?? forkOutcome?.rejectionCode))
          );
          throw refusal('kernel:refused', message, {
            reason: rawReason,
            templateForkRefused: forkItselfRefused,
          });
        };
        if (refused(preview)) throwRefused(preview);
        // A cell that wrote files under /mnt publishes them in the same operation.
        // `refused` passed the preview, so there is one
        if (/** @type {NonNullable<Preview>} */ (preview).states?.[topic]?.driveOutput?.commands?.length) {
          all = [...positioned, { topic: 'vfs', command: 'applyFrom', input: { command: 'applyFrom', arguments: { topic } } }];
          preview = await simulate(mode, { updates: all, selectProcess, ...options, ...abortable });
          if (refused(preview)) throwRefused(preview);
        }
        const procs = preview?.states?.[topic]?.procs ?? {};
        // A preview may keep no blob: a long reply is then read once the run is written
        check(await wholeOf(procs, selectProcess.pid, { localOnly: true }));
        // Interrupt: nothing was signed, so the kernel keeps its last checkpoint.
        if (signal?.aborted) throw interrupted();
        try {
          await submit(mode, all, { ...options, attest: true, ...abortable });
        } catch (cause) {
          const error = /** @type {Partial<KernelError> | null | undefined} */ (cause);
          if (signal?.aborted && (cause === signal.reason || error?.name === 'AbortError')) throw interrupted();
          if (cause instanceof Error && Object.isExtensible(cause)) {
            const tagged = /** @type {Error & { operationId?: unknown, phase?: string }} */ (cause);
            tagged.operationId ??= options.operationId;
            tagged.phase ??= 'submit';
          }
          // A lost acknowledgement can also leave a newer head. Only a
          // definitive ordering refusal establishes that this input lost.
          if (!['proc:input_moved', 'ASSUMPTION_FAILED'].includes(/** @type {string} */ (error?.code)) &&
              !['proc:input_moved', 'ASSUMPTION_FAILED'].includes(/** @type {string} */ (error?.reason))) throw cause;
          // The log refused the run's position: another run was accepted in between.
          const now = expected ? kernelBasis((await read(mode, expected.pid)).proc, expected.pid) : null;
          if (expected && !sameKernelState(now, expected)) throw refusal('kernel:stale', 'Another run was accepted first.', { head: now });
          throw cause;
        }
        runs?.push({ operationId: options.operationId, at: options.authorTimeMs });
        signedHere.add(options.operationId);
        try { onTree(mode, selectProcess.pid, topic); }
        catch (error) { onError(error, 'Tracking the committed kernel'); }
        // Both shared and local branches reuse the exact previewed fold under the same authorTimeMs,
        // so `procs` matches the committed state directly without a redundant round-trip query.
        return wholeOf(procs, selectProcess.pid);
      },
      // A cell that fetches (`%pip install`) waits for the owner's HTTP receipt; the owner's
      // device delivers it, and that step finishes the cell. If another peer owns the kernel,
      // notify the UI immediately so the user can fork onto their own kernel if the owner is offline.
      async settled(pid, { signal = null, onStep = null, fromStep = null } = {}) {
        let seen = /** @type {number | null | undefined} */ (fromStep);
        let warnedOtherOwner = false;
        const myKey = typeof deviceKey === 'function' ? await deviceKey(mode) : null;
        for (;;) {
          const proc = (await read(mode, pid)).proc ?? null;
          if (proc?.step !== seen) { seen = proc?.step; onStep?.(/** @type {KernelProc} the session reads a gone process as no progress */ (proc)); }
          if (!warnedOtherOwner && waitingForHttp(proc) && typeof myKey === 'string' && myKey &&
              typeof proc?.ownerKey === 'string' && proc.ownerKey && proc.ownerKey !== myKey) {
            warnedOtherOwner = true;
            const lastFetch = parseKernelFrames(proc.stdout ?? proc.stdoutDelta)
              .findLast(frame => frame.type === 'progress' && frame.event === 'fetch' && typeof frame.url === 'string');
            const waiting = lastFetch
              ? decodeURIComponent(String(lastFetch.url).split(/[?#]/u)[0].split('/').filter(Boolean).at(-1) ?? /** @type {string} */ (lastFetch.url))
              : null;
            const stuck = { requests: waiting ? 1 : 0, wheels: [], bytes: 0, waiting, failed: [], waitingForOtherOwner: true };
            onProgress?.(stuck);
          }
          // Waiting for the owner's HTTP receipt or for its processes, which this device's scheduler steps.
          if (!kernelPending(proc)) return whole(proc);
          if (signal?.aborted) throw interrupted();
          await new Promise(resolve => setTimeout(resolve, 250));
        }
      },
    };
  }

  // Plots go to the shared drive as files named by their sha256; the notebook keeps a reference.
  async function stored(/** @type {Mode} */ mode, /** @type {KernelReply} */ reply) {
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
  /** @type {Map<string, Map<string, string>>} by `${mode}:${window}`: each compared cell's fork */
  const comparisons = new Map();
  const comparisonsOf = (/** @type {Mode} */ mode, /** @type {DesktopWindow} */ win) => {
    const key = mode + ':' + win.id;
    if (!comparisons.has(key)) comparisons.set(key, new Map());
    return /** @type {Map<string, string>} set above */ (comparisons.get(key));
  };
  // A comparison's fork runs in a window of its own; the prefix keeps its pids apart from the
  // window's kernels however long the window id is.
  const asOfWindow = (/** @type {DesktopWindow} */ win) => `asof-${win.id}`;

  /**
   * The comparison forks a closed tab or a crash left running: processes this device forked
   * (`parentPid` and `ownerKey`, as the process tree recorded the fork) whose pid is in this
   * window's comparison namespace and that no comparison open in this tab owns.
   */
  async function leftComparisons(/** @type {Mode} */ mode, /** @type {DesktopWindow} */ win) {
    if (typeof list !== 'function' || typeof deviceKey !== 'function') return [];
    const key = await deviceKey(mode);
    if (typeof key !== 'string' || !key) return [];
    const prefix = kernelPid(asOfWindow(win), 'x').slice(0, -1);
    const open = new Set(comparisonsOf(mode, win).values());
    return Object.values((await list(mode)) ?? {}).filter(proc => record(proc) && typeof proc.pid === 'string' &&
      typeof proc.parentPid === 'string' && proc.ownerKey === key && proc.pid.startsWith(prefix) &&
      !['exited', 'killed'].includes(/** @type {string} */ (proc.status)) && !open.has(proc.pid)).map(proc => /** @type {string} filtered on it */ (proc.pid));
  }

  /** The descriptor of the machine's kernel program, when it has one. */
  const kernelDescriptor = () => /** @type {{ descriptorRef?: string } | null | undefined} */ (programs()?.[KERNEL_PROGRAM])?.descriptorRef;
  async function endComparison(/** @type {Mode} */ mode, /** @type {DesktopWindow} */ win, /** @type {string} */ cell) {
    const open = comparisonsOf(mode, win);
    const pid = open.get(cell);
    if (!pid) return false;
    const ended = await createKernelSession({ transport: transport(mode), window: asOfWindow(win),
      descriptorRef: kernelDescriptor() ?? null, topic }).end(pid);
    open.delete(cell);
    return ended;
  }

  // While a cell runs, what this device downloads for it (the Python image and packages a cold
  // kernel start reads) shows as bytes so far, out of a total only when every read declared one.
  // It stops listening once those reads are done, or when the cell ends.
  function watchDownloads(/** @type {Mode} */ mode, /** @type {OnProgress | null} */ report) {
    if (typeof onContentProgress !== 'function' || typeof report !== 'function') return { report, stop() {} };
    const tally = downloadProgress();
    /** @type {Set<string>} */
    const reading = new Set();
    let fetches = /** @type {Parameters<OnProgress>[0]} */ (NO_FETCHES), stopped = false;
    let download = /** @type {{ received: number, total: number | null, fraction: number | null, text: string } | null} */ (null);
    let off = /** @type {(() => void) | null | undefined} */ (null);
    const emit = () => report({ ...fetches, ...(download && { download }) });
    const stop = () => { if (!stopped) { stopped = true; off?.(); } };
    off = onContentProgress(mode, ({ ref, received, total, done }) => {
      if (stopped) return;
      const now = tally.update(ref, received, /** @type {number} an unknown total is told apart inside */ (total));
      if (done) reading.delete(ref); else reading.add(ref);
      download = reading.size ? { received: now.received, total: now.total, fraction: now.fraction, text: now.text } : null;
      emit();
      if (!reading.size) stop();
    });
    if (stopped) off?.();
    return { report: (/** @type {Parameters<OnProgress>[0]} */ value) => { fetches = value; emit(); }, stop };
  }

  function templatePidForKernel(/** @type {unknown} */ descriptorRef) {
    if (typeof descriptorRef !== 'string' || !descriptorRef.startsWith('cas:sha256-')) return null;
    return `tpl-python-kernel-${descriptorRef.slice('cas:sha256-'.length, 'cas:sha256-'.length + 12)}`;
  }

  // A shared kernel template is forked only when an administrator booted it as a template with the
  // kernel's own argv, env and cwd (the process tree marks it `sharedTemplate`).
  const kernelBoot = /** @type {{ argv: string[], env: Record<string, string>, cwd: string }} a spawn names all three */ (/** @type {unknown} */ (kernelUpdates.spawn({ pid: 'tpl-python-kernel', descriptorRef: 'cas:sha256-' })[0].input.arguments));
  function isCleanTemplateProc(/** @type {KernelProc | null | undefined} */ proc, /** @type {string} */ descriptorRef) {
    return isCleanTemplateProcess(proc, {
      descriptorRef,
      readyCheck: p => isCleanKernelTemplate(p, descriptorRef),
      profile: { argv: kernelBoot.argv, env: kernelBoot.env, cwd: kernelBoot.cwd },
    });
  }

  /** @returns {Promise<{ pid: string, step: number | null, checkpointRoot: string | null, reused: boolean, skipped?: string }>} */
  async function warmSharedTemplate(/** @type {Mode} */ mode) {
    const descriptorRef = kernelDescriptor();
    if (typeof descriptorRef !== 'string') {
      throw refusal('kernel:no_program', 'This Desktop has no CPython kernel program yet.');
    }
    const program = { descriptorRef };
    // A `cas:sha256-` reference names a template pid; anything else is no kernel program
    const tplPid = /** @type {string} */ (templatePidForKernel(program.descriptorRef));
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
    const check = (/** @type {KernelProcs} */ procs) => {
      const proc = procs[tplPid];
      if (isCleanTemplateProc(proc, program.descriptorRef) || proc?.status === 'yielded') return;
      const detail = String(proc?.stderr ?? '').trim().split('\n').at(-1);
      throw refusal('kernel:start', detail || 'The Python kernel did not reach a ready checkpoint.');
    };
    let spawned;
    try {
      spawned = await tx.apply(kernelUpdates.spawn({
        topic, pid: tplPid, descriptorRef: program.descriptorRef, permissions: tplPerms,
      }), { check });
    } catch (cause) {
      const error = /** @type {Partial<KernelError> | null | undefined} */ (cause);
      // Only an administrator boots a shared template: for anyone else there is none to warm, and
      // their notebooks start the kernel cold, as the SDK's pool and kernel session do.
      if (error?.reason === 'proc:template_admin_required') {
        return { pid: tplPid, step: null, checkpointRoot: null, reused: false, skipped: 'admin_required' };
      }
      // Another peer or the room agent can warm the same deterministic template pid concurrently.
      if (error?.reason === 'proc:pid_exists' || error?.code === 'proc:pid_exists' || String(error?.message ?? '').includes('proc:pid_exists')) {
        const raced = (await read(mode, tplPid)).proc ?? null;
        if (isCleanTemplateProc(raced, program.descriptorRef)) {
          return { pid: tplPid, step: raced.step ?? null, checkpointRoot: raced.checkpointRoot ?? null, reused: true };
        }
        return { pid: tplPid, step: raced?.step ?? null, checkpointRoot: raced?.checkpointRoot ?? null, reused: false, skipped: 'raced' };
      }
      throw cause;
    }
    let proc = spawned?.[tplPid] ?? (await tx.get(tplPid));
    for (let q = 1; !isCleanTemplateProc(proc, program.descriptorRef) && q < KERNEL_LIMITS.startQuanta; q++) {
      if (!proc || proc.status === 'exited' || proc.status === 'killed' || proc.status === 'waiting') break;
      const stepped = await tx.apply(kernelUpdates.step({ topic, pid: tplPid }), { check });
      proc = stepped?.[tplPid] ?? (await tx.get(tplPid));
    }
    if (!isCleanTemplateProc(proc, program.descriptorRef)) {
      throw refusal('kernel:start', 'The Python kernel did not reach a ready checkpoint.');
    }
    return { pid: tplPid, step: proc?.step ?? null, checkpointRoot: proc?.checkpointRoot ?? null, reused: false };
  }

  function kernelFor(/** @type {DesktopWindow} */ win, /** @type {Mode} */ mode = win.isLocal ? 'private' : 'shared') {
    const handle = runRequest(win, mode);
    return async (/** @type {unknown} */ raw, /** @type {{ signal?: AbortSignal | null, progress?: OnProgress | null }} */ { signal = null, progress = null } = {}) => {
      const request = kernelRequest(raw);
      if (request.op !== 'execute' && request.op !== 'execute-as-of') return handle(request, { signal, progress });
      const loading = watchDownloads(mode, progress);
      try { return await handle(request, { signal, progress: loading.report }); } finally { loading.stop(); }
    };
  }
  kernelFor.subscribeStatus = (/** @type {Mode} */ mode, /** @type {string | { pid?: unknown, winId?: unknown } | null | undefined} */ target, /** @type {StatusListener} */ listener) => {
    if (typeof listener !== 'function') return () => {};
    const pid = typeof target === 'string' ? target : (typeof target?.pid === 'string' ? target.pid : null);
    const winId = typeof target === 'object' && target && typeof target.winId === 'string' && target.winId ? target.winId : null;
    const validPid = pid && PID.test(pid) ? pid : null, hasPid = validPid !== null;
    if (!hasPid && !winId) return () => {};
    /** @type {(() => void)[]} */
    const cleanups = [];
    if (validPid !== null) {
      const pid = validPid;
      const key = `${mode}:${pid}`;
      let set = statusListeners.get(key);
      if (!set) statusListeners.set(key, set = new Set());
      set.add(listener);
      if (mode === 'shared') {
        watchSignal(pid);
        if (mayAutoCoprocess()) ensureAutoCoprocessor(pid);
      }
      cleanups.push(() => {
        if (!set.delete(listener)) return;
        if (set.size === 0) {
          statusListeners.delete(key);
          const stillWatchedByWin = [...winStatusListeners.values()].some(s => [...s].some(e => e.pid === pid));
          if (mode === 'shared' && !stillWatchedByWin) {
            coprocessors.get(pid)?.stop();
            watchedSignals.get(pid)?.controller.abort();
            watchedSignals.delete(pid);
            remoteRuns.delete(pid);
            remoteLeases.delete(pid);
          }
        }
      });
    }
    if (winId) {
      const wKey = `${mode}:${winId}`;
      let wSet = winStatusListeners.get(wKey);
      if (!wSet) winStatusListeners.set(wKey, wSet = new Set());
      const entry = { fn: listener, pid: validPid };
      wSet.add(entry);
      if (mode === 'shared') watchWindowSignal(winId);
      cleanups.push(() => {
        if (!wSet.delete(entry)) return;
        if (wSet.size === 0) {
          winStatusListeners.delete(wKey);
          if (mode === 'shared') {
            watchedWinSignals.get(winId)?.controller.abort();
            watchedWinSignals.delete(winId);
            remoteRuns.delete(`win:${winId}`);
          }
        }
      });
    }
    if (winId) void pushWindowStatus(mode, winId);
    else if (validPid !== null) void pushStatus(mode, validPid);
    return () => { for (const fn of cleanups) fn(); };
  };
  kernelFor.notifyProcessChange = (/** @type {string | null} */ pid = null) => {
    // The log changed: what this browser checked may have too (looked at once it is quiet)
    trustWatch?.poke();
    if (awaitedRuns.size > 0) void lookForAwaitedRuns(pid).catch(error => onError(error, 'Reading a cell run'));
    const pushedPids = new Set();
    for (const key of statusListeners.keys()) {
      const idx = key.indexOf(':');
      const mode = /** @type {Mode} */ (key.slice(0, idx));
      const targetPid = key.slice(idx + 1);
      if (pid && targetPid !== pid) continue;
      if (mode === 'shared') {
        watchSignal(targetPid);
        coprocessors.get(targetPid)?.tick();
      }
      pushedPids.add(`${mode}:${targetPid}`);
      void pushStatus(mode, targetPid);
    }
    for (const [wKey, set] of winStatusListeners) {
      const idx = wKey.indexOf(':');
      const mode = /** @type {Mode} */ (wKey.slice(0, idx));
      const winId = wKey.slice(idx + 1);
      if (pid && ![...set].some(e => e.pid === pid)) continue;
      if ([...set].some(e => e.pid && pushedPids.has(`${mode}:${e.pid}`))) continue;
      void pushWindowStatus(mode, winId);
    }
  };
  /**
   * What this browser checked changed: the notebooks showing a trust badge are told (the status they
   * hold gains a higher `trustEpoch`) and ask the Desktop for their badges again.
   */
  kernelFor.trustChanged = () => {
    trustEpoch++;
    kernelFor.notifyProcessChange();
  };
  async function lookForAwaitedRuns(/** @type {string | null} */ pid) {
    const found = await Promise.all([...awaitedRuns].filter(([, wait]) => !pid || wait.pid === pid).map(async ([key, wait]) =>
      (await runOf(wait.mode, wait.pid, wait.request)) !== null && awaitedRuns.delete(key)));
    if (found.includes(true)) kernelFor.trustChanged();
  }
  const trustWatch = checks ? createTrustWatch({ costs: checks.costs, onChange: () => kernelFor.trustChanged(), delayMs: checks.delayMs }) : null;
  checks?.onChecked?.(() => trustWatch?.checked());
  /** @type {Map<string, ReturnType<typeof warmSharedTemplate>>} */
  const warming = new Map();
  kernelFor.warmTemplate = (/** @type {Mode} */ mode = 'shared') => {
    const key = mode + ':' + kernelDescriptor();
    if (!warming.has(key)) {
      warming.set(key, warmSharedTemplate(mode).finally(() => warming.delete(key)));
    }
    return warming.get(key);
  };
  kernelFor.templatePidFor = templatePidForKernel;
  return kernelFor;

  function runRequest(/** @type {DesktopWindow} */ win, /** @type {Mode} */ mode) {
    /** @returns {Promise<unknown>} what the notebook is answered, by the request's op */
    return async (/** @type {KernelRequest} */ request, /** @type {{ signal?: AbortSignal | null, progress?: OnProgress | null }} */ { signal = null, progress = null } = {}) => {
      if (request.op === 'warm-template') {
        return kernelFor.warmTemplate(mode);
      }
      if (request.op === 'end-as-of') return { ended: await endComparison(mode, win, request.cell) };
      if (request.op === 'sweep-comparisons') {
        const pids = await leftComparisons(mode, win);
        const session = createKernelSession({ transport: transport(mode), window: asOfWindow(win),
          descriptorRef: kernelDescriptor() ?? null, topic });
        let ended = 0;
        for (const pid of pids) if (await session.end(pid)) ended++;
        return { ended };
      }
      if (request.op === 'end-comparisons') {
        const cells = [...comparisonsOf(mode, win).keys()];
        const results = await Promise.allSettled(cells.map(cell => endComparison(mode, win, cell)));
        const failed = results.find(result => result.status === 'rejected');
        if (failed) throw failed.reason;
        return { ended: results.filter(result => result.status === 'fulfilled' && result.value).length };
      }
      if (request.op === 'output') {
        if (typeof readFile !== 'function') throw refusal('kernel:no_output', 'This Desktop cannot read stored outputs.');
        const bytes = await readFile(mode, request.ref.path);
        if (!bytes) throw refusal('kernel:no_output', 'The plot is not on the shared drive (it may have been deleted).');
        return { value: await outputValue(request.mime, request.ref, bytes) };
      }
      const badge = async (/** @type {RunEvidence} */ run) => {
        const answer = typeof trust === 'function' ? await trust(mode, run) : null;
        if (!answer) return run.mine ? { state: 'ran-here', label: 'Ran here' } : { state: 'unknown', label: 'Not checked here' };
        return { state: String(answer.state), label: String(answer.label),
          ...(typeof answer.tone === 'string' && { tone: answer.tone }), ...(typeof answer.detail === 'string' && { detail: answer.detail }),
          ...(typeof answer.signer === 'string' && answer.signer && { signer: answer.signer }) };
      };
      if (request.op === 'trust') {
        // Who ran a cell, and what it printed, is the process tree's record of the run (kernel-runs.mjs):
        // the notebook only names the run, and its outputs are compared with the run's reply
        let run = await runOf(mode, request.pid, request.request);
        if (!run) {
          const key = `${mode}:${request.pid}:${request.request}`;
          awaitedRuns.delete(key);
          awaitedRuns.set(key, { mode, pid: request.pid, request: request.request });
          if (awaitedRuns.size > AWAITED_RUNS_KEPT) awaitedRuns.delete(/** @type {string} not empty */ (awaitedRuns.keys().next().value));
          // It may have arrived between the read and the wait for it
          run = await runOf(mode, request.pid, request.request);
          if (run) awaitedRuns.delete(key);
        }
        if (!run) return { state: 'unknown', label: 'No signed run found', tone: 'warning',
          detail: 'The notebook names a run its kernel does not record (it may not have reached this browser yet).' };
        const myKey = typeof deviceKey === 'function' ? await deviceKey(mode) : null;
        const mine = signedHere.has(run.operation) || (myKey !== null && run.author === myKey);
        const reply = await replyOf(mode, run);
        const output = run.reply === undefined && run.replyRef === undefined ? 'pending' : request.outputs === null || reply === null ? 'unchecked'
          : request.outputs !== reply ? 'differs' : request.source !== run.source ? 'earlier' : 'matches';
        return badge({ signerKey: run.author, factId: typeof run.fact === 'string' ? run.fact : null, mine, output });
      }
      if (request.op === 'status') {
        return liveStatus(mode, request.pid, win?.id ?? null);
      }
      if (request.op === 'continue') {
        /** @type {SignedRun[]} */
        const runs = [];
        const tx = transport(mode, runs, progress);
        const session = createKernelSession({
          transport: tx, window: win.id, descriptorRef: kernelDescriptor() ?? null, topic,
        });
        const result = await session.continueRun({
          pid: request.pid, requestId: request.requestId, cell: request.cell ?? '',
          maxQuanta: request.maxQuanta, signal, onProgress: progress,
        });
        const ran = runs.at(-1);
        // The cell names the run (its kernel and request); who ran it is read from the run's record
        const run = ran && typeof request.requestId === 'string' ? { pid: request.pid, request: request.requestId, at: ran.at } : null;
        const [replyOut, trustOut] = await Promise.all([
          result.reply ? stored(mode, result.reply) : Promise.resolve(null),
          run ? badge({ signerKey: null, factId: null, mine: true, output: 'matches' }).catch(() => null) : Promise.resolve(null),
        ]);
        return {
          kernel: result.kernel,
          ...(replyOut && { reply: replyOut }),
          steps: result.steps ?? 0,
          ...(request.cell && { cell: request.cell }),
          ...(run && { run }),
          ...(trustOut && { trust: trustOut }),
        };
      }
      // Only the two execute ops are left; `execute-as-of` has no intent, budget or stream
      const { cell, source, intent, named, maxQuanta, stream } = /** @type {Partial<Extract<KernelRequest, { op: 'execute' }>> & { cell: string, source: string, named: KernelName | null }} */ (request);
      const descriptorRef = kernelDescriptor();
      if (typeof descriptorRef !== 'string')
        throw refusal('kernel:no_program', 'This Desktop has no CPython kernel program yet.');
      const program = { descriptorRef };
      /** @type {SignedRun[]} */
      const runs = [];
      const granted = mode === 'shared' ? await permissions() : undefined;
      const effectivePermissions = mode === 'private'
        ? { compute: 'owner', deliver: 'owner', signal: 'owner', fork: 'owner' }
        : (granted ?? { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' });
      // Both shared and private persisted workspaces can O(1) CoW-fork the pre-warmed kernel
      // template (private branches inherit the read-only template in their cloned engine and write
      // only to the local branch overlay, never to the shared log).
      const tplPid = templatePidForKernel(program.descriptorRef);
      const template = named === null && tplPid && request.op === 'execute' ? {
        pid: tplPid, permissions: effectivePermissions,
      } : null;
      // Never spawn a duplicate 21 MB CPython boot concurrently while background warmTemplate()
      // is already booting the shared template in this browser Worker. Await it (abortable) so
      // execute() immediately O(1) forks the freshly warmed kernel instead of doubling memory/stack.
      const warmKey = mode + ':' + program.descriptorRef;
      if (template && warming.has(warmKey)) {
        progress?.({ stage: 'warming', message: 'Starting shared Python kernel…' });
        const pendingWarm = /** @type {NonNullable<ReturnType<typeof warming.get>>} `has` answered above */ (warming.get(warmKey));
        if (signal) {
          if (signal.aborted) throw interrupted();
          await new Promise(/** @param {(value?: undefined) => void} resolve */ (resolve, reject) => {
            const onAbort = () => reject(interrupted());
            signal.addEventListener('abort', onAbort, { once: true });
            pendingWarm.then(
              () => { signal.removeEventListener('abort', onAbort); resolve(); },
              error => { signal.removeEventListener('abort', onAbort); reject(error); },
            );
          });
        } else {
          await pendingWarm;
        }
      } else if (request.op === 'execute') {
        progress?.({ stage: named ? 'running' : 'starting', message: named ? 'Running cell…' : 'Starting Python kernel…' });
      }
      const session = (/** @type {string} */ window, /** @type {(() => string) | undefined} */ newId = undefined) => createKernelSession({
        transport: transport(mode, runs, progress, template), window, descriptorRef: program.descriptorRef, topic,
        permissions: effectivePermissions,
        ...(template && { templatePid: template.pid }),
        ...(newId && { newId }),
      });
      const kernelSession = session(win.id);
      if (request.op === 'execute-as-of') {
        // A fork of the kernel as it was then, in a window of its own: the present kernel and
        // the notebook's record stay as they are.
        const then = /** @type {KernelName} this op names one */ (named);
        const head = (await read(mode, then.pid)).proc ?? null;
        const point = kernelPointAt(head, now() - request.minutesAgo * 60_000, then.pid);
        if (!point) {
          const first = head?.stepHistory?.[0]?.timeMs;
          throw refusal('kernel:no_point', 'The kernel kept no state from that long ago' +
            (Number.isFinite(first) ? `; its earliest kept state is from ${new Date(/** @type {number} */ (first)).toLocaleTimeString()}.` : '.'));
        }
        // Comparing the cell again replaces its comparison: the earlier fork ends first.
        await endComparison(mode, win, cell);
        // The fork's pid is known before it exists, so a run that fails after forking still ends it.
        const id = globalThis.crypto.randomUUID();
        comparisonsOf(mode, win).set(cell, kernelPid(asOfWindow(win), id));
        const result = await session(asOfWindow(win), () => id).execute({
          named: { ...then, ...point }, cell, source, intent: 'restore', signal, onProgress: progress,
        }).catch(async error => {
          await endComparison(mode, win, cell).catch(cleanup => onError(cleanup, 'Closing comparison kernel'));
          throw error;
        });
        // Only a run that yields after its first quantum answers without a reply, and none asks to here
        return { reply: await stored(mode, /** @type {KernelReply} */ (result.reply)), kernel: result.kernel, point: { step: point.step, timeMs: point.timeMs } };
      }
      const pidKey = named?.pid ?? null;
      const winId = typeof win?.id === 'string' && win.id ? win.id : null;
      const runnerName = (await who(mode)) ?? 'someone';
      // The run's name in its kernel's record (kernel-runs.mjs), which the cell keeps
      const requestId = globalThis.crypto.randomUUID();
      const startedAt = now();
      const starting = !pidKey;
      const runRecord = { by: runnerName, cell, at: startedAt, starting };
      if (pidKey) activeRuns.set(`${mode}:${pidKey}`, runRecord);
      if (winId) activeRuns.set(`${mode}:win:${winId}`, runRecord);
      const emitRunning = () => {
        if (mode !== 'shared') return;
        sendSignal(pidKey, { status: 'running', by: runnerName, cell, startedAt, ...(starting ? { starting: true } : {}) }, { winId });
      };
      emitRunning();
      const runHeartbeat = mode === 'shared' ? setInterval(emitRunning, RUN_HEARTBEAT_MS) : null;
      let result;
      try {
        if (mode === 'shared' && named?.pid && intent === 'run') {
          await waitForProcessCatchup(mode, named, signal);
        }
        result = await kernelSession.execute({
          named, cell, source, intent, signal, onProgress: progress, requestId,
          ...(maxQuanta !== undefined && maxQuanta > 1 && { maxQuanta }),
          ...(stream === true && { stream: true }),
        });
      } finally {
        if (runHeartbeat !== null) clearInterval(runHeartbeat);
        if (pidKey) activeRuns.delete(`${mode}:${pidKey}`);
        if (winId) activeRuns.delete(`${mode}:win:${winId}`);
        if (mode === 'shared') {
          sendSignal(pidKey, { status: 'idle', by: runnerName, cell }, { winId });
          if (pidKey) void pushStatus('shared', pidKey);
          else if (winId) void pushWindowStatus('shared', winId);
        }
      }
      const ran = runs.at(-1);
      const run = ran && typeof result.kernel?.pid === 'string' ? { pid: result.kernel.pid, request: requestId, at: ran.at } : null;
      // This tab signed the run and the cell shows its reply as stored here: it ran here and matches.
      // Others read the run's record (the trust request).
      const [replyOut, trustOut] = await Promise.all([
        stored(mode, /** @type {KernelReply} no run here yields after its first quantum */ (result.reply)),
        run ? badge({ signerKey: null, factId: null, mine: true, output: 'matches' }).catch(() => null) : Promise.resolve(null),
      ]);
      return {
        kernel: result.kernel, reply: replyOut, decision: result.decision === 'spawn' && result.kernel?.forkedFromTemplate ? 'fork' : result.decision, requeued: result.requeued,
        ...(result.fetches && { fetches: result.fetches }),
        ...(run && { run }),
        ...(trustOut && { trust: trustOut }),
      };
    };
  };
}
