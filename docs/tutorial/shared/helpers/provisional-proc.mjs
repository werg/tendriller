// SPDX-License-Identifier: MIT
/**
 * Coalesce input into replaceable previews and submit one frozen process
 * operation per batch. A shared tab can observe and recover its original
 * attempt without signing that intent again under another identity.
 */

import { outputLength } from '@chronolog/wasm-os/run-output';
import { interactionUpdates, procBasis, processNotSent, processRefusal, sameProcBasis } from './proc-operation.mjs';
import { explainFailure } from '@chronolog/wasm-os/friendly-errors';
import { createTypedInput, isLongInput } from '@chronolog/wasm-os/typed-input';
export { terminalJobUpdates, templateForkUpdates, roomProcessPermissions, roomTemplatePermissions, submitProcessWindow, createProcOutbox, planProcOperation, procBasis, processRefusal, writeRefusal } from './proc-operation.mjs';

/** @typedef {import('@chronolog/wasm-os/shapes').ProcRecord} ProcRecord */
/** @typedef {import('@chronolog/wasm-os/shapes').CommandUpdate} CommandUpdate */
/** @typedef {import('@chronolog/wasm-os/proc-interactions').ProcBasis} ProcBasis */
/** @typedef {import('@chronolog/wasm-os/proc-interactions').DriveReads} DriveReads */
/** @typedef {import('@chronolog/wasm-os/proc-interactions').ProcessSubmission} ProcessSubmission */
/** @typedef {import('@chronolog/wasm-os/proc-interactions').ProcOperation} ProcOperation */
/** @typedef {import('./canvas-view.mjs').CanvasGhost} DraftOverlay */
/**
 * One input a person queued for a process: `opKind` is `stdin`, `resize`, `signal`, `message` or
 * `interaction`, and the fields beside it go with that kind.
 * @typedef {object} ProvisionalOp
 * @property {string} [id]
 * @property {string} opKind
 * @property {unknown} [data]
 * @property {number} [cols]
 * @property {number} [rows]
 * @property {string} [signal]
 * @property {readonly { data?: string, expect?: { status?: string, write?: string } }[]} [steps]
 * @property {string} [replaceKey] a later op with the same key replaces it
 * @property {boolean} [deferPreview]
 * @property {boolean} [predicted] the widget already painted it
 * @property {boolean} [barrier] commit at once
 * @property {boolean} [flushVfs]
 * @property {boolean} [dropIfStale]
 * @property {readonly string[]} [dependsOn]
 * @property {number} [createdAtMs]
 * @property {number} [updatedAtMs]
 */
/** What orders batches the same way on every replica. @typedef {{ baseStep?: number, createdAtMs?: number, authorId?: string, authorTimeMs?: number, batchId?: string }} BatchOrder */
/**
 * A tab's inputs not yet settled, frozen when they commit.
 * @typedef {object} ProvisionalBatch
 * @property {string} batchId
 * @property {string} [authorId]
 * @property {string} [authorLabel]
 * @property {number} rev
 * @property {number} baseStep
 * @property {string | null} [baseCheckpointRoot]
 * @property {ProcBasis} [baseBasis]
 * @property {string | null} [baseStatus]
 * @property {number} [baseStdoutLen]
 * @property {number} [baseStderrLen]
 * @property {number | null} [baseTtyCols]
 * @property {number | null} [baseTtyRows]
 * @property {boolean | null} [baseTtyRaw]
 * @property {boolean | null} [baseTtyEcho]
 * @property {boolean} [waitForPeer]
 * @property {DriveReads} [expectedReads] a staged draft's file heads
 * @property {string[]} [paths] the files a staged draft depends on
 * @property {string | null} [parentBatchId]
 * @property {readonly string[]} [dependsOn]
 * @property {number} createdAtMs
 * @property {number} updatedAtMs
 * @property {number} authorTimeMs
 * @property {'draft' | 'provisional' | 'committing' | 'committed' | 'dropped'} status
 * @property {boolean} [conflict]
 * @property {boolean} [forceImmediate]
 * @property {boolean} [lastPredicted]
 * @property {boolean} [lineModeRebase]
 * @property {boolean} [piece] of a long text: it lands on whatever the process is by then
 * @property {string} [lastError]
 * @property {ProvisionalOp[]} ops
 */
/** A peer's batch as its signal last said. @typedef {ProvisionalBatch & { receivedAt: number, committedStep?: number, committedBasis?: ProcBasis }} RemoteBatch */
/** A `chronolog-provisional-proc/v1` signal. @typedef {RemoteBatch & { format: string, pid: string, authorId: string, draftOverlay?: DraftOverlay | null }} ProvisionalMessage */
/** What a preview evaluates for one batch. @typedef {{ batchId: string, authorId?: string, operationId?: string, authorTimeMs?: number, dependsOn?: readonly string[], updates: readonly CommandUpdate[] }} PreviewBatch */
/** @typedef {{ proc?: ProcRecord | null, batchResults?: readonly { batchId: string, accepted?: boolean, conflict?: boolean, reason?: string | null }[] }} PreviewAnswer */
/** @typedef {{ acceptedIndices?: readonly number[], rejected?: readonly { index: number, reason: string }[] }} ConflictAnswer */
/**
 * A window group's `signals`, as far as previews are shared.
 * @typedef {object} ProvisionalSignals
 * @property {boolean} [available]
 * @property {(topic: string, payload: Record<string, unknown>) => Promise<unknown>} send
 * @property {(options: { topics: string[], signal: AbortSignal }) => AsyncIterable<{ payload?: unknown }>} subscribe
 */
/** @typedef {string | { stage?: unknown, detail?: unknown, received?: unknown, total?: unknown, fraction?: unknown } | null | undefined} PrepareProgress */
/**
 * What `prepareOperation` is asked to plan.
 * @typedef {object} PrepareAttempt
 * @property {string} operationId
 * @property {CommandUpdate[]} updates
 * @property {ProcBasis | undefined} expected
 * @property {true} includePreview
 * @property {boolean} [conditional]
 * @property {DriveReads} [expectedReads]
 * @property {boolean} effectFree
 * @property {boolean} ordered
 * @property {number} [authorTimeMs]
 * @property {readonly string[]} dependsOn
 */
/** @typedef {ReturnType<typeof import('./proc-operation.mjs').createProcOutbox>} ProcOutbox */
/** How far a transfer the commit waits for has got. @typedef {{ received: number, total: number | null, fraction: number | null }} CommitTransfer */
/**
 * What the input pill shows.
 * @typedef {object} ProvisionalStatus
 * @property {boolean} pendingExit
 * @property {'idle' | 'conflict' | 'queued' | 'committing' | 'provisional' | 'remote' | 'rebased' | 'settled'} phase
 * @property {boolean} heldLine
 * @property {boolean} awaitingConfirmation
 * @property {boolean} staleDraft
 * @property {string} text
 * @property {string | null} commitStage
 * @property {string} commitDetail
 * @property {CommitTransfer | null} commitProgress
 * @property {boolean} canCancelCommit
 * @property {boolean} timedOut
 * @property {number} localRev
 * @property {number} localOpCount
 * @property {number} deferredCount
 * @property {(string | undefined)[]} remoteAuthors
 * @property {boolean} hasConflict
 * @property {boolean} canFlushNow
 * @property {boolean} hasDraft
 * @property {boolean} receiptUnknown
 * @property {boolean} refused
 * @property {number} pendingReceipts
 */
/** How a preview is shown beside the process. @typedef {{ provisional: boolean, remoteCount: number, localCount: number, hasConflict?: boolean }} DisplayInfo */

export const PROVISIONAL_SIGNAL_FORMAT = 'chronolog-provisional-proc/v1';

export const provisionalTopicFor = (/** @type {string} */ pid) => `os-proc-provisional:${pid}`;

const RETRYABLE_CONFLICT_PATTERNS = [
  'proc:http_pending',
  'proc:inbox_full',
  'proc:continuation_fenced',
  'proc:deadline_not_due',
];

export function isRetryableConflictReason(/** @type {unknown} */ reason) {
  const text = String(reason ?? '');
  return RETRYABLE_CONFLICT_PATTERNS.some(code => text.includes(code));
}

/** The process takes no more input now: what was typed waits, and goes once the process has moved. */
const hasNoRoom = (/** @type {unknown} */ reason) => /\bproc:(?:inbox_full|http_pending)\b/u.test(String(reason ?? ''));

/**
 * Compact `incomingOp` into an uncommitted provisional op list.
 * Preserve the order of terminal interactions while reducing redundant draft updates:
 * - Adjacent `stdin` chunks concatenate into a single atomic burst.
 * - Consecutive resizes replace one another. Across terminal input, preserve both.
 * - Ops carrying `replaceKey` (e.g. `view:filter`) overwrite earlier pending ops
 *   with the same key.
 *
 * @param {readonly ProvisionalOp[] | null | undefined} existingOps
 * @param {ProvisionalOp | null | undefined} incomingOp
 * @param {{ orderedInput?: boolean }} [options]
 * @returns {ProvisionalOp[]}
 */
export function compactProvisionalOps(existingOps, incomingOp, { orderedInput = false } = {}) {
  const ops = Array.isArray(existingOps) ? existingOps.map(op => ({ ...op })) : [];
  if (!incomingOp || typeof incomingOp !== 'object') return ops;

  const op = { ...incomingOp };

  // 1. Coalesce consecutive raw stdin keystrokes into one atomic burst
  if (op.opKind === 'stdin') {
    const prev = ops[ops.length - 1];
    if (prev && prev.opKind === 'stdin') {
      ops[ops.length - 1] = {
        ...prev,
        ...(prev.deferPreview && { deferPreview: op.deferPreview === true }),
        data: `${String(prev.data ?? '')}${String(op.data ?? '')}`,
        flushVfs: Boolean(prev.flushVfs || op.flushVfs),
        barrier: Boolean(prev.barrier || op.barrier),
        updatedAtMs: op.createdAtMs ?? prev.updatedAtMs ?? prev.createdAtMs,
      };
      return ops;
    }
    ops.push(op);
    return ops;
  }

  // 2. Latest-wins TTY resize replacement
  if (op.opKind === 'resize') {
    if (orderedInput) {
      if (ops.at(-1)?.opKind === 'resize') ops.pop();
      return [...ops, op];
    }
    return [...ops.filter(item => item.opKind !== 'resize'), op];
  }

  // 3. Explicit replacement key (e.g. a view's filter or sort)
  if (typeof op.replaceKey === 'string' && op.replaceKey.length > 0) {
    const filtered = ops.filter(item => item.replaceKey !== op.replaceKey);
    filtered.push(op);
    return filtered;
  }

  ops.push(op);
  return ops;
}

/**
 * Convert a compacted provisional op list into Chronolog `procs` topic updates.
 * - `stepMode: 'final'` packs all ops into one multi-part update where intermediate ops queue
 *   into `proc.inbox` (`step: false`) and the final op runs one continuation quantum (`step: true`).
 * - `stepMode: 'each'` emits an array of single-op update arrays (each with `step: true`) for
 *   incremental per-op conflict probing.
 *
 * @overload
 * @param {string} pid
 * @param {readonly ProvisionalOp[] | null | undefined} ops
 * @param {{ topic?: string, stepMode: 'each' }} options
 * @returns {CommandUpdate[][]}
 */
/**
 * @overload
 * @param {string} pid
 * @param {readonly ProvisionalOp[] | null | undefined} ops
 * @param {{ topic?: string, stepMode?: 'final' | 'editor' }} [options]
 * @returns {CommandUpdate[]}
 */
/**
 * @param {string} pid
 * @param {readonly ProvisionalOp[] | null | undefined} ops
 * @param {{ topic?: string, stepMode?: 'final' | 'editor' | 'each' }} [options]
 * @returns {CommandUpdate[] | CommandUpdate[][]}
 */
export function buildProcUpdates(pid, ops, { topic = 'procs', stepMode = 'final' } = {}) {
  const list = Array.isArray(ops) ? ops : [];
  if (list.some(op=>op.opKind==='interaction')) return interactionUpdates(pid,/** @type {readonly import('@chronolog/wasm-os/proc-interactions').TerminalOp[]} it refuses any other shape */ (list),topic);
  // Nano suppresses the intervening redraw when text and the save shortcut
  // are already queued together. Execute that boundary inside the same fact.
  if (stepMode === 'editor' && list.length === 1 && list[0].opKind === 'stdin') {
    const data = /** @type {string} a terminal's text */ (list[0].data);
    const boundary = Math.max(data.lastIndexOf('\x18'),data.lastIndexOf('\x0f'));
    if (boundary > 0) {
      return buildProcUpdates(pid, [data.slice(0,boundary),data.slice(boundary)].map(data =>
        ({...list[0],data})), {topic,stepMode:'each'}).flat();
    }
  }
  const toUpdate = (/** @type {ProvisionalOp} */ op, /** @type {boolean} */ step) => {
    if (op.opKind === 'resize') {
      return {
        topic,
        command: 'resize',
        input: { command: 'resize', arguments: { pid, cols: op.cols, rows: op.rows, step } },
      };
    }
    if (op.opKind === 'signal') {
      const sig = op.signal || 'SIGINT';
      return {
        topic,
        command: 'signal',
        input: { command: 'signal', arguments: { pid, signal: sig, ...(sig === 'SIGKILL' ? {} : { step }) } },
      };
    }
    const kind = op.opKind === 'stdin' ? 'stdin' : 'message';
    const data = typeof op.data === 'string' ? op.data : JSON.stringify(op.data ?? {});
    return {
      topic,
      command: 'deliver',
      input: { command: 'deliver', arguments: { pid, kind, data, step } },
    };
  };

  if (stepMode === 'each') {
    return list.map(op => [toUpdate(op, true)]);
  }
  return list.map((op, idx) => toUpdate(op, idx === list.length - 1));
}

/**
 * Deterministic ordering of concurrent provisional batches across all peers so every replica
 * folds multi-author overlays in the exact same order.
 *
 * @template {BatchOrder} B
 * @param {readonly B[]} batches
 */
export function orderProvisionalBatches(batches) {
  // Code-unit order, not localeCompare: collation depends on the browser's locale and ICU.
  const byCode = (/** @type {string} */ x, /** @type {string} */ y) => (x < y ? -1 : x > y ? 1 : 0);
  return [...batches].sort((a, b) =>
    (Number(a.baseStep ?? 0) - Number(b.baseStep ?? 0))
    || (Number(a.createdAtMs ?? 0) - Number(b.createdAtMs ?? 0))
    || byCode(String(a.authorId ?? ''), String(b.authorId ?? ''))
    // Within a tab two gestures can share a millisecond. Its monotonic
    // author clock keeps a queued child after its parent even with random IDs.
    || (Number(a.authorTimeMs ?? 0) - Number(b.authorTimeMs ?? 0))
    || byCode(String(a.batchId ?? ''), String(b.batchId ?? '')));
}

function summarizeBatchOps(/** @type {readonly ProvisionalOp[]} */ ops) {
  let keys = 0;
  let actions = 0;
  let resizes = 0;
  for (const op of ops) {
    if (op.opKind === 'stdin') keys += String(op.data ?? '').length;
    else if (op.opKind === 'resize') resizes += 1;
    else actions += 1;
  }
  if (keys > 0 && actions === 0) return `${keys} key${keys === 1 ? '' : 's'}`;
  if (actions > 0 && keys === 0) return `${actions} op${actions === 1 ? '' : 's'}`;
  if (keys > 0 && actions > 0) return `${keys}k+${actions}op`;
  if (resizes > 0) return 'resize';
  return '0 ops';
}

/** @param {ProvisionalOp[]} ops @param {ProcRecord | null | undefined} committedProc @param {number} batchBaseStep */
function filterObsoleteOps(ops, committedProc, batchBaseStep) {
  if (!committedProc) return ops;
  const moved = Number(committedProc.step ?? 0) > Number(batchBaseStep ?? 0);
  const tty = committedProc.tty;
  return ops.filter(op => {
    if (op.dropIfStale && moved) return false;
    if (op.opKind === 'resize' && tty && tty.cols === op.cols && tty.rows === op.rows) return false;
    return true;
  });
}

/** @param {ProcRecord} proc @param {Pick<RemoteBatch, 'committedStep' | 'committedBasis'>} preview */
function reachedPreview(proc, preview) {
  return Number(proc.step ?? 0) > Number(preview.committedStep ?? 0) ||
    Number(proc.step ?? 0) === Number(preview.committedStep ?? 0) &&
      (!preview.committedBasis || sameProcBasis(preview.committedBasis, procBasis(proc)));
}

function defaultMakeId() {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID().replace(/-/gu, '');
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Create a provisional-to-cascade input controller for one interactive process (`pid`).
 *
 * @typedef {object} ProvisionalControllerOptions
 * @property {string} pid
 * @property {'shared' | 'private'} [mode]
 * @property {string} [topic]
 * @property {string} [authorId] this tab
 * @property {string} [authorLabel]
 * @property {ProvisionalSignals | null} [signals]
 * @property {() => unknown} [canWrite]
 * @property {() => ProcRecord | null | undefined} getCommittedProc
 * @property {() => import('@chronolog/wasm-os/shapes').ProcView | null | undefined} [getInputProc] the process typed input reaches: `pid`'s, or the child it waits for. Call `changed()` whenever that one may have changed
 * @property {(() => DriveReads | null | undefined) | null} [getDraftReads] makes a shared draft staged
 * @property {(proc: ProcRecord | null | undefined) => string[]} [draftPaths]
 * @property {boolean} [stagedEditor]
 * @property {(request: { mode: 'shared' | 'private', pid: string, topic: string, batches: PreviewBatch[] }) => Promise<PreviewAnswer | null | undefined>} previewProvisional
 * @property {(request: { mode: 'shared' | 'private', pid: string, topic: string, opUpdates: CommandUpdate[][], authorTimeMs: number, dependencies: number[][] }) => Promise<ConflictAnswer>} resolveConflict
 * @property {(submission: ProcessSubmission) => unknown} [commitUpdates] used without `operationJournal`
 * @property {ProcOutbox | null} [operationJournal]
 * @property {((attempt: PrepareAttempt, options: { signal: AbortSignal, onProgress: (update: PrepareProgress) => void }) => unknown) | null} [prepareOperation] resolves with a ProcOperation, or `{ task, preview }`
 * @property {boolean} [orderedInput]
 * @property {boolean | (() => boolean)} [rebaseLineMode]
 * @property {() => unknown} [allowOrdered]
 * @property {boolean} [holdForBarrier]
 * @property {(() => Promise<ProcRecord | null | undefined>) | null} [refreshCommitted]
 * @property {(proc: ProcRecord, info: DisplayInfo) => unknown} [onDisplayProc]
 * @property {((status: ProvisionalStatus) => unknown) | null} [onStatus]
 * @property {((author: string, label: string, overlay: DraftOverlay | null) => unknown) | null} [onRemoteDraft]
 * @property {((error: Error, context?: { operationId?: string }) => unknown) | null} [onError]
 * @property {number} [debounceMs]
 * @property {number} [maxWaitMs]
 * @property {number} [previewDebounceMs]
 * @property {number} [previewMaxWaitMs]
 * @property {number} [maxOpsPerBatch]
 * @property {number} [signalThrottleMs]
 * @property {number} [remoteTtlMs]
 * @property {number} [noticeTtlMs]
 * @property {number} [prepareTimeoutMs]
 * @property {number | null} [prepareMaxTimeoutMs]
 * @property {number} [sendTimeoutMs]
 * @property {() => number} [now]
 * @property {() => string} [makeId]
 */
/**
 * @param {ProvisionalControllerOptions} options
 */
export function createProvisionalProcController({
  pid,
  mode = 'shared',
  topic = 'procs',
  authorId,
  authorLabel = 'peer',
  signals = null,
  canWrite = () => true,
  getCommittedProc,
  getInputProc = getCommittedProc,
  getDraftReads = null,
  draftPaths = () => [],
  stagedEditor = false,
  previewProvisional,
  resolveConflict,
  commitUpdates,
  operationJournal = null,
  prepareOperation = null,
  orderedInput = false,
  rebaseLineMode = false,
  allowOrdered = () => false,
  holdForBarrier = false,
  refreshCommitted = null,
  onDisplayProc,
  onStatus = null,
  onRemoteDraft = null,
  onError = null,
  debounceMs = 300,
  maxWaitMs = 1100,
  previewDebounceMs = 0,
  previewMaxWaitMs = 160,
  maxOpsPerBatch = 40,
  signalThrottleMs = 40,
  remoteTtlMs = 8_000,
  noticeTtlMs = 2_800,
  prepareTimeoutMs = 45_000,
  prepareMaxTimeoutMs = null,
  sendTimeoutMs = 30_000,
  now = () => Date.now(),
  makeId = defaultMakeId,
} = /** @type {ProvisionalControllerOptions} a caller passes them */ ({})) {
  const staged = mode === 'shared' && Boolean(getDraftReads);
  if (staged) {
    if (!prepareOperation) throw Error('A staged draft requires conditional operation planning.');
    // Draft keystrokes, including answers to prompts, stay on this device.
    signals = null;
  }
  const isRebaseLineMode = () => typeof rebaseLineMode === 'function' ? Boolean(rebaseLineMode()) : Boolean(rebaseLineMode);
  const canRebaseLineProc = (/** @type {ProcRecord | null | undefined} */ proc, /** @type {ProcBasis | undefined} */ baseBasis) => Boolean(
    isRebaseLineMode() && !holdForBarrier && !staged
    && proc?.incarnation != null && proc.incarnation === baseBasis?.incarnation
    && proc.status === 'waiting' && proc.waitReason === 'stdin'
    && proc.tty?.echo && !proc.tty.raw && !proc.httpRequest && !proc.frame?.request,
  );
  const stepMode = staged && stagedEditor ? 'editor' : 'final';
  const signalTopic = provisionalTopicFor(pid);
  const batchKey = (/** @type {string | undefined} */ author, /** @type {string} */ id) => JSON.stringify([author, id]);
  const signalAc = new AbortController();

  let destroyed = false;
  let releasePeerWait = /** @type {(() => void) | null | undefined} */ (undefined);
  let localDraft = /** @type {ProvisionalBatch | null} */ (null);        // Active mutable provisional batch (`status: 'provisional'`)
  let committingBatch = /** @type {ProvisionalBatch | null} */ (null);   // Frozen batch currently promoting to a cascade commit
  let deferredOps = /** @type {ProvisionalOp[]} */ ([]);         // Retryable ops temporarily blocked (e.g. `proc:http_pending`)
  let localDraftOverlay = /** @type {DraftOverlay | null} */ (null); // Live mid-drag canvas ghost
  const finishedBatches = /** @type {Map<string, number>} */ (new Map());
  const remoteBatches = /** @type {Map<string, RemoteBatch>} */ (new Map()); // key `${authorId}:${batchId}` -> latest remote batch message
  const remoteDrafts = /** @type {Map<string, { label: string, overlay: DraftOverlay, updatedAtMs: number }>} */ (new Map());  // by authorId

  /** @typedef {ReturnType<typeof setTimeout>} Timer */
  let debounceTimer = /** @type {Timer | undefined} */ (undefined);
  let maxWaitTimer = /** @type {Timer | undefined} */ (undefined);
  let previewDebounceTimer = /** @type {Timer | undefined} */ (undefined);
  let previewMaxWaitTimer = /** @type {Timer | undefined} */ (undefined);
  let signalTimer = /** @type {Timer | undefined} */ (undefined);
  let lastSignalSentAt = 0;
  let remotePruneTimer = /** @type {ReturnType<typeof setInterval> | undefined} */ (undefined);
  let noticeTimer = /** @type {Timer | undefined} */ (undefined);
  let transientNotice = /** @type {{ kind: 'rebased' | 'conflict' | 'queued' | 'settled', text: string } | null} */ (null);
  // Signed input the log refused after this tab showed it: it stays on the pill until the user
  // dismisses it (dismissRefusal), never only a notice that times out
  let refusedInput = /** @type {{ id: string, text: string } | null} */ (null);

  let plannedPreview = /** @type {{ proc: ProcRecord, basis: ProcBasis } | null} */ (null);
  let previewInFlight = false;
  let previewDirty = false;
  let lastPreviewSig = '';
  let lastDisplayedKey = '';

  let commitInFlight = false;
  let commitWaiters = /** @type {((value?: unknown) => void)[]} */ ([]);
  // Facts fold in authored order (authorTimeMs, factId). A batch typed in the
  // same millisecond as the one before it would otherwise fold ahead of it
  // half the time and arrive before the prompt it answers.
  // Each new batch is authored strictly after every earlier one.
  let lastAuthorTimeMs = -Infinity;
  let recoveryTimer = /** @type {Timer | undefined} */ (undefined);
  let staleDraft = false;
  // Only an echo-enabled cooked terminal can predict a complete partial
  // line. Raw keys, controls, resizes and a line terminator need the guest.
  const echoOnly = (/** @type {ProvisionalBatch | null | undefined} */ batch) => Boolean(batch?.ops.length && !batch.forceImmediate &&
    batch.ops.every(op => op.opKind === 'stdin' && op.deferPreview === true));
  let suspendedBatch = /** @type {ProvisionalBatch | null} */ (null);
  let suspendedReason = /** @type {string | null} */ (null);
  let suspendedTimedOut = false;
  let retrySuspended = false;
  let commitStage = /** @type {string | null} */ (null);
  let commitDetail = '';
  let commitProgress = /** @type {CommitTransfer | null} */ (null);
  let commitAbortController = /** @type {AbortController | null} */ (null);
  let commitSigned = false;
  const resolvedPrepareTimeoutMs = Number.isFinite(prepareTimeoutMs) && prepareTimeoutMs > 0 ? prepareTimeoutMs : 0;
  const resolvedPrepareMaxTimeoutMs = resolvedPrepareTimeoutMs > 0
    ? (prepareMaxTimeoutMs !== null && Number.isFinite(prepareMaxTimeoutMs) && prepareMaxTimeoutMs > 0
      ? Math.max(resolvedPrepareTimeoutMs, prepareMaxTimeoutMs)
      : Math.max(resolvedPrepareTimeoutMs * 4, resolvedPrepareTimeoutMs))
    : 0;
  const resolvedSendTimeoutMs = Number.isFinite(sendTimeoutMs) && sendTimeoutMs > 0 ? sendTimeoutMs : 0;
  // Keep the original operation until its receipt settles.
  /** @typedef {{ operationId: string, batch: ProvisionalBatch, expected: ProcBasis | undefined, projection: ProcBasis | null, held: boolean, sending: boolean, early: import('./proc-operation.mjs').OutboxSettlement | null }} SignedBatch */
  const signedBatches = /** @type {SignedBatch[]} */ ([]);
  // Input the session refused against its own order waits for settlement.
  // Later input must not be signed ahead of it.
  const inputHeld = () => signedBatches.some(entry => entry.held);

  // A process takes only so much input at once. A long text goes in pieces, each a batch of its own,
  // and so does what the process had no room for. What is typed meanwhile stays behind it.
  let pieceBatch = /** @type {ProvisionalBatch | null} */ (null);   // the next piece, not committing yet
  let piece = /** @type {{ batchId: string, resolve: () => void, reject: (error: unknown) => void } | null} */ (null); // from its sending until it is accepted or refused
  let inputWaiting = false;
  const sendPiece = (/** @type {ProvisionalOp} */ op) => new Promise(/** @param {(value?: unknown) => void} resolve */ (resolve, reject) => {
    const t = now(), batchId = makeId();
    piece = { batchId, resolve, reject };
    pieceBatch = { batchId, authorId, authorLabel, rev: 1, baseStep: 0, createdAtMs: t, updatedAtMs: t, authorTimeMs: t,
      status: 'provisional', piece: true, ops: [{ ...op, id: makeId(), createdAtMs: t }] };
    if (localDraft) localDraft.forceImmediate = true;
    void runCommitLoop();
  });
  const settlePiece = (/** @type {string} */ batchId, /** @type {unknown} */ error = undefined) => {
    if (piece?.batchId !== batchId) return;
    const { resolve, reject } = piece;
    piece = null;
    pieceBatch = null;
    if (error === undefined) resolve();
    else reject(error);
  };
  const typed = createTypedInput({
    send: data => sendPiece({ opKind: 'stdin', data }),
    interrupt: () => sendPiece({ opKind: 'signal', signal: 'SIGINT' }),
    getProc: () => getInputProc() ?? null,
    onWaiting: waiting => { inputWaiting = waiting !== null; emitStatus(); },
    onStop: error => {
      if (/** @type {Partial<AttemptError> | null | undefined} */ (error)?.cancelled) return;
      const plain = explainFailure(error);
      refuseInput(`typed.${makeId()}`, plain ? `${plain.title} ${plain.next}` : `Input not sent · ${/** @type {Error | undefined} */ (error)?.message ?? error}`);
      onError?.(/** @type {Error} */ (error));
    },
  });
  /** The text at the end of the draft, taken out of it: what follows it goes with it. */
  const takeTypedText = () => {
    const last = localDraft?.ops.at(-1);
    if (!localDraft || last?.opKind !== 'stdin') return '';
    localDraft.ops = localDraft.ops.slice(0, -1);
    localDraft.rev += 1;
    if (!localDraft.ops.length) {
      sendSignalNow({ batchId: localDraft.batchId, rev: localDraft.rev, status: 'dropped', ops: [] });
      localDraft = null;
      clearDebounceTimers();
    }
    return String(last.data ?? '');
  };
  /** Forget typed text that was not sent. What is on its way still arrives. */
  const dropTyped = () => {
    typed.drop();
    const waiting = pieceBatch ?? (suspendedBatch?.piece ? suspendedBatch : null);
    if (!waiting) return;
    if (waiting === suspendedBatch) suspendedBatch = suspendedReason = null;
    settlePiece(waiting.batchId, Object.assign(new Error('Input discarded.'), { cancelled: true }));
  };
  /** Whether `ops`, refused for `reason`, now wait for room, before all that was typed since. */
  const waitForRoom = (/** @type {readonly ProvisionalOp[]} */ ops, /** @type {unknown} */ reason) => {
    if (staged || !hasNoRoom(reason) || !ops.some(op => op.opKind === 'stdin') ||
        !ops.every(op => ['stdin', 'resize', 'signal'].includes(op.opKind))) return false;
    const later = localDraft?.ops ?? [];
    localDraft = null;
    clearDebounceTimers();
    for (const op of [...ops, ...later]) {
      if (op.opKind === 'stdin') typed.type(String(op.data ?? ''));
      else controller.enqueue(op);
    }
    return true;
  };

  const committedBaseKey = (/** @type {ProcRecord | null | undefined} */ proc) => `${proc?.stateRoot ?? ''}:${proc?.step ?? -1}:${proc?.checkpointRoot ?? ''}:${outputLength(proc)}:${proc?.frame?.count ?? 0}:${proc?.tty?.cols ?? 0}x${proc?.tty?.rows ?? 0}`;

  const emitStatus = () => {
    if (!onStatus || destroyed) return;
    const activeRemotes = [...remoteBatches.values()].filter(b => b.status === 'provisional' || b.status === 'committing');
    const remoteAuthors = [...new Set(activeRemotes.map(b => b.authorLabel || b.authorId))];
    const localOps = [...(committingBatch?.ops ?? []), ...(suspendedBatch?.ops ?? []), ...(localDraft?.ops ?? [])];
    const hasLocal = localOps.length > 0;
    const pendingExit = localOps.find(op=>op.opKind==='interaction' && op.steps?.at(-1)?.expect?.status==='exited');
    const isCommitting = Boolean(committingBatch);
    const deferredCount = deferredOps.length;
    const hasConflict = activeRemotes.some(b => b.conflict) || Boolean(localDraft?.conflict);

    const delivery = operationJournal?.status();
    const heldLine = !staleDraft && echoOnly(localDraft);
    let phase = /** @type {ProvisionalStatus['phase']} */ ('idle');
    let text = '';
    if (delivery?.unreadable || delivery?.unknown) {
      phase = 'conflict';
      text = delivery.unreadable ? 'Saved input unavailable' : 'Receipt unknown · retry delivery';
    } else if (refusedInput) {
      phase = 'conflict';
      text = refusedInput.text;
    } else if (suspendedBatch) {
      phase = 'conflict';
      text = suspendedReason || 'Input unsent · retry send';
    } else if (staleDraft) {
      phase = 'conflict';
      text = staged ? 'Shared state changed · draft paused' : 'Prompt changed · discard the pending input';
    } else if (releasePeerWait) {
      phase = 'queued';
      text = 'Waiting for the previous edit to sync…';
    } else if (inputWaiting && !isCommitting) {
      phase = 'queued';
      text = explainFailure('proc:input_waiting')?.title ?? 'Waiting for the program to read…';
    } else if (isCommitting) {
      phase = 'committing';
      const defaultText = pendingExit ? (pendingExit.flushVfs ? 'Saving and closing…' : 'Closing…') :
        mode === 'private' ? 'Applying input…' : `Committing ${summarizeBatchOps(/** @type {ProvisionalBatch} */ (committingBatch).ops)}…`;
      text = commitDetail || defaultText;
    } else if (hasLocal) {
      phase = hasConflict ? 'conflict' : 'provisional';
      const preview = staged || mode === 'private' ? 'Local preview' : 'Preview';
      text = heldLine ? 'Local draft · Enter to run' :
        `${preview} · ${summarizeBatchOps(localOps)}${remoteAuthors.length ? ` · +${remoteAuthors.length} peer${remoteAuthors.length === 1 ? '' : 's'}` : ''}`;
    } else if (transientNotice) {
      phase = transientNotice.kind;
      text = transientNotice.text;
    } else if (deferredCount > 0) {
      phase = 'queued';
      text = `⏳ ${deferredCount} op${deferredCount === 1 ? '' : 's'} queued (busy)`;
    } else if (remoteAuthors.length > 0) {
      phase = 'remote';
      const who = remoteAuthors.slice(0, 2).join(', ');
      text = `⚡ ${who} editing…`;
    }

    const canCancelCommit = Boolean(isCommitting && commitAbortController && !commitSigned);
    onStatus({
      pendingExit: Boolean(pendingExit),
      phase,
      heldLine,
      // Custody makes input durable here. A provisional acceptance can
      // still be revised, so don't imply peers have already confirmed it.
      awaitingConfirmation: Boolean(delivery?.pending || delivery?.watching),
      staleDraft,
      text,
      commitStage: isCommitting ? commitStage : null,
      commitDetail: isCommitting ? commitDetail : '',
      commitProgress: isCommitting && commitProgress ? { ...commitProgress } : null,
      canCancelCommit,
      timedOut: Boolean(suspendedBatch && suspendedTimedOut),
      localRev: localDraft?.rev ?? committingBatch?.rev ?? 0,
      localOpCount: localOps.length,
      deferredCount,
      remoteAuthors,
      hasConflict,
      canFlushNow: Boolean(!delivery?.unreadable && (delivery?.unknown || !staleDraft && (suspendedBatch || localDraft?.ops.length) && !isCommitting)),
      hasDraft: Boolean(suspendedBatch || localDraft?.ops.length || typed.busy),
      receiptUnknown: Boolean(delivery?.unknown),
      refused: Boolean(refusedInput),
      pendingReceipts: delivery?.pending ?? 0,
    });
  };

  const setNotice = (/** @type {NonNullable<typeof transientNotice>['kind']} */ kind, /** @type {string | null} */ text) => {
    clearTimeout(noticeTimer);
    transientNotice = text ? { kind, text } : null;
    emitStatus();
    if (text) {
      noticeTimer = setTimeout(() => {
        transientNotice = null;
        emitStatus();
      }, noticeTtlMs);
    }
  };

  const sendSignalNow = (/** @type {Partial<ProvisionalBatch> & { committedStep?: number, committedBasis?: ProcBasis, draftOverlay?: DraftOverlay | null }} */ payload) => {
    if (destroyed || mode !== 'shared' || !signals?.available) return;
    lastSignalSentAt = now();
    void signals.send(signalTopic, {
      format: PROVISIONAL_SIGNAL_FORMAT,
      pid,
      authorId,
      authorLabel,
      ...payload,
    }).catch(() => {});
  };

  const broadcastCurrentState = ({ immediate = false, release = false } = {}) => {
    if (destroyed || mode !== 'shared' || !signals?.available) return;
    const emit = () => {
      clearTimeout(signalTimer);
      signalTimer = undefined;
      const active = staleDraft || echoOnly(localDraft) ? null : localDraft ?? committingBatch;
      if (active) {
        // Cooked line-mode REPLs (e.g. Python, SQLite, bc) commit signed attested steps on Enter;
        // omit ops from committing signals so passive viewers trust the signed result instead of
        // cold-downloading/executing heavy Wasm runtimes speculatively.
        // A piece of a long text is too much to send ahead of its step.
        const omitRemoteOps = active.piece || isRebaseLineMode() && active.status === 'committing';
        sendSignalNow({
          batchId: active.batchId,
          rev: active.rev,
          baseStep: active.baseStep,
          baseCheckpointRoot: active.baseCheckpointRoot,
          baseBasis: active.baseBasis,
          parentBatchId: active.parentBatchId ?? null,
          authorTimeMs: active.authorTimeMs,
          createdAtMs: active.createdAtMs,
          updatedAtMs: active.updatedAtMs,
          status: active.status,
          ops: omitRemoteOps ? [] : active.ops,
          draftOverlay: localDraftOverlay,
        });
      } else if (release || localDraftOverlay !== null) {
        sendSignalNow({
          batchId: `draft-${authorId}`,
          rev: now(),
          baseStep: getCommittedProc?.()?.step ?? 0,
          createdAtMs: now(),
          updatedAtMs: now(),
          status: 'draft',
          ops: [],
          draftOverlay: localDraftOverlay,
        });
      }
    };
    if (immediate) {
      emit();
      return;
    }
    const elapsed = now() - lastSignalSentAt;
    if (elapsed >= signalThrottleMs) {
      emit();
    } else if (!signalTimer) {
      signalTimer = setTimeout(emit, Math.max(0, signalThrottleMs - elapsed));
    }
  };

  function draftMoved(/** @type {ProvisionalBatch} */ batch, /** @type {ProcRecord | null | undefined} */ proc) {
    // Only a staged draft asks, and reads are what stage it
    const reads = /** @type {NonNullable<typeof getDraftReads>} */ (getDraftReads)();
    if (!proc || !batch.baseBasis || !sameProcBasis(batch.baseBasis, procBasis(proc)) || !reads || !batch.expectedReads) return true;
    const expected = batch.expectedReads;
    return /** @type {string[]} a staged batch names its files */ (batch.paths).some(path => {
      const was = expected[path], current = reads[path];
      return was?.version !== current?.version || was?.opId !== current?.opId ||
        was?.pageRoot !== current?.pageRoot || was?.kind !== current?.kind;
    });
  }

  function interruptDraft(/** @type {ProvisionalBatch} */ batch, /** @type {ProcRecord | null | undefined} */ proc) {
    if (!localDraft) localDraft = { ...batch, status:'provisional' };
    else if (batch.batchId !== localDraft.batchId) {
      // Settlement may arrive after more typing. Keep the original and the
      // new input in order for Review. This paused draft cannot be sent.
      localDraft.ops = [...batch.ops, ...localDraft.ops];
    }
    staleDraft = true;
    clearDebounceTimers();
    clearPreviewTimers();
    lastPreviewSig = '';
    if (proc) {
      lastDisplayedKey = 'C:' + committedBaseKey(proc);
      onDisplayProc?.(proc, { provisional:false, remoteCount:0, localCount:0 });
    }
    emitStatus();
    resolveWaiters();
  }

  const collectActiveOverlayBatches = () => {
    const t = now();
    const list = /** @type {ProvisionalBatch[]} */ ([]);
    for (const [key, remote] of remoteBatches.entries()) {
      if (t - remote.receivedAt > remoteTtlMs) {
        remoteBatches.delete(key);
        continue;
      }
      if ((remote.status === 'provisional' || remote.status === 'committing' || remote.status === 'committed') && Array.isArray(remote.ops) && remote.ops.length > 0) {
        list.push(remote);
      }
    }
    if (committingBatch && committingBatch.ops.length > 0) list.push(committingBatch);
    if (localDraft && localDraft.ops.length > 0) list.push(localDraft);
    const ordered = orderProvisionalBatches(list);
    const current = procBasis(getCommittedProc?.());
    const available = /** @type {Set<string>} */ (new Set());
    return ordered.filter(batch => {
      if (staged && (staleDraft || draftMoved(batch, getCommittedProc?.()))) return false;
      if (batch === localDraft && staleDraft) return false;
      const matching = !batch.baseBasis || sameProcBasis(batch.baseBasis, current);
      if (batch.parentBatchId ? !available.has(batchKey(batch.authorId, batch.parentBatchId)) : !matching && (orderedInput || batch.authorId !== authorId)) return false;
      available.add(batchKey(batch.authorId, batch.batchId));
      return true;
    });
  };

  const computeOverlaySig = (/** @type {ProcRecord | null | undefined} */ committed, /** @type {readonly ProvisionalBatch[]} */ batches) => [
    committedBaseKey(committed),
    ...batches.map(b => `${b.authorId}:${b.batchId}:r${b.rev}:${b.status}:${b.ops.length}`),
  ].join('|');

  const clearPreviewTimers = () => {
    clearTimeout(previewDebounceTimer);
    previewDebounceTimer = undefined;
    clearTimeout(previewMaxWaitTimer);
    previewMaxWaitTimer = undefined;
  };

  const schedulePreview = ({ immediate = true } = {}) => {
    if (destroyed) return;
    if (immediate || previewDebounceMs <= 0) {
      clearPreviewTimers();
      if (previewInFlight) {
        previewDirty = true;
        return;
      }
      void runPreviewLoop();
      return;
    }
    clearTimeout(previewDebounceTimer);
    previewDebounceTimer = setTimeout(() => {
      clearPreviewTimers();
      if (!destroyed) schedulePreview({ immediate: true });
    }, previewDebounceMs);
    if (!previewMaxWaitTimer) {
      previewMaxWaitTimer = setTimeout(() => {
        clearPreviewTimers();
        if (!destroyed) schedulePreview({ immediate: true });
      }, previewMaxWaitMs);
    }
  };

  const runPreviewLoop = async () => {
    if (previewInFlight || destroyed) return;
    previewInFlight = true;
    try {
      do {
        previewDirty = false;
        if (!staleDraft && echoOnly(localDraft)) break;
        const committed = getCommittedProc?.();
        const batches = collectActiveOverlayBatches();
        if (!committed) break;
        if (batches.length === 0) {
          lastPreviewSig = '';
          const key = `C:${committedBaseKey(committed)}`;
          if (key !== lastDisplayedKey) {
            lastDisplayedKey = key;
            onDisplayProc?.(committed, { provisional: false, remoteCount: 0, localCount: 0 });
          }
          emitStatus();
          break;
        }
        const sig = computeOverlaySig(committed, batches);
        // A lone committing batch already has a simulation in preparation.
        // Combined overlays (peer edits or more typing) still need their own.
        if (prepareOperation && batches.length === 1 && batches[0] === committingBatch && !releasePeerWait) {
          if (plannedPreview && !localDraft && !staleDraft && lastDisplayedKey !== 'P:' + sig &&
              sameProcBasis(plannedPreview.basis, procBasis(committed))) {
            lastDisplayedKey = 'P:' + sig;
            try {
              onDisplayProc?.(plannedPreview.proc, {
                provisional: true, localCount: /** @type {ProvisionalBatch} it is the one batch */ (committingBatch).ops.length, remoteCount: 0, hasConflict: false,
              });
            } catch (error) { onError?.(/** @type {Error} */ (error)); }
          }
          emitStatus();
          break;
        }
        if (sig === lastPreviewSig) {
          emitStatus();
          break;
        }
        lastPreviewSig = sig;
        const expectedLocalBatchId = localDraft?.batchId ?? null;
        const expectedLocalRev = localDraft?.rev ?? 0;
        const payloadBatches = batches.map(b => ({
          batchId: batchKey(b.authorId, b.batchId),
          authorId: b.authorId,
          operationId: b.authorId === authorId ? `proc.${b.batchId}` : undefined,
          dependsOn: b.parentBatchId ? [batchKey(b.authorId, b.parentBatchId)] : [],
          updates: stepMode === 'editor' ? buildProcUpdates(pid, b.ops, { topic, stepMode }) : buildProcUpdates(pid, b.ops, { topic, stepMode }),
        }));
        try {
          const res = await previewProvisional({ mode, pid, topic, batches: payloadBatches });
          if (destroyed) break;
          // Track per-batch conflict flags for live UI indicator
          const byId = new Map((res?.batchResults ?? []).map(r => [r.batchId, r]));
          for (const b of batches) {
            const br = byId.get(batchKey(b.authorId, b.batchId));
            if (br) b.conflict = Boolean(br.conflict);
          }
          // Mosh Epoch Guard: if the user typed newer locally-echoed keystrokes while this
          // Wasm preview was in flight, do NOT overwrite their instant local echo with a stale
          // older preview — let the next loop pass reconcile once caught up!
          const staleAgainstEcho = Boolean(
            localDraft
            && localDraft.lastPredicted
            && (localDraft.batchId !== expectedLocalBatchId || localDraft.rev > expectedLocalRev),
          );
          if (staleAgainstEcho) {
            previewDirty = true;
            emitStatus();
            continue;
          }
          const latestCommitted = getCommittedProc?.();
          const activeBatches = collectActiveOverlayBatches();
          const stillHasBatches = activeBatches.length > 0;
          // Reconciliation can replace a checkpoint without advancing its
          // step. An older batch revision can also finish after a replacement.
          if (stillHasBatches && sig !== computeOverlaySig(latestCommitted,activeBatches)) {
            previewDirty = true;
            continue;
          }
          if (res?.proc && latestCommitted && stillHasBatches) {
            lastDisplayedKey = `P:${sig}`;
            onDisplayProc?.(res.proc, {
              provisional: true,
              localCount: (localDraft?.ops?.length ?? 0) + (committingBatch?.ops?.length ?? 0),
              remoteCount: batches.filter(b => b.authorId !== authorId).length,
              hasConflict: batches.some(b => b.conflict),
            });
          } else if (!stillHasBatches && latestCommitted) {
            const key = `C:${committedBaseKey(latestCommitted)}`;
            lastDisplayedKey = key;
            onDisplayProc?.(latestCommitted, { provisional: false, remoteCount: 0, localCount: 0 });
          }
        } catch (err) {
          onError?.(/** @type {Error} */ (err));
        }
        emitStatus();
      } while (previewDirty && !destroyed);
    } finally {
      previewInFlight = false;
      if (previewDirty && !destroyed) void runPreviewLoop();
    }
  };

  const clearDebounceTimers = () => {
    clearTimeout(debounceTimer);
    debounceTimer = undefined;
    clearTimeout(maxWaitTimer);
    maxWaitTimer = undefined;
  };

  const resolveWaiters = () => {
    if (committingBatch || commitInFlight) return;
    if (localDraft && !suspendedBatch && !staleDraft && !operationJournal?.status().unknown) return;
    const waiters = commitWaiters.splice(0, commitWaiters.length);
    for (const resolve of waiters) resolve();
  };

  const setCommitProgress = (/** @type {string | null} */ stage, detail = '', /** @type {CommitTransfer | null} */ transfer = null) => {
    commitStage = stage ?? null;
    commitDetail = typeof detail === 'string' ? detail : '';
    commitProgress = transfer ? { ...transfer } : null;
    emitStatus();
  };

  const clearCommitProgress = () => {
    commitStage = null;
    commitDetail = '';
    commitProgress = null;
    commitAbortController = null;
    commitSigned = false;
  };

  const makePrepareTimeoutNotice = (/** @type {string} */ stage) => {
    if (stage === 'downloading') return 'Timed out downloading checkpoint data · retry or discard';
    if (stage === 'waiting-content') return 'Timed out waiting for peer checkpoint data · retry or discard';
    if (stage === 'executing') return 'Timed out running process step · retry or discard';
    return 'Timed out preparing input · retry or discard';
  };

  const abortableDelay = (/** @type {number} */ ms, /** @type {AbortSignal} */ signal) => new Promise(/** @param {(value?: unknown) => void} resolve */ (resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? Object.assign(new Error('Commit cancelled.'), { name: 'AbortError', code: 'PROC_COMMIT_CANCELLED', cancelled: true, userNotice: 'Commit cancelled · retry or discard' }));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? Object.assign(new Error('Commit cancelled.'), { name: 'AbortError', code: 'PROC_COMMIT_CANCELLED', cancelled: true, userNotice: 'Commit cancelled · retry or discard' }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });

  /** @template T @param {Promise<T>} promise @param {number} timeoutMs @returns {Promise<T>} */
  const raceSendTimeout = (promise, timeoutMs) => {
    if (!(timeoutMs > 0)) return promise;
    let timer = /** @type {Timer | undefined} */ (undefined);
    return new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        reject(Object.assign(new Error(`Sending process input timed out after ${Math.max(1, Math.round(timeoutMs / 1000))}s.`), {
          name: 'TimeoutError',
          code: 'PROC_SEND_TIMEOUT',
          timedOut: true,
        }));
      }, timeoutMs);
      promise.then(
        value => { clearTimeout(timer); resolve(value); },
        error => { clearTimeout(timer); reject(error); },
      );
    });
  };

  /** @typedef {Error & { unsent?: boolean, outcome?: string, code?: string, cancelled?: boolean, timedOut?: boolean, userNotice?: unknown, cause?: { code?: string, message?: string, cancelled?: boolean, timedOut?: boolean, userNotice?: unknown } }} AttemptError */
  function interruptAttempt(/** @type {ProvisionalBatch} */ batch, /** @type {unknown} */ error, /** @type {string} */ operationId) {
    const err = /** @type {Partial<AttemptError> | null | undefined} */ (error);
    if (err?.unsent) {
      suspendedBatch = batch;
      const cause = err.cause ?? /** @type {AttemptError} */ (err);
      suspendedReason = typeof cause?.userNotice === 'string' && cause.userNotice
        ? cause.userNotice : 'Input unsent · retry send';
      suspendedTimedOut = Boolean(cause?.timedOut);
      retrySuspended = false;
      setNotice('conflict', suspendedReason);
      if (!cause?.cancelled) onError?.(/** @type {Error} thrown here or by the session */ (error), { operationId });
      return true;
    }
    // A transport exception can arrive after the operation is durable.
    if (mode !== 'shared' || err?.outcome === 'rejected') return false;
    setNotice('conflict', 'Receipt unknown · retry delivery');
    sendSignalNow({batchId:batch.batchId,rev:batch.rev+1,status:'dropped',ops:[]});
    if (orderedInput && localDraft?.parentBatchId === batch.batchId) staleDraft = true;
    onError?.(/** @type {Error} */ (error), {operationId});
    return true;
  }

  // Move unsigned input typed on top of our own signed input onto the state
  // that input actually produced, so it is not mistaken for a changed prompt.
  const rebaseDrafts = (/** @type {readonly (ProcBasis | undefined)[]} */ froms, /** @type {ProcRecord | ProcBasis | null | undefined} */ next) => {
    if (!next) return;
    for (const draft of [localDraft, suspendedBatch]) {
      const basis = draft?.baseBasis;
      // A basis reads back as itself
      if (!draft || !basis || !froms.some(from => from && sameProcBasis(procBasis(/** @type {ProcRecord} */ (basis)), procBasis(/** @type {ProcRecord} */ (from))))) continue;
      draft.baseBasis = procBasis(/** @type {ProcRecord} */ (next));
      draft.baseStep = next.step ?? draft.baseStep;
      draft.baseCheckpointRoot = next.checkpointRoot ?? null;
      if ('status' in next) {
        const rec = /** @type {ProcRecord} */ (next);
        draft.baseStatus = rec.status ?? null;
        draft.baseStdoutLen = outputLength(rec);
        draft.baseStderrLen = (rec.stderrBytes ?? (typeof rec.stderr === 'string' ? rec.stderr.length : 0));
        draft.baseTtyCols = rec.tty?.cols ?? null;
        draft.baseTtyRows = rec.tty?.rows ?? null;
        draft.baseTtyRaw = rec.tty?.raw ?? null;
        draft.baseTtyEcho = rec.tty?.echo ?? null;
      }
    }
  };

  const isTransientContentError = (/** @type {unknown} */ error) => {
    const err = /** @type {Partial<AttemptError> | null | undefined} */ (error);
    const code = err?.code ?? err?.cause?.code;
    if (code === 'FOLD_INTERRUPTED') return true;
    const msg = `${err?.message ?? ''} ${err?.cause?.message ?? ''}`;
    return /FOLD_INTERRUPTED|CONTENT_MISSING|MISSING_DEPENDENCY|CAS_MISSING_NODE|waiting for content/u.test(msg);
  };

  /**
   * Sign and send `ops`; resolves with the state they should leave when `prepareOperation` says.
   * @param {ProvisionalBatch} batch
   * @param {readonly ProvisionalOp[]} ops
   * @param {string} [suffix]
   * @param {ProcBasis | undefined} [expected]
   * @returns {Promise<unknown>}
   */
  const submitAttempt = async (batch, ops, suffix = '', expected = batch.baseBasis) => {
    const operationId = `proc.${batch.batchId}${suffix}`;
    const updates = stepMode === 'editor' ? buildProcUpdates(pid, ops, { topic, stepMode }) : buildProcUpdates(pid, ops, { topic, stepMode });
    if (prepareOperation) {
      const basis = expected;
      const ordered = orderedInput && !batch.piece && ops.some(op => op.opKind === 'stdin' || op.opKind === 'signal');
      const ac = new AbortController();
      commitAbortController = ac;
      commitSigned = false;
      setCommitProgress('preparing', '');
      let prepared = /** @type {ProcOperation | undefined} */ (undefined);
      for (let contentRetry = 0; ; contentRetry++) {
        let stallTimer = /** @type {Timer | undefined} */ (undefined);
        let maxTimer = /** @type {Timer | undefined} */ (undefined);
        let lastReceived = 0;
        const armStallTimer = () => {
          if (!(resolvedPrepareTimeoutMs > 0)) return;
          clearTimeout(stallTimer);
          stallTimer = setTimeout(() => {
            if (ac.signal.aborted) return;
            const stage = commitStage || 'preparing';
            const notice = makePrepareTimeoutNotice(stage);
            ac.abort(Object.assign(new Error(notice), {
              name: 'TimeoutError',
              code: 'PROC_PREPARE_TIMEOUT',
              timedOut: true,
              stage,
              userNotice: notice,
            }));
          }, resolvedPrepareTimeoutMs);
        };
        if (resolvedPrepareMaxTimeoutMs > 0) {
          maxTimer = setTimeout(() => {
            if (ac.signal.aborted) return;
            const stage = commitStage || 'preparing';
            const notice = makePrepareTimeoutNotice(stage);
            ac.abort(Object.assign(new Error(notice), {
              name: 'TimeoutError',
              code: 'PROC_PREPARE_TIMEOUT',
              timedOut: true,
              stage,
              userNotice: notice,
            }));
          }, resolvedPrepareMaxTimeoutMs);
        }
        armStallTimer();
        const onProgress = (/** @type {PrepareProgress} */ update) => {
          if (destroyed || ac.signal.aborted || commitSigned || committingBatch !== batch) return;
          const nextStage = typeof update === 'object' && update?.stage ? String(update.stage) : (commitStage || 'preparing');
          const nextDetail = typeof update === 'string'
            ? update
            : (typeof update?.detail === 'string' ? update.detail : commitDetail);
          let transfer = /** @type {CommitTransfer | null} */ (null);
          if (update && typeof update === 'object') {
            const received = Number(update.received);
            const total = Number(update.total);
            const fraction = Number(update.fraction);
            const hasTransfer = (Number.isFinite(received) && received > 0)
              || (Number.isFinite(total) && total > 0)
              || (Number.isFinite(fraction) && fraction >= 0);
            if (hasTransfer) {
              transfer = {
                received: Number.isFinite(received) && received > 0 ? received : 0,
                total: Number.isFinite(total) && total > 0 ? total : null,
                fraction: Number.isFinite(fraction) ? Math.max(0, Math.min(1, fraction)) : null,
              };
              if (transfer.received > lastReceived) {
                lastReceived = transfer.received;
                armStallTimer();
              }
            }
          }
          setCommitProgress(nextStage, nextDetail, transfer);
        };
        try {
          const result = /** @type {ProcOperation & { task?: ProcOperation, preview?: ProcRecord | null }} */ (await new Promise(/** @param {(value: unknown) => void} resolve */ (resolve, reject) => {
            let settled = false;
            const finish = (/** @type {(value: unknown) => void} */ fn, /** @type {unknown} */ value) => {
              if (settled) return;
              settled = true;
              clearTimeout(stallTimer);
              clearTimeout(maxTimer);
              ac.signal.removeEventListener('abort', onAbort);
              fn(value);
            };
            const onAbort = () => {
              const reason = ac.signal.reason;
              finish(reject, reason instanceof Error ? reason : Object.assign(new Error('Commit cancelled.'), {
                name: 'AbortError',
                code: 'PROC_COMMIT_CANCELLED',
                cancelled: true,
                userNotice: 'Commit cancelled · retry or discard',
              }));
            };
            if (ac.signal.aborted) { onAbort(); return; }
            ac.signal.addEventListener('abort', onAbort, { once: true });
            const attemptPayload = /** @type {PrepareAttempt} */ ({
              operationId,
              updates,
              expected: basis,
              includePreview: true,
              ...(staged ? { conditional: true, expectedReads: batch.expectedReads } : {}),
              effectFree: suffix === '.r1' && orderedInput && !batch.lineModeRebase,
              ordered,
              dependsOn: operationJournal?.dependencies() ?? [],
            });
            let prepPromise;
            try {
              prepPromise = Promise.resolve(prepareOperation(attemptPayload, { signal: ac.signal, onProgress }));
            } catch (syncError) {
              prepPromise = Promise.reject(syncError);
            }
            prepPromise.then(
              value => finish(resolve, value),
              error => finish(reject, ac.signal.aborted && ac.signal.reason instanceof Error ? ac.signal.reason : error),
            );
          }));
          prepared = result.task ?? result;
          if (!suffix && result.preview && committingBatch === batch) {
            plannedPreview = { proc: result.preview, basis: /** @type {ProcBasis} */ (/** @type {unknown} */ (prepared.basis)) };
            if (!localDraft && !remoteBatches.size) schedulePreview();
          }
          break;
        } catch (error) {
          clearTimeout(stallTimer);
          clearTimeout(maxTimer);
          if (/** @type {Partial<AttemptError> | null | undefined} */ (error)?.outcome === 'rejected') throw error;
          // Transient missing content from a peer's in-flight background upload: wait briefly and retry
          // before locking the terminal in `suspendedBatch`.
          if (!destroyed && !ac.signal.aborted && contentRetry < 2 && isTransientContentError(error)) {
            setCommitProgress('waiting-content', `Waiting for peer checkpoint data (retry ${contentRetry + 1}/2)…`);
            try {
              await abortableDelay(contentRetry === 0 ? 400 : 1000, ac.signal);
            } catch (abortErr) {
              throw processNotSent(abortErr);
            }
            if (!destroyed && !ac.signal.aborted) {
              await refreshCommitted?.().catch(() => null);
              continue;
            }
          }
          throw processNotSent(ac.signal.aborted && ac.signal.reason instanceof Error ? ac.signal.reason : error);
        }
      }
      commitAbortController = null;
      commitSigned = true;
      if (suffix.startsWith('.r') && orderedInput && !batch.lineModeRebase && ops.some(op => op.opKind === 'stdin') && !allowOrdered())
        throw Error('Input policy changed.');
      setCommitProgress(
        'sending',
        mode === 'private' ? 'Applying input…' : `Committing ${summarizeBatchOps(batch.ops)} · sending…`,
      );
      // The loop left only with a plan
      const planned = /** @type {ProcOperation} */ (prepared);
      if (!operationJournal) {
        await raceSendTimeout(Promise.resolve().then(() => /** @type {NonNullable<typeof commitUpdates>} */ (commitUpdates)(planned.intent.submission)), resolvedSendTimeoutMs);
        return planned.intent.projection;
      }
      const entry = /** @type {SignedBatch} */ ({ operationId, batch, expected: basis, projection: planned.intent.projection,
        held: false, sending: true, early: null });
      signedBatches.push(entry);
      try {
        const sendPromise = Promise.resolve().then(() => (
          resolvedSendTimeoutMs > 0
            ? operationJournal.send(planned, { timeoutMs: resolvedSendTimeoutMs })
            : operationJournal.send(planned)
        ));
        // Give createProcOutbox first shot at timing out so it runs observe() and clears entry.sending cleanly;
        // fallback guard still protects against custom/mock journals that ignore { timeoutMs }.
        const materialized = /** @type {{ outcome?: string } | null | undefined} */ (await raceSendTimeout(
          sendPromise,
          resolvedSendTimeoutMs > 0 ? resolvedSendTimeoutMs + 50 : 0,
        ));
        entry.held = Boolean(materialized?.outcome && materialized.outcome !== 'accepted');
      } catch (error) {
        const index = signedBatches.indexOf(entry);
        if (index >= 0) signedBatches.splice(index, 1);
        throw error;
      } finally {
        entry.sending = false;
      }
      const early = entry.early;
      if (early) queueMicrotask(() => operationSettled(early));
      return planned.intent.projection;
    }
    commitAbortController = null;
    commitSigned = true;
    setCommitProgress('sending', '');
    return raceSendTimeout(
      Promise.resolve().then(() => /** @type {NonNullable<typeof commitUpdates>} */ (commitUpdates)(/** @type {ProcessSubmission & { flushVfs: boolean }} a sole writer assumes nothing */ (/** @type {unknown} */ ({ updates, operationId, flushVfs: ops.some(op => op.flushVfs) })))),
      resolvedSendTimeoutMs,
    );
  };

  // A resize changes no input semantics. Input typed while one commits applies to whatever the
  // resize drew, even a frame other than its projection (a scratchpad run's), so it follows the
  // resize's step and is never held as a changed prompt.
  const resizeOnly = (/** @type {readonly ProvisionalOp[]} */ ops) => ops.length > 0 && ops.every(op => op.opKind === 'resize');

  /** @param {ProvisionalBatch} batch @param {ProcRecord | null | undefined} previous @param {ProcRecord | null | undefined} next @param {unknown} projected */
  function advancePipelined(batch, previous, next, projected) {
    const projection = /** @type {ProcBasis | null | undefined} */ (projected);
    if (!localDraft || !next || localDraft.baseStep !== batch.baseStep ||
        next.step !== (previous?.step ?? 0) + 1) return;
    if (orderedInput && projection && !resizeOnly(batch.ops) && !sameProcBasis(projection, procBasis(next)) && !canRebaseLineProc(next, localDraft.baseBasis)) {
      staleDraft = true;
      return;
    }
    localDraft.baseStep = /** @type {number} it was compared above */ (next.step);
    localDraft.baseCheckpointRoot = next.checkpointRoot ?? null;
    localDraft.baseBasis = procBasis(next);
    localDraft.dependsOn = operationJournal?.dependencies() ?? [];
    localDraft.parentBatchId = null;
  }

  /** Commit a piece of a long text. It follows the piece before it, so only its own fate matters. */
  const commitPiece = async (/** @type {ProvisionalBatch} */ batch) => {
    try {
      const { status } = getCommittedProc?.() ?? {};
      if (status === 'exited' || status === 'killed') throw processRefusal('proc:terminated');
      await submitAttempt(batch, batch.ops);
    } catch (error) {
      sendSignalNow({ batchId: batch.batchId, rev: batch.rev + 1, status: 'dropped', ops: [] });
      // Unsent, it waits for Retry or Discard. Without a receipt, the journal says what became of it
      if (!interruptAttempt(batch, error, `proc.${batch.batchId}`)) settlePiece(batch.batchId, error);
      return;
    }
    const next = (await refreshCommitted?.().catch(() => null)) ?? getCommittedProc?.();
    // Only a resize or a signal can have been queued beside it. Both apply to whatever the program shows
    if (localDraft && next) Object.assign(localDraft, { baseStep: next.step, baseCheckpointRoot: next.checkpointRoot ?? null, baseBasis: procBasis(next), parentBatchId: null });
    sendSignalNow({ batchId: batch.batchId, rev: batch.rev + 1, status: 'committed', committedStep: next?.step ?? batch.baseStep, committedBasis: procBasis(next), ops: [] });
    if (!signedBatches.some(entry => entry.held && entry.batch.batchId === batch.batchId)) settlePiece(batch.batchId);
  };

  const commitBatchWithFallback = async (/** @type {ProvisionalBatch} */ batch) => {
    // A gesture may be based on a frame we just rendered from a peer's
    // preview. Give its signed update time to arrive before choosing a base.
    // The preview itself cannot advance our checkpoint or block us indefinitely.
    if (batch.waitForPeer && getCommittedProc?.()?.step === batch.baseStep) {
      await new Promise(/** @param {(value?: unknown) => void} resolve */ resolve => {
        const done = () => {
          clearTimeout(timer);
          releasePeerWait = null;
          resolve();
        };
        const timer = setTimeout(done, Math.min(remoteTtlMs, 8000));
        releasePeerWait = done;
        emitStatus();
      });
      if (destroyed) return;
      emitStatus();
    }
    let committed = getCommittedProc?.();
    if (staged && (!canWrite() || draftMoved(batch, committed))) {
      interruptDraft(batch, committed);
      return;
    }
    let ops = filterObsoleteOps(batch.ops, committed, batch.baseStep);
    if (ops.length === 0) {
      sendSignalNow({ batchId: batch.batchId, rev: batch.rev + 1, status: 'committed', committedStep: committed?.step ?? batch.baseStep, ops: [] });
      return;
    }
    const baseMoved = Boolean(
      committed
      && (committed.step !== batch.baseStep
        || (batch.baseCheckpointRoot && committed.checkpointRoot && committed.checkpointRoot !== batch.baseCheckpointRoot)),
    );

    // 1. Fast path when committed base has not moved
    if (!baseMoved) {
      try {
        const projection = await submitAttempt(batch, ops);
        const nextCommitted = (await refreshCommitted?.().catch(() => null)) ?? getCommittedProc?.();
        const nextStep = nextCommitted?.step ?? ((committed?.step ?? 0) + 1);
        // Pipelined next draft opened while this batch was committing: advance its base smoothly
        // if only our own batch landed so it takes the zero-conflict cached fast path.
        advancePipelined(batch, committed, nextCommitted, projection);
        sendSignalNow({
          batchId: batch.batchId,
          rev: batch.rev + 1,
          status: 'committed',
          committedStep: nextStep,
          committedBasis: procBasis(nextCommitted),
          ops: [],
        });
        return;
      } catch (fastErr) {
        const err = /** @type {Partial<AttemptError> | null | undefined} */ (fastErr);
        if (!batch.piece && err?.outcome === 'rejected' && waitForRoom(ops, err.message)) {
          sendSignalNow({ batchId: batch.batchId, rev: batch.rev + 1, status: 'dropped', ops: [] });
          return;
        }
        if (ops.some(op=>op.opKind==='interaction') && err?.outcome==='rejected') {
          interruptDraft(batch, committed);
          return;
        }
        if (err?.unsent && isTransientContentError(err) && !destroyed) {
          // A peer's background content upload may still be in flight; refresh and let the rebase
          // path retry cleanly instead of locking the terminal in `suspendedBatch`.
          await new Promise(resolve => setTimeout(resolve, 400));
          batch.lastError = String(err?.message ?? fastErr);
        } else {
          if (interruptAttempt(batch,fastErr,`proc.${batch.batchId}`)) return;
          if (staged) {
            const latest = (await refreshCommitted?.().catch(() => null)) ?? getCommittedProc?.();
            interruptDraft(batch, latest);
            return;
          }
          // Fall through into smart conflict / rebase resolution!
          batch.lastError = String(err?.message ?? fastErr);
        }
      }
    }

    // 2. Smart Conflict / Rebase Path
    committed = (await refreshCommitted?.().catch(() => null)) ?? getCommittedProc?.();
    if (committed && (committed.status === 'exited' || committed.status === 'killed')) {
      setNotice('conflict', `Process ended · ${ops.length} unsent`);
      sendSignalNow({ batchId: batch.batchId, rev: batch.rev + 1, status: 'dropped', ops: [] });
      return;
    }

    // Plain typing may move to the next cursor. Return, escape sequences,
    // prompts, saves and signals must stay at the original boundary—except for
    // cooked line-mode REPLs (`rebaseLineMode`, e.g. Python) that stay cleanly
    // waiting on stdin after a peer's resize or completed line, or when the
    // process moved solely due to a benign resize (identical status/output).
    const needsReview=orderedInput && ops.some(op=>op.opKind==='stdin' || op.opKind==='interaction' || op.opKind==='signal');
    const lineModeRebase=needsReview && canRebaseLineProc(committed, batch.baseBasis) &&
      ops.every(op=>op.opKind==='stdin' || op.opKind==='resize');
    const resizeOnlyRebase=needsReview && !staged && !holdForBarrier &&
      committed?.incarnation!=null && committed.incarnation===batch.baseBasis?.incarnation &&
      batch.baseStatus!=null && committed.status===batch.baseStatus &&
      batch.baseStdoutLen!=null && outputLength(committed)===batch.baseStdoutLen &&
      batch.baseStderrLen!=null && (committed.stderrBytes ?? (typeof committed.stderr === 'string' ? committed.stderr.length : 0))===batch.baseStderrLen &&
      (committed.tty?.cols ?? null) != null && (committed.tty?.rows ?? null) != null &&
      ((committed.tty?.cols ?? null) !== (batch.baseTtyCols ?? null) || (committed.tty?.rows ?? null) !== (batch.baseTtyRows ?? null)) &&
      (committed.tty?.raw ?? null) === (batch.baseTtyRaw ?? null) &&
      (committed.tty?.echo ?? null) === (batch.baseTtyEcho ?? null) &&
      ops.every(op=>op.opKind==='stdin' || op.opKind==='resize');
    const mayRetype=needsReview && allowOrdered() && prepareOperation && !holdForBarrier &&
      committed?.incarnation!=null && committed.incarnation===batch.baseBasis?.incarnation &&
      /** @type {number} */ (committed.step)>batch.baseStep && committed.stepHistory?.some(p=>p.step===batch.baseStep &&
        p.checkpointRoot===batch.baseCheckpointRoot) &&
      ops.every(op=>op.opKind==='resize' || (op.opKind==='stdin' && !op.flushVfs && !op.barrier &&
        typeof op.data==='string' && !/[\x00-\x1f\x7f-\x9f]/u.test(op.data)));
    if (needsReview && !mayRetype && !lineModeRebase && !resizeOnlyRebase) {
      if (!localDraft) localDraft = { ...batch, status: 'provisional' };
      staleDraft = true;
      setNotice('conflict', 'Input refused · review the terminal before continuing');
      sendSignalNow({ batchId: batch.batchId, rev: batch.rev + 1, status: 'dropped', ops: [] });
      return;
    }

    ops = filterObsoleteOps(ops, committed, batch.baseStep);
    if (ops.length === 0) {
      sendSignalNow({ batchId: batch.batchId, rev: batch.rev + 1, status: 'committed', committedStep: committed?.step ?? 0, ops: [] });
      return;
    }

    // 2a. Try rebasing the entire batch cleanly onto the new committed state.
    // For cooked line-mode REPLs (`lineModeRebase`), `prepareOperation` already simulates and
    // validates before signing; skipping the redundant `previewProvisional` simulation cuts
    // rebase latency in half, and retrying up to 6 attempts with small jittered backoff breaks
    // thundering-herd collisions when 3+ peers submit simultaneously.
    const maxRebaseAttempts = lineModeRebase && prepareOperation ? 6 : 1;
    let refusal = /** @type {string | null | undefined} */ (undefined);
    for (let attempt = 1; attempt <= maxRebaseAttempts; attempt++) {
      if (attempt > 1) {
        if (lineModeRebase && !destroyed) {
          const jitterMs = 30 + Math.floor(Math.random() * 110 * Math.min(attempt - 1, 3));
          await new Promise(resolve => setTimeout(resolve, jitterMs));
          if (destroyed) return;
        }
        committed = (await refreshCommitted?.().catch(() => null)) ?? getCommittedProc?.();
        if (!committed || committed.status === 'exited' || committed.status === 'killed') break;
        if (!canRebaseLineProc(committed, batch.baseBasis)) break;
        ops = filterObsoleteOps(ops, committed, batch.baseStep);
        if (ops.length === 0) {
          sendSignalNow({ batchId: batch.batchId, rev: batch.rev + 1, status: 'committed', committedStep: committed?.step ?? 0, ops: [] });
          return;
        }
      }
      let wholeRebaseAccepted = Boolean(lineModeRebase && prepareOperation);
      if (!wholeRebaseAccepted) {
        const rebasedUpdates = buildProcUpdates(pid, ops, { topic, stepMode: 'final' });
        try {
          const probe = await previewProvisional({
            mode,
            pid,
            topic,
            batches: [{ batchId: `${batch.batchId}-rebase`, authorId, authorTimeMs: batch.authorTimeMs, updates: rebasedUpdates }],
          });
          wholeRebaseAccepted = Boolean(probe?.batchResults?.[0]?.accepted);
          refusal = probe?.batchResults?.[0]?.reason;
        } catch {
          wholeRebaseAccepted = false;
        }
      }
      if (!wholeRebaseAccepted) break;
      const suffix = `.r${attempt}`;
      try {
        if (lineModeRebase) batch.lineModeRebase = true;
        const projection = await submitAttempt(batch, ops, suffix, procBasis(committed));
        const nextCommitted = (await refreshCommitted?.().catch(() => null)) ?? getCommittedProc?.();
        const nextStep = nextCommitted?.step ?? ((committed?.step ?? 0) + 1);
        // Pipelined next draft opened while this batch was committing: advance its base smoothly
        // if only our own batch landed so it takes the zero-conflict cached fast path.
        advancePipelined(batch, committed, nextCommitted, projection);
        sendSignalNow({
          batchId: batch.batchId,
          rev: batch.rev + 1,
          status: 'committed',
          committedStep: nextStep,
          committedBasis: procBasis(nextCommitted),
          ops: [],
        });
        if (baseMoved || batch.lastError) {
          setNotice('rebased', `↻ Rebased ${summarizeBatchOps(ops)}`);
        }
        return;
      } catch (rebaseErr) {
        const err = /** @type {Partial<AttemptError> | null | undefined} */ (rebaseErr);
        if (err?.unsent && !err?.cause?.cancelled && !err?.cause?.timedOut && isTransientContentError(rebaseErr) && attempt < maxRebaseAttempts && !destroyed) {
          setCommitProgress('waiting-content', `Waiting for peer checkpoint data (retry ${attempt}/${maxRebaseAttempts})…`);
          await new Promise(resolve => setTimeout(resolve, 600));
          batch.lastError = String(err?.message ?? rebaseErr);
          continue;
        }
        if (interruptAttempt(batch, rebaseErr, `proc.${batch.batchId}${suffix}`)) return;
        batch.lastError = String(err?.message ?? rebaseErr);
      }
    }

    if (!batch.piece && waitForRoom(ops, refusal ?? batch.lastError)) {
      sendSignalNow({ batchId: batch.batchId, rev: batch.rev + 1, status: 'dropped', ops: [] });
      return;
    }
    if(mayRetype || lineModeRebase){
      if(!localDraft)localDraft={...batch,status:'provisional'};
      staleDraft=true;
      setNotice('conflict','Input held · review the terminal before continuing');
      sendSignalNow({batchId:batch.batchId,rev:batch.rev+1,status:'dropped',ops:[]});
      return;
    }
    // Terminal bytes, resizes and signals are ordered. Executing a suffix
    // after losing its prefix can submit a different command at the prompt.
    if (ops.some(op=>op.opKind==='stdin' || op.opKind==='interaction' || op.opKind==='signal')) {
      const queued = isRetryableConflictReason(refusal ?? batch.lastError);
      if (queued) deferredOps.push(...ops);
      setNotice(queued ? 'queued':'conflict', queued
        ? 'Terminal busy · interaction queued' : 'Terminal input refused · check the prompt');
      sendSignalNow({batchId:batch.batchId,rev:batch.rev+1,status:'dropped',ops:[]});
      return;
    }

    // 2b. Incremental Per-Op Partial Fallback ("falling back to what CAN go through")
    const perOpUpdates = buildProcUpdates(pid, ops, { topic, stepMode: 'each' });
    let resolved = /** @type {ConflictAnswer} */ ({ acceptedIndices: [], rejected: [] });
    try {
      const preceding = new Map(ops.map((op, index) => [op.id, index]));
      const dependencies = ops.map(op => (op.dependsOn ?? []).map(id => preceding.get(id)).filter(index => index !== undefined));
      resolved = await resolveConflict({ mode, pid, topic, opUpdates: perOpUpdates, authorTimeMs: batch.authorTimeMs, dependencies });
    } catch (err) {
      // If conflict resolution itself failed transiently, defer retryable ops or report cleanly
      const reason = String(/** @type {Partial<Error> | null | undefined} */ (err)?.message ?? err);
      if (isRetryableConflictReason(reason) || isRetryableConflictReason(batch.lastError)) {
        deferredOps.push(...ops);
        setNotice('queued', `⏳ Queued ${deferredOps.length} op${deferredOps.length === 1 ? '' : 's'} (busy)`);
      } else {
        setNotice('conflict', `⚠ Conflict: ${reason.slice(0, 40)}`);
        onError?.(/** @type {Error} */ (err));
      }
      sendSignalNow({ batchId: batch.batchId, rev: batch.rev + 1, status: 'dropped', ops: [] });
      return;
    }

    const acceptedOps = (resolved.acceptedIndices ?? []).map(i => ops[i]).filter(Boolean);
    const retryableOps = /** @type {ProvisionalOp[]} */ ([]);
    const droppedOps = /** @type {{ op: ProvisionalOp, reason: string }[]} */ ([]);
    for (const rej of resolved.rejected ?? []) {
      const op = ops[rej.index];
      if (!op) continue;
      if (isRetryableConflictReason(rej.reason)) retryableOps.push(op);
      else droppedOps.push({ op, reason: rej.reason });
    }

    let committedCount = 0;
    if (acceptedOps.length > 0) {
      try {
        const projection = await submitAttempt(batch, acceptedOps, '.fb', procBasis(committed));
        committedCount = acceptedOps.length;
        const nextCommitted = (await refreshCommitted?.().catch(() => null)) ?? getCommittedProc?.();
        const nextStep = nextCommitted?.step ?? ((committed?.step ?? 0) + 1);
        // Pipelined next draft opened while this batch was committing: advance its base smoothly
        // if only our own batch landed so it takes the zero-conflict cached fast path.
        advancePipelined(batch, committed, nextCommitted, projection);
        sendSignalNow({
          batchId: batch.batchId,
          rev: batch.rev + 1,
          status: 'committed',
          committedStep: nextStep,
          committedBasis: procBasis(nextCommitted),
          ops: [],
        });
      } catch (fbErr) {
        if (interruptAttempt(batch,fbErr,`proc.${batch.batchId}.fb`)) return;
        const fbReason = String(/** @type {Partial<Error> | null | undefined} */ (fbErr)?.message ?? fbErr);
        if (isRetryableConflictReason(fbReason)) retryableOps.unshift(...acceptedOps);
        else onError?.(/** @type {Error} */ (fbErr));
        sendSignalNow({ batchId: batch.batchId, rev: batch.rev + 1, status: 'dropped', ops: [] });
      }
    } else {
      sendSignalNow({ batchId: batch.batchId, rev: batch.rev + 1, status: 'dropped', ops: [] });
    }

    if (retryableOps.length > 0) {
      deferredOps.push(...retryableOps);
    }

    if (committedCount > 0 && (droppedOps.length > 0 || retryableOps.length > 0)) {
      const detail = retryableOps.length > 0
        ? `${retryableOps.length} waiting`
        : `${droppedOps.length} skipped`;
      setNotice('rebased', `↻ Applied ${committedCount}/${ops.length} (${detail})`);
    } else if (retryableOps.length > 0) {
      setNotice('queued', `⏳ Queued ${retryableOps.length} op${retryableOps.length === 1 ? '' : 's'} (busy)`);
    } else if (droppedOps.length > 0) {
      const firstReason = String(droppedOps[0].reason ?? 'conflict').replace(/^proc:/u, '');
      setNotice('conflict', `⚠ Skipped ${droppedOps.length} (${firstReason})`);
    }
  };

  function refuseInput(/** @type {string} */ id, /** @type {string} */ text) {
    refusedInput = { id, text };
    emitStatus();
  }

  function operationSettled(/** @type {import('./proc-operation.mjs').OutboxSettlement} */ receipt) {
    if (destroyed) return;
    const ours = piece && receipt.id === `proc.${piece.batchId}` && !signedBatches.some(entry => entry.sending && entry.operationId === receipt.id)
      ? piece.batchId : null;
    const settled = settleSigned(receipt);
    if (ours !== null) {
      // A refused piece waits for room or stops the text, which says so itself
      settlePiece(ours, receipt.status === 'accepted' ? undefined : processRefusal(receipt.reason ?? `proc:${receipt.status}`));
      if (!settled) void runCommitLoop({ resumeOnly: true });
      return;
    }
    if (settled) return;
    if (receipt.status !== 'accepted') {
      if (localDraft && orderedInput) {
        const parent = localDraft.parentBatchId ? `proc.${localDraft.parentBatchId}` : null;
        if (localDraft.dependsOn?.some(id => receipt.affected?.includes(id)) ||
            parent && (receipt.id === parent || receipt.id.startsWith(parent + '.'))) staleDraft = true;
      }
      refuseInput(receipt.id, receipt.status === 'excluded'
        ? 'Process input was excluded by settlement'
        : receipt.status === 'conflicted' ? 'Process input conflicted at settlement' : 'Process input was rejected at settlement' + (receipt.reason ? ' · ' + receipt.reason : ''));
      lastPreviewSig = '';
      schedulePreview();
    } else {
      // Accepted as it was shown: nothing to tell. Saved input was never presented as pending.
      emitStatus();
    }
  }

  // A definitive refusal never signs a replacement for the same input.
  function settleSigned(/** @type {import('./proc-operation.mjs').OutboxSettlement} */ receipt) {
    const index = signedBatches.findIndex(entry => entry.operationId === receipt.id);
    if (index < 0) return false;
    const entry = signedBatches[index];
    if (entry.sending) {
      entry.early = receipt;
      return true;
    }
    if (receipt.status === 'accepted') {
      signedBatches.splice(index, 1);
      // Input held after a local refusal went through after all
      if (entry.held) {
        rebaseDrafts([entry.expected], entry.projection);
        setNotice('settled', 'Process input settled');
      } else emitStatus();
    } else if (staged) {
      signedBatches.splice(index);
      interruptDraft(entry.batch, getCommittedProc?.());
      return false;
    } else {
      signedBatches.splice(index);
      return false;
    }
    void runCommitLoop({ resumeOnly: true });
    return true;
  }

  const runCommitLoop = async ({ resumeOnly = false } = {}) => {
    if (destroyed) return;
    // A debounce or maximum-wait deadline can expire while the previous
    // batch is awaiting its receipt. Remember that deadline across the await.
    if (commitInFlight) {
      if (localDraft && !resumeOnly) localDraft.forceImmediate = true;
      return;
    }
    commitInFlight = true;
    try {
      while (!destroyed && !staleDraft &&
             !operationJournal?.status().unknown && !operationJournal?.status().unreadable) {
        if (inputHeld()) {
          if (localDraft && !resumeOnly) localDraft.forceImmediate = true;
          break;
        }
        const due = suspendedBatch ? retrySuspended : localDraft?.ops.length && (!resumeOnly || localDraft.forceImmediate);
        if (!due && (suspendedBatch || !pieceBatch)) break;
        clearDebounceTimers();
        if (suspendedBatch) {
          committingBatch = suspendedBatch;
          suspendedBatch = null;
          suspendedReason = null;
          suspendedTimedOut = false;
          retrySuspended = false;
          clearTimeout(noticeTimer);
          transientNotice = null;
        } else if (!due) {
          // `due` or a piece, else the loop had ended
          const next = /** @type {ProvisionalBatch} */ (pieceBatch), committed = getCommittedProc?.();
          pieceBatch = null;
          committingBatch = { ...next, status: 'committing', baseStep: committed?.step ?? 0, baseCheckpointRoot: committed?.checkpointRoot ?? null,
            baseBasis: procBasis(committed),
          baseStatus: committed?.status ?? null,
          baseStdoutLen: outputLength(committed),
          baseStderrLen: committed?.stderrBytes ?? (typeof committed?.stderr === 'string' ? committed.stderr.length : 0),
          baseTtyCols: committed?.tty?.cols ?? null,
          baseTtyRows: committed?.tty?.rows ?? null,
          baseTtyRaw: committed?.tty?.raw ?? null,
          baseTtyEcho: committed?.tty?.echo ?? null, authorTimeMs: (lastAuthorTimeMs = Math.max(now(), lastAuthorTimeMs + 1)) };
        } else {
          // A staged draft can be minutes old. Order its fact at submission,
          // so an intervening edit is checked against the original heads.
          // The loop goes on only with a suspended batch or a draft
          const draft = /** @type {ProvisionalBatch} */ (localDraft);
          if (staged) draft.authorTimeMs = lastAuthorTimeMs = Math.max(now(), lastAuthorTimeMs + 1);
          committingBatch = { ...draft, status: 'committing' };
          localDraft = null;
        }
        emitStatus();
        broadcastCurrentState({ immediate: true });
        try {
          await (committingBatch.piece ? commitPiece(committingBatch) : commitBatchWithFallback(committingBatch));
        } finally {
          clearCommitProgress();
          committingBatch = null;
          plannedPreview = null;
        }
        lastPreviewSig = '';
        emitStatus();
        schedulePreview();
        pollRecovery();
        // If new input arrived during commit, respect its debounce unless already marked barrier
        if (suspendedBatch || localDraft && !localDraft.forceImmediate && !pieceBatch) break;
      }
    } finally {
      commitInFlight = false;
      emitStatus();
      resolveWaiters();
    }
  };

  const scheduleCommitTimers = () => {
    if (!localDraft || localDraft.ops.length === 0) return;
    if (staged) return;
    if (holdForBarrier && !localDraft.forceImmediate && localDraft.ops.some(op => op.opKind === 'stdin')) {
      clearDebounceTimers();
      return;
    }
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = undefined;
      if (!destroyed && localDraft) void runCommitLoop();
    }, debounceMs);
    if (!maxWaitTimer) {
      const remaining = Math.max(0, maxWaitMs - (now() - localDraft.createdAtMs));
      maxWaitTimer = setTimeout(() => {
        maxWaitTimer = undefined;
        if (!destroyed && localDraft) void runCommitLoop();
      }, remaining);
    }
  };

  // Subscribe to remote peers' ephemeral provisional ops & live drag overlays
  if (mode === 'shared' && signals?.available) {
    const prune = () => {
      if (destroyed) return;
      const t = now();
      let changed = false;
      for (const [key, remote] of remoteBatches.entries()) {
        if (t - remote.receivedAt > remoteTtlMs) {
          remoteBatches.delete(key);
          changed = true;
        }
      }
      for (const [key,at] of finishedBatches) if (t-at>remoteTtlMs) finishedBatches.delete(key);
      for (const [who, entry] of remoteDrafts.entries()) {
        if (t - entry.updatedAtMs > 4_000) {
          remoteDrafts.delete(who);
          onRemoteDraft?.(who, entry.label, null);
        }
      }
      if (changed) {
        lastPreviewSig = '';
        schedulePreview();
        emitStatus();
      }
      if (!remoteBatches.size && !remoteDrafts.size && !finishedBatches.size) {
        clearInterval(remotePruneTimer);
        remotePruneTimer = undefined;
      }
    };

    void (async () => {
      try {
        for await (const sig of signals.subscribe({ topics: [signalTopic], signal: signalAc.signal })) {
          if (destroyed) break;
          const msg = /** @type {Partial<ProvisionalMessage> & { rev: number, status: ProvisionalMessage['status'], ops: ProvisionalOp[] } | null | undefined} checked here */ (sig?.payload);
          if (!msg || msg.format !== PROVISIONAL_SIGNAL_FORMAT || msg.pid !== pid || msg.authorId === authorId) continue;
          if (typeof msg.authorId !== 'string' || typeof msg.batchId !== 'string' || msg.batchId.length > 128 ||
              !Number.isSafeInteger(msg.rev) || msg.rev < 0 ||
              !['draft', 'provisional', 'committing', 'committed', 'dropped'].includes(msg.status) ||
              !Array.isArray(msg.ops) || msg.ops.length > maxOpsPerBatch) continue;
          const key = batchKey(msg.authorId, msg.batchId);
          const prev = remoteBatches.get(key);
          // Keep the terminal revision for one signal lifetime even after the
          // overlay has disappeared. Datagram delivery can be out of order.
          if (finishedBatches.has(key) || (prev && Number(msg.rev)<Number(prev.rev))) continue;
          if (msg.status==='dropped' || msg.status==='committed') {
            finishedBatches.set(key,now());
            if (finishedBatches.size>1024) finishedBatches.delete(/** @type {string} over 1024, so it has a first */ (finishedBatches.keys().next().value));
          }
          if (!remotePruneTimer) {
            remotePruneTimer = setInterval(prune, Math.max(1000, Math.min(2500, Math.floor(remoteTtlMs / 3))));
            /** @type {{ unref?: () => void }} Node's timers only */ (/** @type {unknown} */ (remotePruneTimer)).unref?.();
          }
          // Live canvas drag ghost overlay (even without committed/provisional ops)
          if ('draftOverlay' in msg) {
            if (msg.draftOverlay) {
              remoteDrafts.set(msg.authorId, { label: msg.authorLabel || msg.authorId, overlay: msg.draftOverlay, updatedAtMs: now() });
              onRemoteDraft?.(msg.authorId, msg.authorLabel || msg.authorId, msg.draftOverlay);
            } else if (remoteDrafts.delete(msg.authorId)) {
              onRemoteDraft?.(msg.authorId, msg.authorLabel || msg.authorId, null);
            }
          }
          if (msg.status === 'draft') continue;


          // Monotonic Replace-By-Revision: ignore stale / out-of-order signals
          if (prev && Number(msg.rev ?? 0) <= Number(prev.rev ?? 0)) continue;

          if (msg.status === 'dropped') {
            remoteBatches.delete(key);
          } else if (msg.status === 'committed') {
            const committed = getCommittedProc?.();
            if (committed && reachedPreview(committed, msg)) {
              remoteBatches.delete(key);
            } else {
              remoteBatches.set(key, /** @type {RemoteBatch} */ ({ ...prev, ...msg, ops: prev?.ops ?? [], receivedAt: now() }));
            }
          } else if (Array.isArray(msg.ops) && msg.ops.length > 0 && !isRebaseLineMode()) {
            remoteBatches.set(key, /** @type {RemoteBatch} */ ({ ...msg, conflict: false, receivedAt: now() }));
          } else {
            remoteBatches.delete(key);
          }
          if (!isRebaseLineMode()) {
            lastPreviewSig = '';
            schedulePreview();
          }
          emitStatus();
        }
      } catch {}
    })();
  }

  function pollRecovery() {
    if (destroyed || !operationJournal) return;
    clearTimeout(recoveryTimer);
    void operationJournal.recover().catch(error => onError?.(/** @type {Error} */ (error))).finally(() => {
      if (destroyed) return;
      emitStatus();
      // Pending input polls every 1.5 s for prompt recovery; already-folded operations watched until
      // finality wake reactively via `ref.finalized()`, so only keep a sparing 15 s safety fallback.
      const journal = operationJournal.status();
      if (journal.pending) recoveryTimer = setTimeout(pollRecovery, 1500);
      else if (journal.watching) recoveryTimer = setTimeout(pollRecovery, 15_000);
    });
  }
  if (operationJournal) queueMicrotask(pollRecovery);

  const controller = {
    /** Enqueue a user input op into the active replaceable provisional batch. */
    enqueue(/** @type {ProvisionalOp} */ rawOp) {
      if (destroyed || staleDraft) return;
      if (mode === 'shared' && !canWrite()) return;
      // Ctrl-C drops what the program has not been given yet
      if (typed.busy && (rawOp.opKind === 'signal' ? (rawOp.signal ?? 'SIGINT') === 'SIGINT' : rawOp.opKind === 'stdin' && rawOp.data === '\x03')) dropTyped();
      if (rawOp.opKind === 'stdin' && typeof rawOp.data === 'string' && !staged) {
        const last = localDraft?.ops.at(-1);
        if (typed.busy || isLongInput(`${last?.opKind === 'stdin' ? last.data : ''}${rawOp.data}`)) {
          typed.type(takeTypedText() + rawOp.data);
          emitStatus();
          return;
        }
      }
      const t = now();
      const committed = getCommittedProc?.();
      const op = /** @type {ProvisionalOp} */ ({ ...rawOp, id: rawOp.id ?? makeId(), createdAtMs: rawOp.createdAtMs ?? t });
      if (op.deferPreview && (!op.predicted || op.barrier || op.flushVfs || committingBatch ||
          !/^[\x20-\x7f]+$/u.test(/** @type {string} */ (op.data)))) delete op.deferPreview;

      if (!localDraft) {
        localDraft = {
          batchId: makeId(),
          authorId,
          authorLabel,
          rev: 1,
          baseStep: committed?.step ?? 0,
          baseCheckpointRoot: committed?.checkpointRoot ?? null,
          waitForPeer: mode === 'shared' && !orderedInput && op.opKind === 'message'
            && lastDisplayedKey.startsWith('P:') && collectActiveOverlayBatches().some(
              b => b.authorId !== authorId && b.baseStep === committed?.step),
          baseBasis: procBasis(committed),
          baseStatus: committed?.status ?? null,
          baseStdoutLen: outputLength(committed),
          baseStderrLen: committed?.stderrBytes ?? (typeof committed?.stderr === 'string' ? committed.stderr.length : 0),
          baseTtyCols: committed?.tty?.cols ?? null,
          baseTtyRows: committed?.tty?.rows ?? null,
          baseTtyRaw: committed?.tty?.raw ?? null,
          baseTtyEcho: committed?.tty?.echo ?? null,
          ...(staged ? { expectedReads: /** @type {DriveReads | undefined} */ (/** @type {NonNullable<typeof getDraftReads>} */ (getDraftReads)() ?? undefined), paths: draftPaths(committed) } : {}),
          parentBatchId: committingBatch?.batchId ?? suspendedBatch?.batchId ?? null,
          dependsOn: operationJournal?.dependencies() ?? [],
          createdAtMs: t,
          updatedAtMs: t,
          authorTimeMs: (lastAuthorTimeMs = Math.max(t, lastAuthorTimeMs + 1)),
          status: 'provisional',
          conflict: false,
          forceImmediate: false,
          lastPredicted: Boolean(op.predicted),
          ops: compactProvisionalOps([], op, { orderedInput }),
        };
      } else {
        localDraft.ops = compactProvisionalOps(localDraft.ops, op, { orderedInput });
        localDraft.rev += 1;
        localDraft.updatedAtMs = t;
        localDraft.authorTimeMs = Math.max(t, localDraft.authorTimeMs);
        lastAuthorTimeMs = Math.max(lastAuthorTimeMs, localDraft.authorTimeMs);
        localDraft.lastPredicted = Boolean(op.predicted);
      }

      // If local compaction cancelled all ops (e.g. `undo` cancelled the sole uncommitted shape):
      if (localDraft.ops.length === 0) {
        const cancelled = localDraft;
        localDraft = null;
        clearDebounceTimers();
        sendSignalNow({ batchId: cancelled.batchId, rev: cancelled.rev + 1, status: 'dropped', ops: [] });
        lastPreviewSig = '';
        schedulePreview();
        emitStatus();
        resolveWaiters();
        return;
      }

      if (echoOnly(localDraft)) {
        // The widget has already painted these characters. Repaint even
        // the same checkpoint on discard to erase that unconfirmed echo.
        lastDisplayedKey = '';
        clearPreviewTimers();
        clearDebounceTimers();
        emitStatus();
        return;
      }

      const hitBarrier = Boolean(op.barrier) || !staged && !holdForBarrier && localDraft.ops.length >= maxOpsPerBatch;
      lastPreviewSig = '';
      if (hitBarrier) {
        localDraft.forceImmediate = true;
        clearDebounceTimers();
        // Begin planning before preview selection. The commit broadcasts
        // its own input unless it must queue behind another batch.
        if (prepareOperation) void runCommitLoop();
      }
      if (op.opKind !== 'interaction') schedulePreview({ immediate: hitBarrier || !op.predicted });
      if (localDraft) broadcastCurrentState({ immediate: hitBarrier });
      emitStatus();
      if (!hitBarrier) scheduleCommitTimers();
      else if (!prepareOperation) void runCommitLoop();
    },

    /** Update and broadcast a live ephemeral drag overlay (e.g. canvas pen/line/rect ghost). */
    setDraftOverlay(/** @type {DraftOverlay | null | undefined} */ overlay) {
      if (destroyed) return;
      const had = localDraftOverlay !== null;
      localDraftOverlay = overlay ?? null;
      if (overlay || had) {
        broadcastCurrentState({ immediate: overlay === null, release: overlay === null });
      }
    },

    /** The process that typed input reaches may have changed: text it had no room for is tried again if so. */
    changed() { typed.changed(); },

    // A drive refresh alone can invalidate a target. Avoid replaying an
    // unchanged preview whenever some other process advances.
    checkDraft(/** @type {ProcRecord | null | undefined} */ proc) {
      if (!destroyed && staged && localDraft && !staleDraft && (!canWrite() || draftMoved(localDraft, proc))) {
        interruptDraft(localDraft, proc);
      }
    },

    /** Notify the controller that the authoritative committed `proc` state updated. */
    onCommittedProc(/** @type {ProcRecord | null | undefined} */ proc) {
      if (destroyed || !proc) return;
      typed.changed();
      // What echoes is the local draft, which names its basis
      const echoing = /** @type {ProvisionalBatch & { baseBasis: ProcBasis }} */ (localDraft);
      if (!staleDraft && echoOnly(localDraft) &&
          (!sameProcBasis(echoing.baseBasis, procBasis(proc)) || mode === 'shared' && !canWrite())) {
        if ((mode !== 'shared' || canWrite()) && canRebaseLineProc(proc, echoing.baseBasis)) {
          echoing.baseBasis = procBasis(proc);
          echoing.baseStep = proc.step ?? echoing.baseStep;
          echoing.baseCheckpointRoot = proc.checkpointRoot ?? null;
          lastDisplayedKey = `C:${committedBaseKey(proc)}`;
          onDisplayProc?.(proc, { provisional: false, remoteCount: 0, localCount: echoing.ops.length });
          emitStatus();
          return;
        }
        interruptDraft(echoing, proc);
        return;
      }
      if (staged && localDraft && !staleDraft && (!canWrite() || draftMoved(localDraft, proc))) {
        interruptDraft(localDraft, proc);
        return;
      }
      if (/** @type {number} */ (proc.step) > /** @type {number} none committing compares false */ (committingBatch?.baseStep)) releasePeerWait?.();
      for (const [key, remote] of remoteBatches.entries()) {
        if (remote.status === 'committed' && reachedPreview(proc, remote)) {
          remoteBatches.delete(key);
        } else if (Number(proc.step ?? 0) > Number(remote.baseStep ?? 0) && now() - remote.receivedAt > 2_500) {
          remoteBatches.delete(key);
        }
      }
      // Retry deferred ops once transient blocker (e.g. `httpRequest`) clears!
      if (deferredOps.length > 0 && !staleDraft && !proc.httpRequest && proc.status !== 'exited' && proc.status !== 'killed') {
        // Before what was queued since
        const retry = [...deferredOps.splice(0, deferredOps.length), ...localDraft?.ops ?? []];
        localDraft = null;
        for (const [i,op] of retry.entries()) controller.enqueue({ ...op, barrier: i===retry.length-1 });
        return;
      }
      lastPreviewSig = '';
      if (!localDraft && !committingBatch && collectActiveOverlayBatches().length === 0) {
        const key = `C:${committedBaseKey(proc)}`;
        if (key !== lastDisplayedKey) {
          lastDisplayedKey = key;
          onDisplayProc?.(proc, { provisional: false, remoteCount: 0, localCount: 0 });
        }
        emitStatus();
      } else {
        schedulePreview();
      }
    },

    /**
     * Cancel an in-flight pre-sign commit (`prepareOperation`).
     * Never cancels an already-signed submission in custody; moves the draft to `suspendedBatch`
     * so the user can retry or discard without risk of double-signing.
     */
    cancelCommit() {
      if (!committingBatch || !commitAbortController || commitSigned) return false;
      const cancelErr = Object.assign(new Error('Commit cancelled.'), {
        name: 'AbortError',
        code: 'PROC_COMMIT_CANCELLED',
        cancelled: true,
        userNotice: 'Commit cancelled · retry or discard',
      });
      commitAbortController.abort(cancelErr);
      return true;
    },

    /** Discard only the unsigned draft. An in-flight signed fact cannot be cancelled here. */
    discardDraft() {
      if (!localDraft && !suspendedBatch && !typed.busy) return false;
      dropTyped();
      for (const draft of [localDraft, suspendedBatch]) {
        if (draft) sendSignalNow({ batchId: draft.batchId, rev: draft.rev + 1, status: 'dropped', ops: [] });
      }
      localDraft = null;
      suspendedBatch = null;
      suspendedReason = null;
      suspendedTimedOut = false;
      retrySuspended = false;
      staleDraft = false;
      clearTimeout(noticeTimer);
      transientNotice = null;
      clearDebounceTimers();
      lastPreviewSig = '';
      schedulePreview();
      emitStatus();
      resolveWaiters();
      return true;
    },

    onOperationSettled: operationSettled,

    /** The user saw the refused input on the pill: it goes, until the next refusal. */
    dismissRefusal() {
      if (!refusedInput) return false;
      refusedInput = null;
      emitStatus();
      return true;
    },

    /**
     * Force-promote all active provisional ops to committed cascade operations now.
     * `requireSaved` (fork, share, close): throw unless every draft is signed and in the
     * session's custody. It never waits for settlement: the session folds signed input
     * at once and sends it on its own, and a later refusal arrives as a notice.
     */
    async flush({ requireSaved = false, background = false } = {}) {
      if (destroyed) return;
      // A visibility change is not the user's Done or Enter action.
      const held = localDraft ?? suspendedBatch;
      if (background && !requireSaved && held && !held.forceImmediate &&
          (staged || echoOnly(held) || holdForBarrier && held.ops.some(op => op.opKind === 'stdin'))) return;
      if (requireSaved && typed.busy) throw Error('The program has not read all of your input yet. Wait for it, or discard the rest.');
      if (requireSaved && staged && localDraft && !localDraft.forceImmediate) {
        throw Error('Select Done or discard the local draft before continuing.');
      }
      if (requireSaved && (holdForBarrier || echoOnly(localDraft)) && localDraft?.ops.some(op => op.opKind === 'stdin') && !localDraft.forceImmediate) {
        throw Error('Submit or discard the current prompt before continuing.');
      }
      if (operationJournal?.status().unknown) {
        try {
          await operationJournal.recover({ resend: true });
          await refreshCommitted?.();
        } catch (error) {
          if (requireSaved) throw error;
          onError?.(/** @type {Error} */ (error));
        } finally {
          pollRecovery();
        }
      }
      if (staleDraft || operationJournal?.status().unknown || operationJournal?.status().unreadable) {
        if (requireSaved) throw Error('Resolve the pending process input before continuing.');
        return;
      }
      if (!localDraft && !suspendedBatch && !committingBatch && !commitInFlight) return;
      if (localDraft) {
        localDraft.forceImmediate = true;
        clearDebounceTimers();
      }
      retrySuspended = Boolean(suspendedBatch);
      const p = new Promise(resolve => commitWaiters.push(resolve));
      void runCommitLoop();
      await p;
      if (requireSaved && (suspendedBatch || staleDraft || operationJournal?.status().unknown)) {
        throw Error('Resolve the pending process input before continuing.');
      }
    },

    /** Inspect current controller state (for debugging, status badges, and tests). */
    getState() {
      return {
        localDraft: localDraft ? { ...localDraft, ops: [...localDraft.ops] } : null,
        committingBatch: committingBatch ? { ...committingBatch, ops: [...committingBatch.ops] } : null,
        suspendedBatch: suspendedBatch ? { ...suspendedBatch, ops: [...suspendedBatch.ops] } : null,
        commitStage: committingBatch ? commitStage : null,
        commitDetail: committingBatch ? commitDetail : '',
        canCancelCommit: Boolean(committingBatch && commitAbortController && !commitSigned),
        deferredCount: deferredOps.length,
        // Text waits for the process to read, or a piece of it is on its way
        typing: typed.busy,
        pendingReceipts: operationJournal?.status().pending ?? 0,
        // Signed input the session refused against its own order, waiting to be planned again
        heldInputs: signedBatches.filter(entry => entry.held).length,
        staleDraft,
        refusedInput: refusedInput ? { ...refusedInput } : null,
        remoteCount: remoteBatches.size,
      };
    },

    destroy() {
      if (destroyed) return;
      destroyed = true;
      dropTyped();
      commitAbortController?.abort(Object.assign(new Error('Controller destroyed.'), { name: 'AbortError', code: 'PROC_DESTROYED', cancelled: true }));
      clearCommitProgress();
      releasePeerWait?.();
      clearDebounceTimers();
      clearPreviewTimers();
      clearTimeout(signalTimer);
      clearTimeout(noticeTimer);
      clearInterval(remotePruneTimer);
      clearTimeout(recoveryTimer);
      if (localDraft && mode === 'shared' && signals?.available) {
        void signals.send(signalTopic, {
          format: PROVISIONAL_SIGNAL_FORMAT,
          pid,
          authorId,
          authorLabel,
          batchId: localDraft.batchId,
          rev: localDraft.rev + 1,
          status: 'dropped',
          ops: [],
          draftOverlay: null,
        }).catch(() => {});
      }
      signalAc.abort();
      remoteBatches.clear();
      remoteDrafts.clear();
      const waiters = commitWaiters.splice(0, commitWaiters.length);
      for (const resolve of waiters) resolve();
    },
  };
  return controller;
}
