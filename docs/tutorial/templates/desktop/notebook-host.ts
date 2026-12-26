import { processTreeTopic } from '@chronolog/wasm-os/jobs';
// The Notebook window's kernel. Each run is one operation of an ordinary
// process on its root's topic (CPython running chronolog_kernel), executed by
// the browser that runs the cell and submitted with the kernel state it read.
// Peers see the recorded outputs in the shared notebook and may re-execute the
// operation. Nothing here hosts a kernel: between runs the process is a
// checkpoint in the log, and any member's browser can take the next run.
import {
  KERNEL_LIMITS, createKernelSession, interrupted, isCleanKernelTemplate, kernelBasis, kernelPending, kernelPid, kernelPointAt, kernelRunReply, kernelUpdates, parseKernelFrames, sameKernelState, waitingForHttp,
  type KernelProc, type KernelProcs, type KernelName, type KernelUpdate, type KernelTransport, type KernelReply, type KernelStream, type KernelError, type OnKernelProgress,
} from '@chronolog/wasm-os/notebook-kernel';
import { isCleanTemplateProcess } from '@chronolog/wasm-os/proc-templates';
import { failsAlways } from '@chronolog/wasm-os/step-refusals';
import { externalizeOutputs, outputValue } from '@chronolog/wasm-os/notebook-outputs';
import type { stepOutputReader } from '@chronolog/wasm-os/run-output';
import type { BrowserPageSession } from '@tendriller/core/browser-owner';
import { downloadProgress } from './download-progress.ts';
import { friendlyError } from './friendly-failures.ts';
import type { DesktopWindow } from './desktop-store.ts';

export type { DesktopWindow, KernelProc, KernelProcs, KernelName, KernelUpdate, KernelTransport, KernelReply, KernelStream, KernelError, OnKernelProgress };

/**
 * A run as the process tree records it: `source` and `reply` are digests, `replyRef` in place of `reply` the blob of a long
 * one (Chronolog OS kernel-runs.mjs, which it does not export).
 */
export interface RecordedRun {
  id: string;
  operation: string | null;
  author: string;
  fact: string;
  source: string;
  reply?: string;
  replyRef?: string;
}

/** Answers a process with all its last step printed (Chronolog OS `stepOutputReader`). */
export type OutputReader = ReturnType<typeof stepOutputReader>;

/** How a run's progress reaches the cell: what the kernel reports, or what this host does first. */
export type OnProgress = (progress: Parameters<OnKernelProgress>[0] | { stage: string; message: string }) => void;

/** Where a window's kernel lives. */
export type Mode = 'shared' | 'private';

/** The app's request, its fields checked (`kernelRequest`). */
export type KernelRequest =
  | { op: 'output'; mime: string; ref: { path: string; sha256: string; bytes: number } }
  | { op: 'trust'; pid: string; request: string; outputs: string | null; source: string | null }
  | { op: 'end-comparisons' | 'sweep-comparisons' | 'warm-template' }
  | { op: 'end-as-of'; cell: string }
  | { op: 'status'; pid: string }
  | { op: 'continue'; pid: string; maxQuanta: number; requestId?: string; cell?: string }
  | { op: 'execute-as-of'; cell: string; source: string; named: KernelName; minutesAgo: number }
  | { op: 'execute'; cell: string; source: string; intent: string; named: KernelName | null; maxQuanta?: number; stream?: boolean };

/** One update of a preview. */
export interface Outcome {
  outcome?: string;
  reason?: string;
  rejectionCode?: string;
  applies?: readonly { topic: string; commands: readonly unknown[] }[];
}

/** What the sandbox preview of an operation answers. */
export type Preview = { outcomes?: Outcome[]; states?: Record<string, { procs?: KernelProcs } | undefined> } | null | undefined;

export interface SubmitOptions {
  operationId: string;
  authorTimeMs: number;
  signal?: AbortSignal;
}

export interface SignedRun {
  operationId: string;
  at: number;
}

/** What the desktop's trust badge of a run is read from. */
export interface RunEvidence {
  signerKey: string | null;
  factId: string | null;
  mine: boolean;
  output: string;
}

export interface Template {
  pid: string;
  permissions: object;
}

export interface LocalRun {
  by: string;
  cell: string | null;
  at: number;
  starting: boolean;
}

/** A run another device reports over signals. */
export type RemoteRun = LocalRun & { peerId: string; seenAt: number };

export type PageSignals = BrowserPageSession['signals'];

/** Hears a kernel's status (`liveStatus`). */
export type StatusListener = (status: Record<string, unknown>) => unknown;

export const NOTEBOOK_APP = 'notebook';
export const NOTEBOOK_SIGNAL_FORMAT = 'chronolog-notebook-activity/v1';
// The activity of one kernel is disposable. Only the durable reducer can
// accept a step. Presence in this group grants no read or write permission.
// The machine registers the CPython kernel program under this name (wm.apps).
export const KERNEL_PROGRAM = 'python-kernel';
const intents = new Set(['run', 'run-anyway', 'restore']);
function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value); }
const refusal = (code: string, message: string, extra: Partial<KernelError> & { head?: unknown } = {}) => Object.assign(Error(message), { code, ...extra });
const OUTPUT_MIMES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/svg+xml']);
const PID = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,64}$/u;
// How far back "as of" may reach: the kernel keeps a bounded history of its states anyway.
const AS_OF_MAX_MINUTES = 24 * 60;
const MAX_COOP_QUANTA = 16;

/** The app's request crosses an opaque sandbox: accept only its plain fields. */
export function kernelRequest(request: unknown): KernelRequest {
  if (!record(request)) throw refusal('kernel:invalid_request', 'Unknown kernel request.');
  if (request.op === 'output') {
    const { mime, path, sha256, bytes } = request;
    if (!OUTPUT_MIMES.has(mime as string) || typeof path !== 'string' || !/^\/shared\/\.notebook-outputs\/[a-f0-9]{64}\.[a-z]{3}$/u.test(path) ||
        !/^[a-f0-9]{64}$/u.test((sha256 ?? '') as string) || !Number.isSafeInteger(bytes) || (bytes as number) < 0)
      throw refusal('kernel:invalid_request', 'The notebook names an invalid stored output.');
    // Checked above: `has` and `test` answer true only for the right types
    return { op: 'output', mime: mime as string, ref: { path, sha256: sha256 as string, bytes: bytes as number } };
  }
  if (request.op === 'trust') {
    // A cell's run: the kernel and request it names, and digests of what the cell shows now
    const name = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 128;
    const digest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value) ? value : null;
    if (!name(request.pid) || !name(request.request))
      throw refusal('kernel:invalid_request', 'The notebook names no run.');
    return { op: 'trust', pid: request.pid as string, request: request.request as string, outputs: digest(request.outputs), source: digest(request.source) };
  }
  if (request.op === 'end-comparisons' || request.op === 'sweep-comparisons' || request.op === 'warm-template') return { op: request.op };
  if (request.op === 'end-as-of') {
    if (typeof request.cell !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/u.test(request.cell))
      throw refusal('kernel:invalid_request', 'The notebook names an invalid cell.');
    return { op: 'end-as-of', cell: request.cell };
  }
  if (request.op === 'status') {
    if (!PID.test((request.pid ?? '') as string)) throw refusal('kernel:invalid_request', 'The notebook names an invalid kernel.');
    return { op: 'status', pid: request.pid as string };
  }
  if (request.op === 'continue') {
    if (!PID.test((request.pid ?? '') as string)) throw refusal('kernel:invalid_request', 'The notebook names an invalid kernel.');
    const maxQuanta = (request.maxQuanta === undefined ? 8 : request.maxQuanta) as number;
    if (!Number.isSafeInteger(maxQuanta) || maxQuanta < 1 || maxQuanta > MAX_COOP_QUANTA)
      throw refusal('kernel:invalid_request', 'Invalid cooperative step limit.');
    return {
      op: 'continue', pid: request.pid as string, maxQuanta,
      ...(typeof request.requestId === 'string' && request.requestId.length <= 128 && { requestId: request.requestId }),
      ...(typeof request.cell === 'string' && /^[a-zA-Z0-9-_]{1,64}$/u.test(request.cell) && { cell: request.cell }),
    };
  }
  if (request.op !== 'execute' && request.op !== 'execute-as-of') throw refusal('kernel:invalid_request', 'Unknown kernel request.');
  const { cell, source, named = null, intent = 'run', maxQuanta, stream } = request;
  if (typeof cell !== 'string' || !/^[a-zA-Z0-9-_]{1,64}$/u.test(cell)) throw refusal('kernel:invalid_request', 'The request names no cell.');
  if (typeof source !== 'string' || source.length > KERNEL_LIMITS.source) throw refusal('kernel:source_limit', 'The cell is too long to run.');
  if (!intents.has(intent as string)) throw refusal('kernel:invalid_request', 'Unknown run intent.');
  if (named !== null && (!record(named) || typeof named.pid !== 'string' || typeof named.window !== 'string'))
    throw refusal('kernel:invalid_request', 'The notebook names an invalid kernel.');
  const quanta = maxQuanta as number | undefined;
  if (quanta !== undefined && (!Number.isSafeInteger(quanta) || quanta < 1 || quanta > MAX_COOP_QUANTA))
    throw refusal('kernel:invalid_request', 'Invalid cooperative step limit.');
  if (request.op === 'execute-as-of') {
    const { minutesAgo } = request;
    if (named === null) throw refusal('kernel:invalid_request', 'Run a cell first: there is no kernel to go back in.');
    const minutes = minutesAgo as number;
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > AS_OF_MAX_MINUTES)
      throw refusal('kernel:invalid_request', 'Choose a time within the last day.');
    // `pid` and `window` were checked above; the kernel session checks the state it names
    return { op: 'execute-as-of', cell, source, named: named as KernelName, minutesAgo: minutes };
  }
  return {
    op: 'execute', cell, source, intent: intent as string, named: named as KernelName | null,
    ...(quanta !== undefined && quanta > 1 && { maxQuanta: quanta }),
    ...(stream === true && { stream: true }),
  };
}

// What a result's trust badge reads of this browser's work (`trustBadge`): steps it ran, ran again, checked
// a proof of, found different, or still waits for. A step it merely trusts names no check of its own, and a
// fact folded or a step claimed changes no badge, so neither counts here.
const CHECK_COUNTERS = ['executedSteps', 'verifiedSteps', 'provenSteps', 'overturnedSteps', 'pendingSteps'];

export interface TrustWatchOptions {
  costs: () => unknown;
  onChange: () => void;
  delayMs?: number;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (timer: ReturnType<typeof setTimeout>) => void;
}

/**
 * Tells `onChange` when what this browser checked may have changed. `poke()` says the log changed: the
 * counters (`costs()`: `session.costs()`) are read once it has been quiet for `delayMs`, and a change in
 * any of `CHECK_COUNTERS` calls `onChange`. `checked()` says a Verify or proof check ended, which calls
 * `onChange` whatever it found. The first reading only sets what later ones are compared with.
 */
export function createTrustWatch({ costs, onChange, delayMs = 1500, setTimer = setTimeout, clearTimer = clearTimeout }: TrustWatchOptions): { poke(): void; checked(): void; stop(): void } {
  let mark: string | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  const read = async () => {
    const now = (await costs()) as Record<string, unknown> | null | undefined;
    return CHECK_COUNTERS.map(name => (Number.isFinite(now?.[name]) ? (now as Record<string, unknown>)[name] : '-')).join('|');
  };
  const look = async () => {
    timer = null;
    if (stopped) return;
    let now: string;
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

export interface NotebookKernelsOptions {
  programs: () => Record<string, unknown> | null | undefined;
  read: (mode: Mode, pid: string) => Promise<{ proc?: KernelProc | null }>;
  simulate: (mode: Mode, submission: { updates: KernelUpdate[]; selectProcess: { topic: string; pid: unknown } } & SubmitOptions) => Promise<Preview>;
  submit: (mode: Mode, updates: KernelUpdate[], options: SubmitOptions & { attest: true }) => unknown;
  permissions?: () => Promise<{ compute?: unknown; fork?: unknown } | null | undefined>;
  topic?: string;
  topicFor?: (mode: Mode, pid: unknown) => string;
  onTree?: (mode: Mode, pid: unknown, topic: string) => unknown;
  writeFiles?: ((mode: Mode, files: { path: string; bytes: Uint8Array; mediaType: string }[]) => unknown) | null;
  readFile?: ((mode: Mode, path: string) => Promise<unknown>) | null;
  printed?: (mode: Mode) => OutputReader;
  who?: (mode: Mode) => string | null | undefined | Promise<string | null | undefined>;
  trust?: ((mode: Mode, run: RunEvidence) => Promise<{ state: unknown; label: unknown; tone?: unknown; detail?: unknown; signer?: unknown } | null | undefined>) | null;
  checks?: { costs: () => unknown; onChecked?: (fn: () => void) => unknown; delayMs?: number } | null;
  now?: () => number;
  list?: ((mode: Mode) => Promise<Record<string, Partial<KernelProc>> | null | undefined>) | null;
  deviceKey?: ((mode: Mode) => unknown) | null;
  onError?: (error: unknown, operation: string) => unknown;
  onContentProgress?: ((mode: Mode, listener: (read: { ref: string; received: number; total?: number | null; done?: boolean }) => void) => (() => void) | null | undefined) | null;
  signals?: PageSignals | null;
  rootPidFor?: (pid: string) => string;
  autoCoprocess?: boolean | (() => boolean);
  leaseMs?: number;
}

export function notebookKernels({
  programs, read, simulate, submit, permissions = async () => undefined, topic = 'procs', topicFor = () => topic, onTree = () => {},
  writeFiles = null, readFile = null, printed = () => async proc => proc, who = () => null, trust = null, checks = null, now = () => Date.now(), list = null, deviceKey = null,
  onError = (error, operation) => console.warn(operation, error),
  onContentProgress = null, signals = null, rootPidFor = pid => pid, autoCoprocess = false, leaseMs = 2500,
}: NotebookKernelsOptions) {
  // The operations this tab signed: its device ran them.
  const signedHere = new Set<unknown>();
  // Counts the changes of what this browser checked (`kernelFor.trustChanged`): the status it pushes carries
  // it, and a notebook that sees it move asks for the trust badges it holds again
  let trustEpoch = 0;
  // Runs a notebook named whose record had not reached this tab: a notebook's text and its kernel's
  // record come in separate facts, in either order. The badge is asked for again when one arrives.
  // Keyed by `${mode}:${pid}:${request}`
  const awaitedRuns = new Map<string, { mode: Mode; pid: string; request: string }>();
  const AWAITED_RUNS_KEPT = 256;
  const runOf = async (mode: Mode, pid: string, request: string) => {
    const runs = ((await read(mode, pid))?.proc as { kernelRuns?: RecordedRun[] } | null | undefined)?.kernelRuns;
    return (Array.isArray(runs) ? runs : []).find(item => item?.id === request) ?? null;
  };
  const outputs = new Map<Mode, OutputReader>();
  const outputOf = (mode: Mode): OutputReader => {
    const reader = outputs.get(mode) ?? printed(mode);
    outputs.set(mode, reader);
    return reader;
  };
  // The digests of long replies, which are read from their blobs (`${replyRef}:${request}`)
  const longReplies = new Map<string, string>();
  const replyOf = async (mode: Mode, run: RecordedRun) => {
    const key = `${run.replyRef}:${run.id}`;
    const reply = longReplies.get(key) ?? await kernelRunReply(run, outputOf(mode));
    if (run.replyRef !== undefined && reply !== null) {
      longReplies.set(key, reply);
      // Not empty after set above
      if (longReplies.size > AWAITED_RUNS_KEPT) longReplies.delete(longReplies.keys().next().value as string);
    }
    return reply;
  };
  // Active local runs and ephemeral peer runs received over session.signals (Freedoom-style presence).
  // Keyed by `${mode}:${pid}` or `${mode}:win:${winId}`
  const activeRuns = new Map<string, LocalRun>();
  // Keyed by pid or `win:${winId}`
  const remoteRuns = new Map<string, RemoteRun>();
  // Keyed by pid
  const remoteLeases = new Map<string, { peerId: string; by: string; step: unknown; leaseUntil: number }>();
  const watchedSignals = new Map<string, { address: string; controller: AbortController }>();
  const watchedWinSignals = new Map<string, { address: string; controller: AbortController }>();
  const statusListeners = new Map<string, Set<StatusListener>>();
  const winStatusListeners = new Map<string, Set<{ fn: StatusListener; pid: string | null }>>();
  const coprocessors = new Map<string, { readonly active: boolean; tick: () => unknown; stop: () => void }>();
  const localPeerId = 'peer-' + (globalThis.crypto?.randomUUID?.() ?? String(Math.random())).slice(0, 8);
  const REMOTE_TTL_MS = 30_000;
  const RUN_HEARTBEAT_MS = 8_000;
  const notebookWindowTopic = (winId: unknown): string | null => {
    const clean = String(winId ?? '').replace(/[^A-Za-z0-9_.:-]/gu, '_').slice(0, 120);
    return clean ? `notebook/${clean}` : null;
  };

  function backupDelayMs(step: unknown): number {
    let h = 2166136261 >>> 0;
    const s = `${localPeerId}:${step ?? 0}`;
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 16777619) >>> 0;
    }
    return 40 + (h % 161);
  }

  function extractLiveStreams(proc: KernelProc | null) {
    const streams: KernelStream[] = [];
    let activeCell: string | null = null;
    if (!record(proc)) return { streams, activeCell };
    const frames = parseKernelFrames(proc.stdout ?? proc.stdoutDelta);
    let lastTerminal = -1;
    for (let i = frames.length - 1; i >= 0; i--) {
      const f = frames[i];
      if (f?.type === 'ready' || f?.type === 'execute_reply' || f?.type === 'refused') {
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

  async function pushStatus(mode: Mode, pid: string) {
    const listeners = statusListeners.get(`${mode}:${pid}`);
    const winEntries: { winId: string; entry: { fn: StatusListener; pid: string | null } }[] = [];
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
    const called = new Set<StatusListener>();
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

  async function pushWindowStatus(mode: Mode, winId: string) {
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

  function mayAutoCoprocess(): boolean {
    return typeof autoCoprocess === 'function' ? Boolean(autoCoprocess()) : Boolean(autoCoprocess);
  }

  function ensureAutoCoprocessor(pid: string): void {
    if (!mayAutoCoprocess() || !PID.test(pid ?? '') || coprocessors.has(pid)) return;
    let stopped = false;
    let stepping = false;
    let reading = false;
    let pending = false;
    const controller = new AbortController();
    let stepsTaken = 0;
    // The kernel state whose next step its program always fails: not submitted again, though the page updates.
    let failed: ReturnType<typeof kernelBasis> = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const clear = () => { if (timer !== null) { clearTimeout(timer); timer = null; } };
    const schedule = (ms: number) => {
      if (stopped) return;
      clear();
      timer = setTimeout(() => { timer = null; void tick(); }, Math.max(0, ms));
    };
    const tick = async () => {
      if (stopped || stepping || !mayAutoCoprocess() || activeRuns.has('shared:' + pid)) return;
      if (reading) { pending = true; return; }
      reading = true;
      let proc: KernelProc | null | undefined;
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
        if ((error as KernelError | null | undefined)?.code === 'kernel:stale' && !stopped) schedule(0);
        else if (!stopped) {
          if (failsAlways(error as Error)) failed = kernelBasis(proc, pid);
          onError(error, 'Stepping shared kernel');
        }
      } finally {
        stepping = false;
        void pushStatus('shared', pid);
      }
    };
    const handle = {
      get active(): boolean { return stepping; },
      tick,
      stop(): void {
        stopped = true;
        controller.abort();
        clear();
        coprocessors.delete(pid);
      },
    };
    coprocessors.set(pid, handle);
    void tick();
  }

  function watchSignal(pid: string): void {
    if (!signals?.available || typeof signals.subscribe !== 'function' || !pid) return;
    const previous = watchedSignals.get(pid);
    let address: string | undefined;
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
              at: Number.isSafeInteger(p.startedAt) ? (p.startedAt as number) : now(),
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
      } finally {
        if (watchedSignals.get(pid) === watch) watchedSignals.delete(pid);
      }
    })();
  }

  function watchWindowSignal(winId: string): void {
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
            const info: RemoteRun = {
              peerId: p.peerId,
              by: p.by.slice(0, 64),
              cell: typeof p.cell === 'string' ? p.cell : null,
              starting: p.starting === true,
              at: Number.isSafeInteger(p.startedAt) ? (p.startedAt as number) : now(),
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

  function sendSignal(pid: string | null, payload: Record<string, unknown>, { winId = null }: { winId?: string | null } = {}): void {
    if (!signals?.available || typeof signals.send !== 'function') return;
    const topics = new Set<string>();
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

  function currentRunner(mode: Mode, pid: string | null, winId: string | null = null) {
    const local = (pid ? activeRuns.get(`${mode}:${pid}`) : null) ?? (winId ? activeRuns.get(`${mode}:win:${winId}`) : null);
    if (local) return { by: local.by, cell: local.cell, at: local.at, ...(local.starting ? { starting: true } : {}), mine: true };
    if (mode !== 'shared') return null;
    const keys = [pid, winId ? `win:${winId}` : null].filter((k): k is string => Boolean(k));
    for (const key of keys) {
      const remote = remoteRuns.get(key);
      if (!remote) continue;
      if (now() - (remote.seenAt ?? remote.at) <= REMOTE_TTL_MS) {
        return { by: remote.by, cell: remote.cell, at: remote.at, ...(remote.starting ? { starting: true } : {}), mine: false };
      }
      remoteRuns.delete(key);
    }
    return null;
  }

  async function liveStatus(mode: Mode, pid: string | null, winId: string | null = null) {
    return { ...(await kernelStatus(mode, pid, winId)), trustEpoch };
  }

  async function kernelStatus(mode: Mode, pid: string | null, winId: string | null = null) {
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
    const found = pid as string;
    const basis = kernelBasis(proc, found);
    const ownerKey = typeof proc.ownerKey === 'string' && proc.ownerKey ? proc.ownerKey : null;
    const myKey = typeof deviceKey === 'function' ? await deviceKey(mode) : null;
    const isEnded = proc.status === 'exited' || proc.status === 'killed';
    const isHttp = waitingForHttp(proc);
    const isYielded = proc.status === 'yielded';
    const state = isEnded ? 'ended' : isHttp ? 'waiting_http' : isYielded ? 'yielded' : 'idle';
    const waitingForOtherOwner = Boolean(isHttp && typeof myKey === 'string' && myKey && ownerKey && ownerKey !== myKey);
    let waiting: string | null = null;
    if (isHttp) {
      const lastFetch = parseKernelFrames(proc.stdout ?? proc.stdoutDelta)
        .findLast(frame => frame.type === 'progress' && frame.event === 'fetch' && typeof frame.url === 'string');
      if (lastFetch) {
        waiting = decodeURIComponent(String(lastFetch.url).split(/[?#]/u)[0]?.split('/').filter(Boolean).at(-1) ?? (lastFetch.url as string));
      }
    }
    const { streams, activeCell } = (isYielded || isHttp) ? extractLiveStreams(proc) : { streams: [], activeCell: null };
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

  const waitForProcessCatchup = async (
    mode: Mode,
    expected: { pid: string; step?: number | null; incarnation?: number | null; checkpointRoot?: string | null },
    signal: AbortSignal | null,
  ) => {
    if (mode !== 'shared' || !expected?.pid) return null;
    let proc = (await read(mode, expected.pid)).proc ?? null;
    if (sameKernelState(kernelBasis(proc, expected.pid), expected)) return proc;
    // If the shared notebook checkpoint (`wm`) arrived slightly ahead of the kernel's
    // `proc-tree/*` topic, wait briefly for `proc-tree` to catch up instead of throwing a
    // false `kernel:stale` ("the kernel moved on"). Never wait if `proc` has already moved ahead.
    const wantStep = Number(expected.step ?? 0);
    const deadline = now() + 5000;
    while (!signal?.aborted && (!proc || (proc.step ?? 0) < wantStep) && now() < deadline) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 150);
        signal?.addEventListener?.('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
      });
      if (signal?.aborted) break;
      proc = (await read(mode, expected.pid)).proc ?? null;
      if (sameKernelState(kernelBasis(proc, expected.pid), expected)) return proc;
    }
    return proc;
  };

  function transport(mode: Mode, runs: SignedRun[] | null = null, onProgress: OnKernelProgress | null = null, template: Template | null = null): Required<KernelTransport> {
    const whole = async (proc: KernelProc | null, options = {}) => (await outputOf(mode)(proc, options)) ?? null;
    const wholeOf = async (procs: KernelProcs, selected: unknown, options = {}) => {
      const pid = String(selected);
      const proc = await whole(procs[pid] ?? null, options);
      return proc === (procs[pid] ?? null) ? procs : { ...procs, [pid]: proc as KernelProc };
    };
    return {
      async get(pid) { return whole((await read(mode, pid)).proc ?? null); },
      async apply(updates, { check, expected = null, signal = null }) {
        const firstUpdate = updates[0];
        if (!firstUpdate) throw refusal('kernel:refused', 'Empty kernel update batch.');
        const args = firstUpdate.input.arguments;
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
        if (template && args.pid === template.pid && firstUpdate.command === 'fork' &&
            !all.some(update => update.command === 'setPermissions')) {
          const setPerm = { topic, command: 'setPermissions', input: { command: 'setPermissions',
            arguments: { pid: args.childPid, permissions: template.permissions } } };
          all = [firstUpdate, setPerm, ...all.slice(1)];
        }
        // Interrupt aborts the run this device prepares: on a run lane a one-shot run stops at once,
        // and an aborted preview or write leaves nothing behind.
        const abortable = signal ? { signal } : {};
        const run = (one: { updates: typeof all }) => simulate(mode, { selectProcess, ...options, ...abortable, ...one });
        const preview = await run({ updates: all });
        const refused = (result: Preview) => result?.outcomes?.length !== all.length || result.outcomes.find(item => item?.outcome !== 'accepted');
        const throwRefused = (result: Preview) => {
          const rejected = result?.outcomes?.find(item => item?.outcome !== 'accepted' &&
            !['ATOMIC_FACT_ROLLED_BACK', 'ATOMIC_FACT_SKIPPED_AFTER_FAILURE'].includes((item?.reason ?? item?.rejectionCode) as string))
            ?? result?.outcomes?.find(item => item?.outcome !== 'accepted');
          const rawReason = String(rejected?.reason ?? rejected?.rejectionCode ?? 'The kernel operation was refused.');
          const friendly = friendlyError(rawReason);
          const message = friendly ? `${friendly.title} ${friendly.next} (${rawReason})` : rawReason;
          const forkOutcome = result?.outcomes?.[0];
          const forkItselfRefused = Boolean(
            template && args.pid === template.pid && firstUpdate.command === 'fork' &&
            forkOutcome?.outcome !== 'accepted' &&
            !['ATOMIC_FACT_ROLLED_BACK', 'ATOMIC_FACT_SKIPPED_AFTER_FAILURE'].includes((forkOutcome?.reason ?? forkOutcome?.rejectionCode) as string),
          );
          throw refusal('kernel:refused', message, {
            reason: rawReason,
            templateForkRefused: forkItselfRefused,
          });
        };
        if (refused(preview)) throwRefused(preview);
        const procs = preview?.states?.[topic]?.procs ?? {};
        // A preview may keep no blob: a long reply is then read once the run is written
        check(await wholeOf(procs, selectProcess.pid, { localOnly: true }));
        // Interrupt: nothing was signed, so the kernel keeps its last checkpoint.
        if (signal?.aborted) throw interrupted();
        try {
          await submit(mode, all, { ...options, attest: true, ...abortable });
        } catch (cause) {
          const error = cause as Partial<KernelError> | null | undefined;
          if (signal?.aborted && (cause === signal.reason || error?.name === 'AbortError')) throw interrupted();
          if (cause instanceof Error && Object.isExtensible(cause)) {
            const tagged = cause as Error & { operationId?: unknown; phase?: string };
            tagged.operationId ??= options.operationId;
            tagged.phase ??= 'submit';
          }
          // A lost acknowledgement can also leave a newer head. Only a
          // definitive ordering refusal establishes that this input lost.
          if (!['proc:input_moved', 'ASSUMPTION_FAILED'].includes(error?.code as string) &&
              !['proc:input_moved', 'ASSUMPTION_FAILED'].includes(error?.reason as string)) throw cause;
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
        let seen: number | null | undefined = fromStep;
        let warnedOtherOwner = false;
        const myKey = typeof deviceKey === 'function' ? await deviceKey(mode) : null;
        for (;;) {
          const proc = (await read(mode, pid)).proc ?? null;
          // The session reads a gone process as no progress
          if (proc?.step !== seen) { seen = proc?.step; onStep?.(proc as KernelProc); }
          if (!warnedOtherOwner && waitingForHttp(proc) && typeof myKey === 'string' && myKey &&
              typeof proc?.ownerKey === 'string' && proc.ownerKey && proc.ownerKey !== myKey) {
            warnedOtherOwner = true;
            const lastFetch = parseKernelFrames(proc.stdout ?? proc.stdoutDelta)
              .findLast(frame => frame.type === 'progress' && frame.event === 'fetch' && typeof frame.url === 'string');
            const waiting = lastFetch
              ? decodeURIComponent(String(lastFetch.url).split(/[?#]/u)[0]?.split('/').filter(Boolean).at(-1) ?? (lastFetch.url as string))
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
  async function stored(mode: Mode, reply: KernelReply) {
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
  // Keyed by `${mode}:${window}`: each compared cell's fork
  const comparisons = new Map<string, Map<string, string>>();
  const comparisonsOf = (mode: Mode, win: DesktopWindow): Map<string, string> => {
    const key = mode + ':' + win.id;
    let map = comparisons.get(key);
    if (!map) comparisons.set(key, map = new Map());
    return map;
  };
  // A comparison's fork runs in a window of its own; the prefix keeps its pids apart from the
  // window's kernels however long the window id is.
  const asOfWindow = (win: DesktopWindow) => `asof-${win.id}`;

  /**
   * The comparison forks a closed tab or a crash left running: processes this device forked
   * (`parentPid` and `ownerKey`, as the process tree recorded the fork) whose pid is in this
   * window's comparison namespace and that no comparison open in this tab owns.
   */
  async function leftComparisons(mode: Mode, win: DesktopWindow): Promise<string[]> {
    if (typeof list !== 'function' || typeof deviceKey !== 'function') return [];
    const key = await deviceKey(mode);
    if (typeof key !== 'string' || !key) return [];
    const prefix = kernelPid(asOfWindow(win), 'x').slice(0, -1);
    const open = new Set(comparisonsOf(mode, win).values());
    return Object.values((await list(mode)) ?? {}).filter(proc => record(proc) && typeof proc.pid === 'string' &&
      typeof proc.parentPid === 'string' && proc.ownerKey === key && proc.pid.startsWith(prefix) &&
      !['exited', 'killed'].includes(proc.status as string) && !open.has(proc.pid)).map(proc => proc.pid as string);
  }

  /** The descriptor of the machine's kernel program, when it has one. */
  const kernelDescriptor = (): string | undefined => (programs()?.[KERNEL_PROGRAM] as { descriptorRef?: string } | null | undefined)?.descriptorRef;
  async function endComparison(mode: Mode, win: DesktopWindow, cell: string) {
    const open = comparisonsOf(mode, win);
    const pid = open.get(cell);
    if (!pid) return false;
    const ended = await createKernelSession({
      transport: transport(mode), window: asOfWindow(win),
      descriptorRef: kernelDescriptor() ?? null, topic,
    }).end(pid);
    open.delete(cell);
    return ended;
  }

  // While a cell runs, what this device downloads for it (the Python image and packages a cold
  // kernel start reads) shows as bytes so far, out of a total only when every read declared one.
  // It stops listening once those reads are done, or when the cell ends.
  function watchDownloads(mode: Mode, report: OnProgress | null) {
    if (typeof onContentProgress !== 'function' || typeof report !== 'function') return { report, stop() {} };
    const tally = downloadProgress();
    const reading = new Set<string>();
    let fetches: Parameters<OnProgress>[0] = NO_FETCHES;
    let stopped = false;
    let download: { received: number; total: number | null; fraction: number | null; text: string } | null = null;
    let off: (() => void) | null | undefined = null;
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
    return { report: (value: Parameters<OnProgress>[0]) => { fetches = value; emit(); }, stop };
  }

  function templatePidForKernel(descriptorRef: unknown): string | null {
    if (typeof descriptorRef !== 'string' || !descriptorRef.startsWith('cas:sha256-')) return null;
    return `tpl-python-kernel-${descriptorRef.slice('cas:sha256-'.length, 'cas:sha256-'.length + 12)}`;
  }

  // A shared kernel template is forked only when an administrator booted it as a template with the
  // kernel's own argv, env and cwd (the process tree marks it `sharedTemplate`).
  const kernelBoot = kernelUpdates.spawn({ pid: 'tpl-python-kernel', descriptorRef: 'cas:sha256-' })[0]?.input.arguments as unknown as { argv: string[]; env: Record<string, string>; cwd: string };
  function isCleanTemplateProc(proc: KernelProc | null | undefined, descriptorRef: string) {
    return isCleanTemplateProcess(proc, {
      descriptorRef,
      readyCheck: p => isCleanKernelTemplate(p, descriptorRef),
      profile: { argv: kernelBoot.argv, env: kernelBoot.env, cwd: kernelBoot.cwd },
    });
  }

  async function warmSharedTemplate(mode: Mode): Promise<{ pid: string; step: number | null; checkpointRoot: string | null; reused: boolean; skipped?: string }> {
    const descriptorRef = kernelDescriptor();
    if (typeof descriptorRef !== 'string') {
      throw refusal('kernel:no_program', 'This Desktop has no CPython kernel program yet.');
    }
    const program = { descriptorRef };
    // A `cas:sha256-` reference names a template pid; anything else is no kernel program
    const tplPid = templatePidForKernel(program.descriptorRef) as string;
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
    const check = (procs: KernelProcs) => {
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
      const error = cause as Partial<KernelError> | null | undefined;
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

  function kernelFor(win: DesktopWindow, mode: Mode = win.isLocal ? 'private' : 'shared') {
    const handle = runRequest(win, mode);
    return async (raw: unknown, { signal = null, progress = null }: { signal?: AbortSignal | null; progress?: OnProgress | null } = {}) => {
      const request = kernelRequest(raw);
      if (request.op !== 'execute' && request.op !== 'execute-as-of') return handle(request, { signal, progress });
      const loading = watchDownloads(mode, progress);
      try { return await handle(request, { signal, progress: loading.report }); } finally { loading.stop(); }
    };
  }
  kernelFor.subscribeStatus = (mode: Mode, target: string | { pid?: unknown; winId?: unknown } | null | undefined, listener: StatusListener) => {
    if (typeof listener !== 'function') return () => {};
    const pid = typeof target === 'string' ? target : (typeof target?.pid === 'string' ? target.pid : null);
    const winId = typeof target === 'object' && target && typeof target.winId === 'string' && target.winId ? target.winId : null;
    const validPid = pid && PID.test(pid) ? pid : null, hasPid = validPid !== null;
    if (!hasPid && !winId) return () => {};
    const cleanups: (() => void)[] = [];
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
  kernelFor.notifyProcessChange = (pid: string | null = null) => {
    // The log changed: what this browser checked may have too (looked at once it is quiet)
    trustWatch?.poke();
    if (awaitedRuns.size > 0) void lookForAwaitedRuns(pid).catch(error => onError(error, 'Reading a cell run'));
    const pushedPids = new Set<string>();
    for (const key of statusListeners.keys()) {
      const idx = key.indexOf(':');
      const mode = key.slice(0, idx) as Mode;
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
      const mode = wKey.slice(0, idx) as Mode;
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
  async function lookForAwaitedRuns(pid: string | null) {
    const found = await Promise.all([...awaitedRuns].filter(([, wait]) => !pid || wait.pid === pid).map(async ([key, wait]) =>
      (await runOf(wait.mode, wait.pid, wait.request)) !== null && awaitedRuns.delete(key)));
    if (found.includes(true)) kernelFor.trustChanged();
  }
  const trustWatch = checks ? createTrustWatch({ costs: checks.costs, onChange: () => kernelFor.trustChanged(), delayMs: checks.delayMs }) : null;
  checks?.onChecked?.(() => trustWatch?.checked());
  const warming = new Map<string, ReturnType<typeof warmSharedTemplate>>();
  kernelFor.warmTemplate = (mode: Mode = 'shared') => {
    const key = mode + ':' + kernelDescriptor();
    if (!warming.has(key)) {
      warming.set(key, warmSharedTemplate(mode).finally(() => warming.delete(key)));
    }
    return warming.get(key);
  };
  kernelFor.templatePidFor = templatePidForKernel;
  return kernelFor;

  function runRequest(win: DesktopWindow, mode: Mode) {
    return async (request: KernelRequest, { signal = null, progress = null }: { signal?: AbortSignal | null; progress?: OnProgress | null } = {}): Promise<unknown> => {
      if (request.op === 'warm-template') {
        return kernelFor.warmTemplate(mode);
      }
      if (request.op === 'end-as-of') return { ended: await endComparison(mode, win, request.cell) };
      if (request.op === 'sweep-comparisons') {
        const pids = await leftComparisons(mode, win);
        const session = createKernelSession({
          transport: transport(mode), window: asOfWindow(win),
          descriptorRef: kernelDescriptor() ?? null, topic,
        });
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
      const badge = async (run: RunEvidence) => {
        const answer = typeof trust === 'function' ? await trust(mode, run) : null;
        if (!answer) return run.mine ? { state: 'ran-here', label: 'Ran here' } : { state: 'unknown', label: 'Not checked here' };
        return {
          state: String(answer.state), label: String(answer.label),
          ...(typeof answer.tone === 'string' && { tone: answer.tone }), ...(typeof answer.detail === 'string' && { detail: answer.detail }),
          ...(typeof answer.signer === 'string' && answer.signer && { signer: answer.signer }),
        };
      };
      if (request.op === 'trust') {
        // Who ran a cell, and what it printed, is the process tree's record of the run (kernel-runs.mjs):
        // the notebook only names the run, and its outputs are compared with the run's reply
        let run = await runOf(mode, request.pid, request.request);
        if (!run) {
          const key = `${mode}:${request.pid}:${request.request}`;
          awaitedRuns.delete(key);
          awaitedRuns.set(key, { mode, pid: request.pid, request: request.request });
          // Not empty after set above
          if (awaitedRuns.size > AWAITED_RUNS_KEPT) awaitedRuns.delete(awaitedRuns.keys().next().value as string);
          // It may have arrived between the read and the wait for it
          run = await runOf(mode, request.pid, request.request);
          if (run) awaitedRuns.delete(key);
        }
        if (!run) return {
          state: 'unknown', label: 'No signed run found', tone: 'warning',
          detail: 'The notebook names a run its kernel does not record (it may not have reached this browser yet).',
        };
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
        const runs: SignedRun[] = [];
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
      const { cell, source, intent, named, maxQuanta, stream } = request as Partial<Extract<KernelRequest, { op: 'execute' }>> & { cell: string; source: string; named: KernelName | null };
      const descriptorRef = kernelDescriptor();
      if (typeof descriptorRef !== 'string')
        throw refusal('kernel:no_program', 'This Desktop has no CPython kernel program yet.');
      const program = { descriptorRef };
      const runs: SignedRun[] = [];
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
        // `has` answered above
        const pendingWarm = warming.get(warmKey) as NonNullable<ReturnType<typeof warming.get>>;
        if (signal) {
          if (signal.aborted) throw interrupted();
          await new Promise<void>((resolve, reject) => {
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
      const session = (window: string, newId?: () => string) => createKernelSession({
        transport: transport(mode, runs, progress, template), window, descriptorRef: program.descriptorRef, topic,
        permissions: effectivePermissions,
        ...(template && { templatePid: template.pid }),
        ...(newId && { newId }),
      });
      const kernelSession = session(win.id);
      if (request.op === 'execute-as-of') {
        // A fork of the kernel as it was then, in a window of its own: the present kernel and
        // the notebook's record stay as they are.
        const then = named as KernelName;
        const head = (await read(mode, then.pid)).proc ?? null;
        const point = kernelPointAt(head, now() - request.minutesAgo * 60_000, then.pid);
        if (!point) {
          const first = head?.stepHistory?.[0]?.timeMs;
          throw refusal('kernel:no_point', 'The kernel kept no state from that long ago' +
            (Number.isFinite(first) ? `; its earliest kept state is from ${new Date(first as number).toLocaleTimeString()}.` : '.'));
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
        return { reply: await stored(mode, result.reply as KernelReply), kernel: result.kernel, point: { step: point.step, timeMs: point.timeMs } };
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
        // No run here yields after its first quantum
        stored(mode, result.reply as KernelReply),
        run ? badge({ signerKey: null, factId: null, mine: true, output: 'matches' }).catch(() => null) : Promise.resolve(null),
      ]);
      return {
        kernel: result.kernel, reply: replyOut, decision: result.decision === 'spawn' && result.kernel?.forkedFromTemplate ? 'fork' : result.decision, requeued: result.requeued,
        ...(result.fetches && { fetches: result.fetches }),
        ...(run && { run }),
        ...(trustOut && { trust: trustOut }),
      };
    };
  }
}
