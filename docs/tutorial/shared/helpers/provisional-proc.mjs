// SPDX-License-Identifier: MIT
/**
 * Coalesce input into replaceable previews and submit one frozen process
 * operation per batch. A shared tab can observe and recover its original
 * attempt without signing that intent again under another identity.
 */

import { procBasis, processNotSent, sameProcBasis } from './proc-operation.mjs';
export { roomProcessPermissions, submitProcessWindow, createProcOutbox, planProcOperation, procBasis, processRefusal } from './proc-operation.mjs';

export const PROVISIONAL_SIGNAL_FORMAT = 'chronolog-provisional-proc/v1';

export const provisionalTopicFor = pid => `os-proc-provisional:${pid}`;

const RETRYABLE_CONFLICT_PATTERNS = [
  'proc:http_pending',
  'proc:inbox_full',
  'proc:continuation_fenced',
  'assumption_failed',
  'ASSUMPTION_FAILED',
  'proc:deadline_not_due',
];

export function isRetryableConflictReason(reason) {
  const text = String(reason ?? '');
  return RETRYABLE_CONFLICT_PATTERNS.some(code => text.includes(code));
}

/**
 * A refusal for a topic-wide assumption. Process writes assume no topic's last write since
 * c06d21ca, but an outbox entry journaled by an older page may still name the `procs` and `vfs`
 * writes it was planned from; any other process or file write moves those, so the refusal says
 * nothing about the target process. The input is planned again, without them.
 */
export function isAssumptionFailure(reason) {
  return /assumption_failed/iu.test(String(reason?.message ?? reason ?? ''));
}

// Planning again after such a refusal is bounded: a refusal that keeps coming must still end
// in a visible refusal.
const MAX_ASSUMPTION_RETRIES = 8;

/**
 * Compact `incomingOp` into an uncommitted provisional op list.
 * Preserve the order of terminal interactions while reducing redundant draft updates:
 * - Adjacent `stdin` chunks concatenate into a single atomic burst.
 * - Consecutive resizes replace one another. Across terminal input, preserve both.
 * - Ops carrying `replaceKey` (e.g. `view:filter`) overwrite earlier pending ops
 *   with the same key.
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
 */
export function buildProcUpdates(pid, ops, { topic = 'procs', stepMode = 'final' } = {}) {
  const list = Array.isArray(ops) ? ops : [];
  // Nano suppresses the intervening redraw when text and the save shortcut
  // are already queued together. Execute that boundary inside the same fact.
  if (stepMode === 'editor' && list.length === 1 && list[0].opKind === 'stdin') {
    const {data} = list[0];
    const boundary = Math.max(data.lastIndexOf('\x18'),data.lastIndexOf('\x0f'));
    if (boundary > 0) {
      return buildProcUpdates(pid, [data.slice(0,boundary),data.slice(boundary)].map(data =>
        ({...list[0],data})), {topic,stepMode:'each'}).flat();
    }
  }
  const toUpdate = (op, step) => {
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
 */
export function orderProvisionalBatches(batches) {
  // Code-unit order, not localeCompare: collation depends on the browser's locale and ICU.
  const byCode = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
  return [...batches].sort((a, b) =>
    (Number(a.baseStep ?? 0) - Number(b.baseStep ?? 0))
    || (Number(a.createdAtMs ?? 0) - Number(b.createdAtMs ?? 0))
    || byCode(String(a.authorId ?? ''), String(b.authorId ?? ''))
    // Within a tab two gestures can share a millisecond. Its monotonic
    // author clock keeps a queued child after its parent even with random IDs.
    || (Number(a.authorTimeMs ?? 0) - Number(b.authorTimeMs ?? 0))
    || byCode(String(a.batchId ?? ''), String(b.batchId ?? '')));
}

function summarizeBatchOps(ops) {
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
  getDraftReads = null,
  draftPaths = () => [],
  stagedEditor = false,
  previewProvisional,
  resolveConflict,
  commitUpdates,
  operationJournal = null,
  prepareOperation = null,
  orderedInput = false,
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
  now = () => Date.now(),
  makeId = defaultMakeId,
} = {}) {
  const staged = mode === 'shared' && Boolean(getDraftReads);
  if (staged) {
    if (!prepareOperation) throw Error('A staged draft requires conditional operation planning.');
    // Draft keystrokes, including answers to prompts, stay on this device.
    signals = null;
  }
  const stepMode = staged && stagedEditor ? 'editor' : 'final';
  const signalTopic = provisionalTopicFor(pid);
  const batchKey = (author, id) => JSON.stringify([author, id]);
  const signalAc = new AbortController();

  let destroyed = false;
  let releasePeerWait;
  let localDraft = null;        // Active mutable provisional batch (`status: 'provisional'`)
  let committingBatch = null;   // Frozen batch currently promoting to a cascade commit
  let deferredOps = [];         // Retryable ops temporarily blocked (e.g. `proc:http_pending`)
  let localDraftOverlay = null; // Live mid-drag canvas ghost
  const finishedBatches = new Map();
  const remoteBatches = new Map(); // key `${authorId}:${batchId}` -> latest remote batch message
  const remoteDrafts = new Map();  // authorId -> { label, overlay, updatedAtMs }

  let debounceTimer = null;
  let maxWaitTimer = null;
  let previewDebounceTimer = null;
  let previewMaxWaitTimer = null;
  let signalTimer = null;
  let lastSignalSentAt = 0;
  let remotePruneTimer = null;
  let noticeTimer = null;
  let transientNotice = null;   // { kind: 'rebased' | 'conflict' | 'queued', text: string }
  // Signed input the log refused after this tab showed it: it stays on the pill until the user
  // dismisses it (dismissRefusal), never only a notice that times out
  let refusedInput = null;      // { id, text }

  let plannedPreview = null;
  let previewInFlight = false;
  let previewDirty = false;
  let lastPreviewSig = '';
  let lastDisplayedKey = '';

  let commitInFlight = false;
  let commitWaiters = [];
  // Facts fold in authored order (authorTimeMs, factId). A batch typed in the
  // same millisecond as the one before it would otherwise fold ahead of it
  // half the time and fail the assumption it planned on its predecessor.
  // Each new batch is authored strictly after every earlier one.
  let lastAuthorTimeMs = -Infinity;
  let recoveryTimer;
  let staleDraft = false;
  // Only an echo-enabled cooked terminal can predict a complete partial
  // line. Raw keys, controls, resizes and a line terminator need the guest.
  const echoOnly = batch => Boolean(batch?.ops.length && !batch.forceImmediate &&
    batch.ops.every(op => op.opKind === 'stdin' && op.deferPreview === true));
  let suspendedBatch = null;
  let retrySuspended = false;
  // Journaled operations in submission order, until each settles. An entry
  // marked `retry` lost an assumption race and is planned again when every
  // earlier entry has been accepted, before any later input is signed.
  const signedBatches = [];
  // Projection of a refused attempt -> projection of its replacement. Input
  // planned on top of the refused attempt is rebased onto the replacement.
  const replacedBases = new Map();
  const basisKey = basis => JSON.stringify(procBasis(basis));
  const replacementBasis = basis => {
    let current = basis;
    for (let hop = 0; current && hop < 64; hop++) {
      const next = replacedBases.get(basisKey(current));
      if (!next) break;
      current = next;
    }
    return current;
  };
  const readyRetry = () => (signedBatches[0]?.retry ? signedBatches[0] : null);
  const retryWaiting = () => signedBatches.some(entry => entry.retry);
  // Input the session refused against its own order waits for settlement.
  // Later input must not be signed ahead of it.
  const inputHeld = () => signedBatches.some(entry => entry.retry || entry.held);

  const committedBaseKey = proc => `${proc?.stateRoot ?? ''}:${proc?.step ?? -1}:${proc?.checkpointRoot ?? ''}:${proc?.stdout?.length ?? 0}:${proc?.frame?.count ?? 0}:${proc?.tty?.cols ?? 0}x${proc?.tty?.rows ?? 0}`;

  const emitStatus = () => {
    if (!onStatus || destroyed) return;
    const activeRemotes = [...remoteBatches.values()].filter(b => b.status === 'provisional' || b.status === 'committing');
    const remoteAuthors = [...new Set(activeRemotes.map(b => b.authorLabel || b.authorId))];
    const localOps = [...(committingBatch?.ops ?? []), ...(suspendedBatch?.ops ?? []), ...(localDraft?.ops ?? [])];
    const hasLocal = localOps.length > 0;
    const isCommitting = Boolean(committingBatch);
    const deferredCount = deferredOps.length;
    const hasConflict = activeRemotes.some(b => b.conflict) || Boolean(localDraft?.conflict);

    const delivery = operationJournal?.status();
    let phase = 'idle';
    let text = '';
    if (delivery?.unreadable || delivery?.unknown) {
      phase = 'conflict';
      text = delivery.unreadable ? 'Saved input unavailable' : 'Receipt unknown · retry delivery';
    } else if (refusedInput) {
      phase = 'conflict';
      text = refusedInput.text;
    } else if (suspendedBatch) {
      phase = 'conflict';
      text = 'Input unsent · retry send';
    } else if (staleDraft) {
      phase = 'conflict';
      text = staged ? 'Shared state changed · draft paused' : 'Prompt changed · discard the pending input';
    } else if (releasePeerWait) {
      phase = 'queued';
      text = 'Waiting for the previous edit to sync…';
    } else if (isCommitting) {
      phase = 'committing';
      text = `↑ Committing ${summarizeBatchOps(committingBatch.ops)}…`;
    } else if (retryWaiting()) {
      phase = 'committing';
      text = '↻ Resending input after a concurrent change…';
    } else if (hasLocal) {
      phase = hasConflict ? 'conflict' : 'provisional';
      text = `⚡ Provisional · ${summarizeBatchOps(localOps)}${remoteAuthors.length ? ` · +${remoteAuthors.length} peer${remoteAuthors.length === 1 ? '' : 's'}` : ''}`;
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

    onStatus({
      phase,
      staleDraft,
      text,
      localRev: localDraft?.rev ?? committingBatch?.rev ?? 0,
      localOpCount: localOps.length,
      deferredCount,
      remoteAuthors,
      hasConflict,
      canFlushNow: Boolean(!delivery?.unreadable && (delivery?.unknown || !staleDraft && (suspendedBatch || localDraft?.ops.length) && !isCommitting)),
      hasDraft: Boolean(suspendedBatch || localDraft?.ops.length),
      receiptUnknown: Boolean(delivery?.unknown),
      refused: Boolean(refusedInput),
      pendingReceipts: delivery?.pending ?? 0,
    });
  };

  const setNotice = (kind, text) => {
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

  const sendSignalNow = payload => {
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
      signalTimer = null;
      const active = staleDraft || echoOnly(localDraft) ? null : localDraft ?? committingBatch;
      if (active) {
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
          ops: active.ops,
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

  function draftMoved(batch, proc) {
    const reads = getDraftReads();
    if (!proc || !sameProcBasis(batch.baseBasis, procBasis(proc)) || !reads || !batch.expectedReads) return true;
    return batch.paths.some(path => {
      const was = batch.expectedReads[path], current = reads[path];
      return was?.version !== current?.version || was?.opId !== current?.opId ||
        was?.pageRoot !== current?.pageRoot || was?.kind !== current?.kind;
    });
  }

  function interruptDraft(batch, proc) {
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
    const list = [];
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
    const available = new Set();
    return ordered.filter(batch => {
      if (staged && (staleDraft || draftMoved(batch, getCommittedProc?.()))) return false;
      if (batch === localDraft && staleDraft) return false;
      const matching = !batch.baseBasis || sameProcBasis(batch.baseBasis, current);
      if (batch.parentBatchId ? !available.has(batchKey(batch.authorId, batch.parentBatchId)) : !matching && (orderedInput || batch.authorId !== authorId)) return false;
      available.add(batchKey(batch.authorId, batch.batchId));
      return true;
    });
  };

  const computeOverlaySig = (committed, batches) => [
    committedBaseKey(committed),
    ...batches.map(b => `${b.authorId}:${b.batchId}:r${b.rev}:${b.status}:${b.ops.length}`),
  ].join('|');

  const clearPreviewTimers = () => {
    clearTimeout(previewDebounceTimer);
    previewDebounceTimer = null;
    clearTimeout(previewMaxWaitTimer);
    previewMaxWaitTimer = null;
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
                provisional: true, localCount: committingBatch.ops.length, remoteCount: 0, hasConflict: false,
              });
            } catch (error) { onError?.(error); }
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
          authorTimeMs: Number.isSafeInteger(b.authorTimeMs) && b.authorTimeMs >= 0 ? b.authorTimeMs : undefined,
          dependsOn: b.parentBatchId ? [batchKey(b.authorId, b.parentBatchId)] : [],
          updates: buildProcUpdates(pid, b.ops, { topic, stepMode }),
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
          onError?.(err);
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
    debounceTimer = null;
    clearTimeout(maxWaitTimer);
    maxWaitTimer = null;
  };

  const resolveWaiters = () => {
    if (committingBatch || commitInFlight || readyRetry()) return;
    if (localDraft && !suspendedBatch && !staleDraft && !operationJournal?.status().unknown) return;
    const waiters = commitWaiters.splice(0, commitWaiters.length);
    for (const resolve of waiters) resolve();
  };

  function interruptAttempt(batch, err, operationId) {
    if (err?.unsent) {
      suspendedBatch = batch;
      retrySuspended = false;
      setNotice('conflict', 'Input unsent · retry send');
      onError?.(err, { operationId });
      return true;
    }
    // A transport exception can arrive after the operation is durable.
    if (mode !== 'shared' || err?.outcome === 'rejected') return false;
    setNotice('conflict', 'Receipt unknown · retry delivery');
    sendSignalNow({batchId:batch.batchId,rev:batch.rev+1,status:'dropped',ops:[]});
    if (orderedInput && localDraft?.parentBatchId === batch.batchId) staleDraft = true;
    onError?.(err, {operationId});
    return true;
  }

  // Move unsigned input typed on top of our own signed input onto the state
  // that input actually produced, so it is not mistaken for a changed prompt.
  const rebaseDrafts = (froms, next) => {
    if (!next) return;
    for (const draft of [localDraft, suspendedBatch]) {
      if (!draft?.baseBasis || !froms.some(from => from && sameProcBasis(procBasis(draft.baseBasis), procBasis(from)))) continue;
      draft.baseBasis = procBasis(next);
      draft.baseStep = next.step ?? draft.baseStep;
      draft.baseCheckpointRoot = next.checkpointRoot ?? null;
    }
  };

  // A replacement attempt carries the refused attempt's projection forward:
  // input planned on top of it now expects the replacement's projection. If
  // the session had refused the original locally, later drafts were typed on
  // the state before it and follow the replacement too.
  const recordReplacement = (replaced, entry) => {
    const next = entry.projection;
    if (!next) return;
    if (replaced.projection && !sameProcBasis(procBasis(replaced.projection), procBasis(next))) {
      replacedBases.set(basisKey(replaced.projection), procBasis(next));
      if (replacedBases.size > 64) replacedBases.delete(replacedBases.keys().next().value);
    }
    rebaseDrafts([replaced.projection, replaced.held ? replaced.expected : null], next);
  };

  const submitAttempt = async (batch, ops, suffix = '', expected = batch.baseBasis, { replaces = null, attempt = 0 } = {}) => {
    const operationId = `proc.${batch.batchId}${suffix}`;
    const updates = buildProcUpdates(pid, ops, { topic, stepMode });
    if (prepareOperation) {
      const basis = replacementBasis(expected);
      const ordered = orderedInput && ops.some(op => op.opKind === 'stdin' || op.opKind === 'signal');
      let prepared;
      try {
        const result = await prepareOperation({ operationId, updates, expected: basis,
          includePreview: true,
          ...(staged ? { conditional:true, expectedReads:batch.expectedReads } : {}),
          effectFree:suffix==='.r1' && orderedInput,
          ordered,
          authorTimeMs: batch.authorTimeMs,
          dependsOn: operationJournal?.dependencies() ?? [] });
        prepared = result.task ?? result;
        if (!suffix && result.preview && committingBatch === batch) {
          plannedPreview = { proc: result.preview, basis: prepared.basis };
          if (!localDraft && !remoteBatches.size) schedulePreview();
        }
      } catch (error) {
        throw error?.outcome === 'rejected' ? error : processNotSent(error);
      }
      if (suffix==='.r1' && orderedInput && ops.some(op=>op.opKind==='stdin') && !allowOrdered())
        throw Error('Input policy changed.');
      if (!operationJournal) {
        await commitUpdates(prepared.intent.submission);
        return prepared.intent.projection;
      }
      const entry = { operationId, batch, ops, expected: basis, ordered, attempt,
        projection: null, retry: false, held: false, sending: true, early: null };
      const at = replaces ? signedBatches.indexOf(replaces) : -1;
      if (at >= 0) signedBatches.splice(at, 1, entry);
      else signedBatches.push(entry);
      try {
        const materialized = await operationJournal.send(prepared);
        entry.held = Boolean(materialized?.outcome && materialized.outcome !== 'accepted');
      } catch (error) {
        // An unsent or refused replacement leaves the refused original in
        // its place, ahead of any input that depends on it.
        const index = signedBatches.indexOf(entry);
        if (index >= 0) signedBatches.splice(index, 1, ...(replaces ? [replaces] : []));
        throw error;
      } finally {
        entry.sending = false;
      }
      entry.projection = prepared.intent.projection;
      if (replaces) recordReplacement(replaces, entry);
      if (entry.early) queueMicrotask(() => operationSettled(entry.early));
      return prepared.intent.projection;
    }
    return commitUpdates({ updates, operationId, authorTimeMs: batch.authorTimeMs, flushVfs: ops.some(op => op.flushVfs) });
  };

  // Plan a batch again after its write was refused only because a topic it
  // read moved. Ordered input keeps its original expected process basis, so
  // planning refuses it if the process itself changed in the meantime.
  const replanAfterAssumption = async (batch, ops, expected, replaces = null) => {
    let attempt = (replaces?.attempt ?? 0) + 1;
    for (;; attempt++) {
      try {
        await refreshCommitted?.().catch(() => null);
        const projection = await submitAttempt(batch, ops, `.a${attempt}`, expected, { replaces, attempt });
        return { projection };
      } catch (error) {
        if (!error?.unsent && error?.outcome === 'rejected' && isAssumptionFailure(error) &&
            attempt < MAX_ASSUMPTION_RETRIES && !destroyed) continue;
        return { error, operationId: `proc.${batch.batchId}.a${attempt}` };
      }
    }
  };

  // A resize changes no input semantics. Input typed while one commits applies to whatever the
  // resize drew, even a frame other than its projection (a scratchpad run's), so it follows the
  // resize's step and is never held as a changed prompt.
  const resizeOnly = ops => ops.length > 0 && ops.every(op => op.opKind === 'resize');

  function advancePipelined(batch, previous, next, projection) {
    if (!localDraft || !next || localDraft.baseStep !== batch.baseStep ||
        next.step !== (previous?.step ?? 0) + 1) return;
    if (orderedInput && projection && !resizeOnly(batch.ops) && !sameProcBasis(projection, procBasis(next))) {
      staleDraft = true;
      return;
    }
    localDraft.baseStep = next.step;
    localDraft.baseCheckpointRoot = next.checkpointRoot ?? null;
    localDraft.baseBasis = procBasis(next);
    localDraft.dependsOn = operationJournal?.dependencies() ?? [];
    localDraft.parentBatchId = null;
  }

  const commitBatchWithFallback = async batch => {
    // A gesture may be based on a frame we just rendered from a peer's
    // preview. Give its signed update time to arrive before choosing a base.
    // The preview itself cannot advance our checkpoint or block us indefinitely.
    if (batch.waitForPeer && getCommittedProc?.()?.step === batch.baseStep) {
      await new Promise(resolve => {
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
        if (interruptAttempt(batch,fastErr,`proc.${batch.batchId}`)) return;
        if (staged) {
          const latest = (await refreshCommitted?.().catch(() => null)) ?? getCommittedProc?.();
          interruptDraft(batch, latest);
          return;
        }
        // Fall through into smart conflict / rebase resolution!
        batch.lastError = String(fastErr?.message ?? fastErr);
        // Another process or file write moved a topic between planning and
        // submission. Plan the same input again against the original basis.
        if (prepareOperation && isAssumptionFailure(fastErr)) {
          const before = (await refreshCommitted?.().catch(() => null)) ?? getCommittedProc?.();
          const replanned = await replanAfterAssumption(batch, ops, batch.baseBasis);
          if (!replanned.error) {
            const nextCommitted = (await refreshCommitted?.().catch(() => null)) ?? getCommittedProc?.();
            advancePipelined(batch, before, nextCommitted, replanned.projection);
            sendSignalNow({
              batchId: batch.batchId,
              rev: batch.rev + 1,
              status: 'committed',
              committedStep: nextCommitted?.step ?? ((before?.step ?? 0) + 1),
              committedBasis: procBasis(nextCommitted),
              ops: [],
            });
            setNotice('rebased', `↻ Resent ${summarizeBatchOps(ops)} after a concurrent change`);
            return;
          }
          if (interruptAttempt(batch, replanned.error, replanned.operationId)) return;
          batch.lastError = String(replanned.error?.message ?? replanned.error);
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
    // prompts, saves and signals must stay at the original boundary.
    const needsReview=orderedInput && ops.some(op=>op.opKind==='stdin' || op.opKind==='signal');
    const mayRetype=needsReview && allowOrdered() && prepareOperation && !holdForBarrier &&
      committed?.incarnation!=null && committed.incarnation===batch.baseBasis?.incarnation &&
      committed.step>batch.baseStep && committed.stepHistory?.some(p=>p.step===batch.baseStep &&
        p.checkpointRoot===batch.baseCheckpointRoot) &&
      ops.every(op=>op.opKind==='resize' || (op.opKind==='stdin' && !op.flushVfs && !op.barrier &&
        typeof op.data==='string' && !/[\x00-\x1f\x7f-\x9f]/u.test(op.data)));
    if (needsReview && !mayRetype) {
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

    // 2a. Try rebasing the entire batch cleanly onto the new committed state
    const rebasedUpdates = buildProcUpdates(pid, ops, { topic, stepMode: 'final' });
    let wholeRebaseAccepted = false, refusal;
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

    if (wholeRebaseAccepted) {
      try {
        const projection = await submitAttempt(batch, ops, '.r1', procBasis(committed));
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
        if (interruptAttempt(batch,rebaseErr,`proc.${batch.batchId}.r1`)) return;
        batch.lastError = String(rebaseErr?.message ?? rebaseErr);
      }
    }

    if(mayRetype){
      if(!localDraft)localDraft={...batch,status:'provisional'};
      staleDraft=true;
      setNotice('conflict','Input held · review the terminal before continuing');
      sendSignalNow({batchId:batch.batchId,rev:batch.rev+1,status:'dropped',ops:[]});
      return;
    }
    // Terminal bytes, resizes and signals are ordered. Executing a suffix
    // after losing its prefix can submit a different command at the prompt.
    if (ops.some(op=>op.opKind==='stdin' || op.opKind==='signal')) {
      const queued = isRetryableConflictReason(refusal ?? batch.lastError);
      if (queued) deferredOps.push(...ops);
      setNotice(queued ? 'queued':'conflict', queued
        ? 'Terminal busy · interaction queued' : 'Terminal input refused · check the prompt');
      sendSignalNow({batchId:batch.batchId,rev:batch.rev+1,status:'dropped',ops:[]});
      return;
    }

    // 2b. Incremental Per-Op Partial Fallback ("falling back to what CAN go through")
    const perOpUpdates = buildProcUpdates(pid, ops, { topic, stepMode: 'each' });
    let resolved = { acceptedIndices: [], rejected: [] };
    try {
      const preceding = new Map(ops.map((op, index) => [op.id, index]));
      const dependencies = ops.map(op => (op.dependsOn ?? []).map(id => preceding.get(id)).filter(index => index !== undefined));
      resolved = await resolveConflict({ mode, pid, topic, opUpdates: perOpUpdates, authorTimeMs: batch.authorTimeMs, dependencies });
    } catch (err) {
      // If conflict resolution itself failed transiently, defer retryable ops or report cleanly
      const reason = String(err?.message ?? err);
      if (isRetryableConflictReason(reason) || isRetryableConflictReason(batch.lastError)) {
        deferredOps.push(...ops);
        setNotice('queued', `⏳ Queued ${deferredOps.length} op${deferredOps.length === 1 ? '' : 's'} (busy)`);
      } else {
        setNotice('conflict', `⚠ Conflict: ${reason.slice(0, 40)}`);
        onError?.(err);
      }
      sendSignalNow({ batchId: batch.batchId, rev: batch.rev + 1, status: 'dropped', ops: [] });
      return;
    }

    const acceptedOps = (resolved.acceptedIndices ?? []).map(i => ops[i]).filter(Boolean);
    const retryableOps = [];
    const droppedOps = [];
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
        const fbReason = String(fbErr?.message ?? fbErr);
        if (isRetryableConflictReason(fbReason)) retryableOps.unshift(...acceptedOps);
        else onError?.(fbErr);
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

  // Input whose already-refused predecessor cannot be planned again must not
  // run on its own. Ordered input is held for review like a changed prompt.
  function refuseSigned(entries, reason) {
    for (const entry of entries) {
      if (!entry.retry) continue;
      if (entry.ordered) {
        if (!localDraft) localDraft = { ...entry.batch, ops: entry.ops, status: 'provisional' };
        staleDraft = true;
      }
    }
    if (staleDraft) setNotice('conflict', 'Input refused · review the terminal before continuing');
    else if (reason) refuseInput(null, `⚠ Input refused · ${String(reason).replace(/^proc:/u, '').slice(0, 60)}`);
  }

  function refuseInput(id, text) {
    refusedInput = { id, text };
    emitStatus();
  }

  async function resendSigned(entry) {
    entry.retry = false;
    const replanned = await replanAfterAssumption(entry.batch, entry.ops, entry.expected, entry);
    if (!replanned.error) {
      // A rebased draft compares its base with this state before it is signed.
      await refreshCommitted?.().catch(() => null);
      setNotice('rebased', `↻ Resent ${summarizeBatchOps(entry.ops)} after a concurrent change`);
      return;
    }
    const index = signedBatches.indexOf(entry);
    const dropped = index >= 0 ? signedBatches.splice(index) : [entry];
    entry.retry = true;
    if (interruptAttempt(entry.batch, replanned.error, replanned.operationId)) {
      refuseSigned(dropped.slice(1));
      return;
    }
    refuseSigned(dropped, replanned.error?.message ?? replanned.error);
    onError?.(replanned.error, { operationId: replanned.operationId });
  }

  function operationSettled(receipt) {
    if (destroyed || settleSigned(receipt)) return;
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

  // Returns false for a receipt this controller does not retry, which then
  // takes the ordinary refusal path.
  function settleSigned(receipt) {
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
    } else if (receipt.status === 'rejected' && isAssumptionFailure(receipt.reason) &&
               entry.attempt < MAX_ASSUMPTION_RETRIES) {
      entry.retry = true;
      setNotice('rebased', '↻ Resending input after a concurrent change…');
    } else {
      refuseSigned(signedBatches.splice(index).slice(1));
      return false;
    }
    if (!signedBatches.length) replacedBases.clear();
    void runCommitLoop({ retriesOnly: true });
    return true;
  }

  const runCommitLoop = async ({ retriesOnly = false } = {}) => {
    if (destroyed) return;
    // A debounce or maximum-wait deadline can expire while the previous
    // batch is awaiting its receipt. Remember that deadline across the await.
    if (commitInFlight) {
      if (localDraft && !retriesOnly) localDraft.forceImmediate = true;
      return;
    }
    commitInFlight = true;
    try {
      while (!destroyed && !staleDraft &&
             !operationJournal?.status().unknown && !operationJournal?.status().unreadable) {
        const retry = readyRetry();
        if (retry) {
          committingBatch = { ...retry.batch, ops: retry.ops, status: 'committing' };
          emitStatus();
          try {
            await resendSigned(retry);
          } finally {
            committingBatch = null;
            plannedPreview = null;
          }
          lastPreviewSig = '';
          emitStatus();
          schedulePreview();
          pollRecovery();
          continue;
        }
        // Later input waits behind a refused attempt that has yet to be
        // planned again, so the process still receives it in typing order.
        if (inputHeld()) {
          if (localDraft && !retriesOnly) localDraft.forceImmediate = true;
          break;
        }
        if (!(suspendedBatch ? retrySuspended : localDraft?.ops.length && (!retriesOnly || localDraft.forceImmediate))) break;
        clearDebounceTimers();
        if (suspendedBatch) {
          committingBatch = suspendedBatch;
          suspendedBatch = null;
          retrySuspended = false;
        } else {
          // A staged draft can be minutes old. Order its fact at submission,
          // so an intervening edit is checked against the original heads.
          if (staged) localDraft.authorTimeMs = lastAuthorTimeMs = Math.max(now(), lastAuthorTimeMs + 1);
          committingBatch = { ...localDraft, status: 'committing' };
          localDraft = null;
        }
        emitStatus();
        broadcastCurrentState({ immediate: true });
        try {
          await commitBatchWithFallback(committingBatch);
        } finally {
          committingBatch = null;
          plannedPreview = null;
        }
        lastPreviewSig = '';
        emitStatus();
        schedulePreview();
        pollRecovery();
        // If new input arrived during commit, respect its debounce unless already marked barrier
        if (suspendedBatch || localDraft && !localDraft.forceImmediate) break;
      }
    } finally {
      commitInFlight = false;
      emitStatus();
      resolveWaiters();
      if (!destroyed && readyRetry() && !staleDraft) queueMicrotask(() => void runCommitLoop({ retriesOnly: true }));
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
      debounceTimer = null;
      if (!destroyed && localDraft) void runCommitLoop();
    }, debounceMs);
    if (!maxWaitTimer) {
      const remaining = Math.max(0, maxWaitMs - (now() - localDraft.createdAtMs));
      maxWaitTimer = setTimeout(() => {
        maxWaitTimer = null;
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
        remotePruneTimer = null;
      }
    };

    void (async () => {
      try {
        for await (const sig of signals.subscribe({ topics: [signalTopic], signal: signalAc.signal })) {
          if (destroyed) break;
          const msg = sig?.payload;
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
            if (finishedBatches.size>1024) finishedBatches.delete(finishedBatches.keys().next().value);
          }
          if (!remotePruneTimer) {
            remotePruneTimer = setInterval(prune, Math.max(1000, Math.min(2500, Math.floor(remoteTtlMs / 3))));
            remotePruneTimer.unref?.();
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
              remoteBatches.set(key, { ...prev, ...msg, ops: prev?.ops ?? [], receivedAt: now() });
            }
          } else if (Array.isArray(msg.ops) && msg.ops.length > 0) {
            remoteBatches.set(key, { ...msg, conflict: false, receivedAt: now() });
          } else {
            remoteBatches.delete(key);
          }
          lastPreviewSig = '';
          schedulePreview();
          emitStatus();
        }
      } catch {}
    })();
  }

  function pollRecovery() {
    if (destroyed || !operationJournal) return;
    clearTimeout(recoveryTimer);
    void operationJournal.recover().catch(error => onError?.(error)).finally(() => {
      if (destroyed) return;
      emitStatus();
      // Pending input, and settled input the log may still revise until it is final
      const journal = operationJournal.status();
      if (journal.pending || journal.watching) recoveryTimer = setTimeout(pollRecovery, 1500);
    });
  }
  if (operationJournal) queueMicrotask(pollRecovery);

  return {
    /** Enqueue a user input op into the active replaceable provisional batch. */
    enqueue(rawOp) {
      if (destroyed || staleDraft) return;
      if (mode === 'shared' && !canWrite()) return;
      const t = now();
      const committed = getCommittedProc?.();
      const op = { ...rawOp, id: rawOp.id ?? makeId(), createdAtMs: rawOp.createdAtMs ?? t };
      if (op.deferPreview && (!op.predicted || op.barrier || op.flushVfs || committingBatch ||
          !/^[\x20-\x7f]+$/u.test(op.data))) delete op.deferPreview;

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
          ...(staged ? { expectedReads: getDraftReads(), paths: draftPaths(committed) } : {}),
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
      schedulePreview({ immediate: hitBarrier || !op.predicted });
      if (localDraft) broadcastCurrentState({ immediate: hitBarrier });
      emitStatus();
      if (!hitBarrier) scheduleCommitTimers();
      else if (!prepareOperation) void runCommitLoop();
    },

    /** Update and broadcast a live ephemeral drag overlay (e.g. canvas pen/line/rect ghost). */
    setDraftOverlay(overlay) {
      if (destroyed) return;
      const had = localDraftOverlay !== null;
      localDraftOverlay = overlay ?? null;
      if (overlay || had) {
        broadcastCurrentState({ immediate: overlay === null, release: overlay === null });
      }
    },

    // A drive refresh alone can invalidate a target. Avoid replaying an
    // unchanged preview whenever some other process advances.
    checkDraft(proc) {
      if (!destroyed && staged && localDraft && !staleDraft && (!canWrite() || draftMoved(localDraft, proc))) {
        interruptDraft(localDraft, proc);
      }
    },

    /** Notify the controller that the authoritative committed `proc` state updated. */
    onCommittedProc(proc) {
      if (destroyed || !proc) return;
      if (!staleDraft && echoOnly(localDraft) &&
          (!sameProcBasis(localDraft.baseBasis, procBasis(proc)) || mode === 'shared' && !canWrite())) {
        interruptDraft(localDraft, proc);
        return;
      }
      if (staged && localDraft && !staleDraft && (!canWrite() || draftMoved(localDraft, proc))) {
        interruptDraft(localDraft, proc);
        return;
      }
      if (proc.step > committingBatch?.baseStep) releasePeerWait?.();
      for (const [key, remote] of remoteBatches.entries()) {
        if (remote.status === 'committed' && reachedPreview(proc, remote)) {
          remoteBatches.delete(key);
        } else if (Number(proc.step ?? 0) > Number(remote.baseStep ?? 0) && now() - remote.receivedAt > 2_500) {
          remoteBatches.delete(key);
        }
      }
      // Retry deferred ops once transient blocker (e.g. `httpRequest`) clears!
      if (deferredOps.length > 0 && !proc.httpRequest && proc.status !== 'exited' && proc.status !== 'killed') {
        const retry = deferredOps.splice(0, deferredOps.length);
        for (const [i,op] of retry.entries()) this.enqueue({ ...op, barrier: i===retry.length-1 });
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

    /** Discard only the unsigned draft. An in-flight fact cannot be cancelled here. */
    discardDraft() {
      if (!localDraft && !suspendedBatch) return false;
      for (const draft of [localDraft, suspendedBatch]) {
        if (draft) sendSignalNow({ batchId: draft.batchId, rev: draft.rev + 1, status: 'dropped', ops: [] });
      }
      localDraft = null;
      suspendedBatch = null;
      retrySuspended = false;
      staleDraft = false;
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
          onError?.(error);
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
        deferredCount: deferredOps.length,
        pendingReceipts: operationJournal?.status().pending ?? 0,
        // Signed input the session refused against its own order, waiting to be planned again
        heldInputs: signedBatches.filter(entry => entry.retry || entry.held).length,
        staleDraft,
        refusedInput: refusedInput ? { ...refusedInput } : null,
        remoteCount: remoteBatches.size,
      };
    },

    destroy() {
      if (destroyed) return;
      destroyed = true;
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
}

createProvisionalProcController.supportsLocalStaging = true;
