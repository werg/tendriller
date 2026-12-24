// SPDX-License-Identifier: MIT
/**
 * Deterministic Time-Travel Debugger ("rr for Wasm") over Chronolog `procs` continuations.
 *
 * Portable across browsers (Desktop UI scrubber), CLI, and MCP (no `node:*` import, and of Chronolog OS only the portable reader of output).
 *
 * Every Chronolog OS `procs` quantum records deterministic `(step, checkpointRoot, ramRoot,
 * stdout, stderr, fuelUsed, status, exitCode, httpRequest, driveOutput)` snapshots. This module:
 * - Builds an indexed step-by-step execution timeline with per-step stdout/stderr/VFS diffs,
 * - Provides `stepBack()`, `stepForward()`, `seek(step)`, and `findFirstFailure()`,
 * - Supports `patchAndReplay({ step, patchFiles, stdin })`: O(1) CoW-forks the process and VFS
 *   at step `k` on an isolated branch, applies a file patch or input override, and replays forward
 *   without touching the main log.
 */

import { followOutput } from '@chronolog/wasm-os/run-output';
import { refusalReason } from './sandbox-tools.mjs';

/** @import { DriveCommand, SandboxSession, SandboxUpdate } from './sandbox-tools-types.mjs' */
/**
 * A process record as a `procs` topic answers it, at one step.
 * @typedef {object} ProcSnapshot
 * @property {number} [step]
 * @property {string | null} [factId]
 * @property {string | null} [pid]
 * @property {unknown[]} [argv]
 * @property {string} [status]
 * @property {number | null} [exitCode]
 * @property {string | null} [waitReason]
 * @property {string | number} [fuelUsed]
 * @property {string | null} [checkpointRoot]
 * @property {{ checkpointRoot?: string | null } | null} [pendingContinuation]
 * @property {string | null} [ramRoot]
 * @property {{ id?: string, method?: string, url?: string } | null} [httpRequest]
 * @property {string} [stdout]
 * @property {string} [stderr]
 * @property {number} [stdoutBytes] the whole length, where `stdout` holds only the end of it
 * @property {number} [stderrBytes]
 * @property {readonly { topic?: string, commands?: readonly DriveCommand[] }[]} [applies]
 * @property {readonly string[]} [writtenPaths]
 */
/** @typedef {ReturnType<typeof buildProcExecutionTimeline>} ProcTimeline */
/** @typedef {ProcTimeline['frames'][number]} ProcFrame */
/** @typedef {{ path: string, text?: string }} ProcPatchFile */
/** @typedef {{ pid?: string | null, fromFrame: ProcFrame, patchFiles: readonly ProcPatchFile[], stdin: string | null, maxSteps: number }} ProcReplayRequest */
/**
 * Where the debugger stands in its timeline.
 * @typedef {object} ProcDebuggerState
 * @property {string | null} pid
 * @property {number} cursor
 * @property {number} totalSteps
 * @property {ProcFrame | null} frame
 * @property {boolean} canStepBack
 * @property {boolean} canStepForward
 * @property {ProcFrame[]} frames
 */

export const PROC_TIMELINE_FORMAT = 'chronolog-proc-timeline/v1';

/**
 * Normalize raw process snapshots (ordered by `step` ascending) into a deterministic
 * step-by-step debugger timeline with per-step stdout/stderr/VFS/HTTP deltas.
 * @param {readonly ProcSnapshot[]} [rawSnapshots]
 */
export function buildProcExecutionTimeline(rawSnapshots = []) {
  const sorted = [...rawSnapshots]
    .filter(s => s && typeof s === 'object')
    .sort((a, b) => Number(a.step ?? 0) - Number(b.step ?? 0));

  /** @type {ProcSnapshot[]} */
  const deduped = [];
  for (const snap of sorted) {
    const step = Number(snap.step ?? 0);
    if (deduped.length > 0 && deduped[deduped.length - 1].step === step) {
      deduped[deduped.length - 1] = snap;
    } else {
      deduped.push(snap);
    }
  }

  const frames = [];
  let /** @type {import('@chronolog/wasm-os/run-output').FollowedOutput | null} */ out = null;
  let /** @type {import('@chronolog/wasm-os/run-output').FollowedOutput | null} */ err = null;
  for (let i = 0; i < deduped.length; i++) {
    const s = deduped[i];
    const stdout = String(s.stdout ?? '');
    const stderr = String(s.stderr ?? '');
    out = followOutput(out, s);
    err = followOutput(err, s, 'stderr');
    const stdoutDelta = out.added, stderrDelta = err.added;
    const driveCmds = Array.isArray(s.applies) ? s.applies.flatMap(a => Array.isArray(a?.commands) ? a.commands : []) : [];
    const writtenPaths = Array.isArray(s.writtenPaths)
      ? s.writtenPaths.filter(p => typeof p === 'string')
      : driveCmds.map(c => c?.arguments?.path).filter(p => typeof p === 'string');

    frames.push({
      index: i,
      step: Number(s.step ?? i),
      factId: s.factId ?? null,
      pid: s.pid ?? null,
      argv: Array.isArray(s.argv) ? [...s.argv] : [],
      status: String(s.status ?? 'unknown'),
      exitCode: s.exitCode ?? null,
      waitReason: s.waitReason ?? null,
      fuelUsed: String(s.fuelUsed ?? '0'),
      checkpointRoot: s.checkpointRoot ?? s.pendingContinuation?.checkpointRoot ?? null,
      ramRoot: s.ramRoot ?? null,
      httpRequest: s.httpRequest ? { id: s.httpRequest.id, method: s.httpRequest.method, url: s.httpRequest.url } : null,
      stdout,
      stderr,
      stdoutDelta,
      stderrDelta,
      ...(out.missing || err.missing ? { outputMissing: true } : {}),
      writtenPaths,
      failed: (typeof s.exitCode === 'number' && s.exitCode !== 0) || s.status === 'killed' || stderrDelta.length > 0,
    });
  }

  return {
    format: PROC_TIMELINE_FORMAT,
    pid: frames[0]?.pid ?? null,
    totalSteps: frames.length,
    frames,
  };
}

/**
 * Interactive time-travel process debugger controller.
 * Drives both Desktop's execution scrubber UI and MCP `page_proc_debug` tool calls.
 * @template [R=unknown]
 * @param {{ pid?: string | null, snapshots?: readonly ProcSnapshot[], onChange?: (state: ProcDebuggerState) => void, forkAndReplay?: ((request: ProcReplayRequest) => R | Promise<R>) | null }} [options]
 */
export function createProcDebugger({
  pid,
  snapshots = [],
  onChange = () => {},
  forkAndReplay = null,
} = {}) {
  let timeline = buildProcExecutionTimeline(snapshots);
  let cursor = Math.max(0, timeline.frames.length - 1);

  const emit = () => {
    try { onChange(state()); } catch {}
  };

  /** @returns {ProcDebuggerState} */
  const state = () => ({
    pid: pid ?? timeline.pid,
    cursor,
    totalSteps: timeline.frames.length,
    frame: timeline.frames[cursor] ?? null,
    canStepBack: cursor > 0,
    canStepForward: cursor < timeline.frames.length - 1,
    frames: timeline.frames,
  });

  return {
    state,

    /** @param {readonly ProcSnapshot[]} nextSnapshots */
    update(nextSnapshots) {
      const wasAtEnd = cursor >= Math.max(0, timeline.frames.length - 1);
      timeline = buildProcExecutionTimeline(nextSnapshots);
      if (wasAtEnd || cursor >= timeline.frames.length) {
        cursor = Math.max(0, timeline.frames.length - 1);
      }
      emit();
      return state();
    },

    /** @param {number} indexOrStep @param {{ byStep?: boolean }} [options] */
    seek(indexOrStep, { byStep = false } = {}) {
      if (timeline.frames.length === 0) return state();
      let idx = Number(indexOrStep);
      if (byStep) {
        const found = timeline.frames.findIndex(f => f.step === idx);
        if (found >= 0) idx = found;
      }
      cursor = Math.max(0, Math.min(timeline.frames.length - 1, Math.floor(idx)));
      emit();
      return state();
    },

    stepBack() {
      return this.seek(cursor - 1);
    },

    stepForward() {
      return this.seek(cursor + 1);
    },

    findFirstFailure() {
      const idx = timeline.frames.findIndex(f => f.failed);
      if (idx < 0) return null;
      this.seek(idx);
      return timeline.frames[idx];
    },

    /**
     * Rewind to the selected step `k`, CoW-fork the process + VFS on an isolated branch,
     * apply optional `patchFiles` / `stdin`, and replay forward without mutating the main log.
     * @param {{ index?: number, patchFiles?: readonly ProcPatchFile[], stdin?: string | null, maxSteps?: number }} [options]
     */
    async patchAndReplay({ index = cursor, patchFiles = [], stdin = null, maxSteps = 16 } = {}) {
      const frame = timeline.frames[Math.max(0, Math.min(timeline.frames.length - 1, index))] ?? null;
      if (!frame) throw Object.assign(new Error('No process frame selected to replay from.'), { code: 'proc_debug_no_frame' });
      if (typeof forkAndReplay !== 'function') {
        throw Object.assign(new Error('This debugger instance has no branch replay backend attached.'), { code: 'proc_debug_replay_unavailable' });
      }
      return forkAndReplay({
        pid: frame.pid ?? pid,
        fromFrame: frame,
        patchFiles,
        stdin,
        maxSteps,
      });
    },
  };
}

/**
 * Execute a deterministic branch replay from a historical process checkpoint frame:
 * opens an O(1) `session.branch()`, applies any VFS `patchFiles`, forks the process PID
 * into a replay PID, optionally delivers `stdin`, and steps up to `maxSteps` quanta. A refused fork
 * or input answers `{ ok: false, reason }`.
 * @param {SandboxSession} session
 * @param {{ domain?: string | null, procsTopic?: string, vfsTopic?: string, pid?: string | null, fromFrame?: Pick<ProcSnapshot, 'step' | 'checkpointRoot'> | null, patchFiles?: readonly ProcPatchFile[], stdin?: string | null, maxSteps?: number }} [options]
 */
export async function replayProcFromFrame(session, {
  domain = null,
  procsTopic = 'procs',
  vfsTopic = 'vfs',
  pid,
  fromFrame,
  patchFiles = [],
  stdin = null,
  maxSteps = 16,
} = {}) {
  const targetDomain = domain
    ?? session?.genesis?.domains?.find?.(d => d.isDefaultDomain)?.domain
    ?? session?.genesis?.domains?.[0]?.domain;
  if (typeof session?.branch !== 'function') {
    throw Object.assign(new Error('Branch replay requires a session supporting session.branch().'), { code: 'proc_debug_branch_unsupported' });
  }
  const started = Date.now();
  const branch = /** @type {Awaited<ReturnType<typeof session.branch>> & Required<Pick<import('./sandbox-tools-types.mjs').SandboxBranch, 'simulate'>>} a session's branch can simulate */ (
    await session.branch({ domain: targetDomain }));
  // A replayed program reads back what it wrote, as the first one did
  const run = async (/** @type {string} */ operationId, /** @type {SandboxUpdate} */ update) =>
    branch.submit({ operationId, updates: [update] });
  try {
    /** @type {SandboxUpdate[]} */
    const updates = [];
    for (const file of patchFiles) {
      if (!file?.path) continue;
      updates.push({
        topic: vfsTopic,
        command: 'writeFile',
        input: { command: 'writeFile', arguments: { path: file.path, text: String(file.text ?? '') } },
      });
    }
    const replayPid = `dbg-${String(pid || 'proc').slice(0, 24)}-${Date.now().toString(36)}`;
    updates.push({
      topic: procsTopic,
      command: 'fork',
      input: {
        command: 'fork',
        arguments: {
          pid,
          childPid: replayPid,
          ...(Number.isSafeInteger(fromFrame?.step) ? { fromStep: fromFrame?.step } : {}),
          ...(fromFrame?.checkpointRoot ? { fromCheckpointRoot: fromFrame.checkpointRoot } : {}),
        },
      },
    });
    const prep = await branch.submit({ operationId: `dbg.fork.${globalThis.crypto.randomUUID()}`, updates });
    if (!prep?.accepted) {
      return { ok: false, replayPid, reason: refusalReason(prep?.outcomes) ?? 'fork_refused', elapsedMs: Date.now() - started };
    }

    if (typeof stdin === 'string' && stdin.length > 0) {
      const delivered = await run(`dbg.stdin.${globalThis.crypto.randomUUID()}`, {
        topic: procsTopic,
        command: 'deliver',
        input: { command: 'deliver', arguments: { pid: replayPid, kind: 'stdin', data: stdin, step: true } },
      });
      if (!delivered?.accepted) {
        return { ok: false, replayPid, reason: refusalReason(delivered?.outcomes) ?? 'stdin_refused', elapsedMs: Date.now() - started };
      }
    }

    /** @type {ProcSnapshot[]} */
    const replayFrames = [];
    const readProc = async () => /** @type {ProcSnapshot | null} */ (await branch.query(procsTopic, { query: 'get', arguments: { pid: replayPid } }));
    let proc = await readProc();
    if (proc) replayFrames.push(proc);
    for (let i = 0; i < maxSteps && proc && proc.status === 'yielded'; i++) {
      const stepped = await run(`dbg.step.${i}.${globalThis.crypto.randomUUID()}`,
        { topic: procsTopic, command: 'step', input: { command: 'step', arguments: { pid: replayPid } } });
      if (!stepped?.accepted) break;
      proc = await readProc();
      if (proc) replayFrames.push(proc);
    }

    return {
      ok: true,
      replayPid,
      fromStep: fromFrame?.step ?? 0,
      finalStatus: proc?.status ?? 'unknown',
      exitCode: proc?.exitCode ?? null,
      stdout: String(proc?.stdout ?? ''),
      stderr: String(proc?.stderr ?? ''),
      timeline: buildProcExecutionTimeline(replayFrames),
      elapsedMs: Date.now() - started,
    };
  } finally {
    await branch.close?.();
  }
}
