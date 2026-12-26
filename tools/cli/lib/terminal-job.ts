import { processTreeTopic } from '../../../dist/kit/wasm-os/src/jobs.mjs';
import { localLineEdit } from '../../../dist/kit/helpers/predictive-echo.mjs';
import { editorExit } from '../../../docs/tutorial/templates/desktop/nano-exit.ts';
import { nativeGrid } from './terminal-grid.ts';
import { buildProcUpdates, compactProvisionalOps } from '../../../dist/kit/helpers/provisional-proc.mjs';
import type { ProvisionalOp } from '../../../dist/kit/helpers/provisional-proc.mjs';
import { topicWake } from './terminal-delivery.ts';
import { guestsOf } from '../../../dist/kit/helpers/local-sandbox.mjs';
import { followOutput, outputLength } from '../../../dist/kit/wasm-os/src/run-output.mjs';
import type { FollowedOutput } from '../../../dist/kit/wasm-os/src/run-output.mjs';
import { StringDecoder } from 'node:string_decoder';
import { processWake } from '../../../dist/kit/helpers/process-scheduler.mjs';
import { createSilenceWatch, silentWords } from '../../../dist/kit/helpers/silent-steps.mjs';
import { createTypedInput, isLongInput } from '../../../dist/kit/wasm-os/src/typed-input.mjs';
import { prepareProcessSubmission, procBasis, sameProcBasis, roomProcessPermissions, terminalJobUpdates } from '../../../dist/kit/helpers/proc-operation.mjs';
import type { JobWindow } from '../../../dist/kit/helpers/proc-operation.mjs';
import type { PageOwnerSession } from '@tendriller/core/native-owner';
import type { LogSubmission } from '@chronolog/peer-session';
import type { ProcRecord } from '../../../dist/kit/wasm-os/src/shapes.mjs';

/**
 * A Desktop's session, opened here or reached through the owner. Queries and receipts answer their reducers' own shapes.
 */
export interface TerminalSession {
  content?: PageOwnerSession['content'];
  caughtUp?(): Promise<unknown>;
  applicationId?: string;
  grants?: NonNullable<Parameters<typeof guestsOf>[0]['grants']>;
  scopeOperationId?: (id: string) => string;
  onChange?: (notify: (change: unknown) => void) => () => void;
  query(topic: string, input: Record<string, unknown>): Promise<unknown>;
  sync(): Promise<void>;
  submit: (spec: Parameters<PageOwnerSession['submit']>[0] & { domain?: string }) => ReturnType<PageOwnerSession['submit']>;
  readView: PageOwnerSession['readView'];
  operations: PageOwnerSession['operations'];
  interests?: PageOwnerSession['interests'];
  extensions: { call(name: string, args: unknown[]): Promise<unknown> };
  simulate(spec: Record<string, unknown>): Promise<unknown>;
}

/** A window of the Desktop's `wm` topic. */
export interface DesktopWindow {
  id: string;
  order: number;
  kind?: string;
  title?: string;
  pid: string;
  procTopic?: string;
  appName?: string;
}

/** A process as its tree's `get` and `tree` queries answer. */
export type Process = ProcRecord;

/** A foreground operation whose outcome is still to come. */
export interface PendingExit {
  operationId: string;
  done: Promise<unknown>;
  submission: { operationId: string };
  pid: string;
  win: DesktopWindow;
}

export interface JobOptions {
  session: TerminalSession;
  win: DesktopWindow;
  /** A new job's program; without it the window's job is rejoined. */
  argv?: string[] | null;
  cwd: string;
  input: NodeJS.ReadStream;
  out: NodeJS.WriteStream;
  signal?: AbortSignal;
  onReady?: () => void;
  onPending?: (request: PendingExit) => boolean;
  /** Steps in a row of which nothing shows before the program pauses. */
  silentSteps?: number;
}

const update = (topic: string, command: string, args: unknown) => ({ topic, command, input: { command, arguments: args } });
const bounds = (value: number | undefined, min: number, fallback: number) => Math.min(512, Math.max(min, value || fallback));
const finished = (proc: Process) => ['exited', 'killed'].includes(proc.status);

// The remote process controls its display. Allow text, cursor movement,
// erasure and styling, never arbitrary host terminal control strings.
export function displayBytes(text: string): string {
  return text.replace(/\x1b\](?:[^\x07\x1b]*)(?:\x07|\x1b\\|$)|\x1b\([AB0]|\x1b\[[\d;]*t/gu, '')
    .replace(/\x1b\[(?:[0-9;]*[ABCDGHJKLMPSTXdfhlmrsu]|\?(?:1|7|12|25|47|1049|2004)[hl])|\x1b[78=>]|[\x00-\x07\x0b\x0c\x0e-\x1f\x7f-\x9f]/gu,
    token => token.length > 1 ? token : '');
}

function jobError(reason: string): Error {
  if (reason === 'proc:file_changed') return Error('The file changed while editing. Save refused. Reattach and compare the file before continuing.');
  return Error(['proc:state_moved', 'proc:input_moved', 'proc:prompt_changed'].includes(reason)
    ? 'The shared prompt changed. Reattach and check the new prompt before retrying. (' + reason + ')'
    : reason);
}

export async function commandJob(
  { session, win, argv, cwd, input, out, signal, onReady, onPending, silentSteps }: JobOptions,
): Promise<{ exitCode?: number; detached?: boolean; pending?: boolean }> {
  const pid = argv ? 'term-' + crypto.randomUUID().slice(0, 12) : win.pid;
  const procTopic = argv ? processTreeTopic(pid) : win.procTopic ?? processTreeTopic(pid);
  const leaveInterest = await session.interests?.join?.(procTopic);
  try {
    return await runCommandJob({ session, win, argv, cwd, input, out, signal, onReady, onPending, silentSteps, pid, procTopic });
  } finally {
    leaveInterest?.();
  }
}

async function runCommandJob(
  { session, win, argv, cwd, input, out, signal, onReady, onPending, silentSteps, pid, procTopic }: JobOptions & { pid: string; procTopic: string },
): Promise<{ exitCode?: number; detached?: boolean; pending?: boolean }> {
  const get = () => session.query(procTopic, { query: 'get', arguments: { pid } }) as Promise<Process | null>;
  const size = () => ({ cols: bounds(out.columns, 20, 80), rows: bounds(out.rows, 5, 24) });
  let previous = '', speculative = false;
  let projection: ReturnType<typeof procBasis> | null | undefined;
  let grid: Awaited<ReturnType<typeof nativeGrid>> | undefined;
  // The record holds all of a long output, then only its end: `follow` answers all that was read here
  let seen: FollowedOutput | null = null;
  let gridText = '';
  function follow(next: Process | null | undefined): string {
    seen = followOutput(seen, next);
    previous = previous.slice(seen.dropped);
    gridText = gridText.slice(seen.dropped);
    return seen.text;
  }
  function paint(text: string): void {
    if (text === previous) return;
    const append = text.startsWith(previous);
    if (speculative && !append) out.write('\x1b[2J\x1b[H');
    out.write(displayBytes(append ? text.slice(previous.length) : text));
    previous = text;
  }
  async function prepare(updates: readonly object[], anchor: Process | undefined, guardInput = false) {
    signal?.throwIfAborted();
    try {
      return await prepareProcessSubmission({
        // Built by the kit's helpers or `update`.
        updates: updates as Parameters<typeof prepareProcessSubmission>[0]['updates'],
        pid,
        topic: procTopic,
        proc: anchor as Process,
        guardInput,
        operationId: 'term.' + crypto.randomUUID(),
        simulate: ((spec: Record<string, unknown>) => session.simulate({ ...spec, domain: 'os' })) as NonNullable<Parameters<typeof prepareProcessSubmission>[0]['simulate']>,
      });
    } catch (error: unknown) {
      const { outcome, message } = error as Error & { outcome?: string };
      if (outcome === 'rejected') throw jobError(message);
      throw error;
    }
  }
  async function send(updates: readonly object[], preview = false, anchor?: Process) {
    signal?.throwIfAborted();
    let spec: { operationId?: string; updates: readonly object[] };
    let frame: string | undefined;
    if (preview) {
      const { submission, preview: next, displayable } = await prepare(updates, anchor ?? (proc as Process), Boolean(anchor));
      spec = submission;
      projection = next && procBasis(next);
      if (displayable && (updates[0] as { command?: string }).command === 'deliver' && next?.checkpointRoot &&
          next.incarnation === proc?.incarnation && next.status === 'waiting' &&
          typeof next.stdout === 'string') {
        const { text, dropped } = followOutput(seen, next);
        if (!dropped && text.startsWith(previous)) frame = text;
      }
    } else {
      spec = { operationId: 'term.' + crypto.randomUUID(), updates };
    }
    signal?.throwIfAborted();
    if (frame && frame !== previous && !grid?.painted && !grid?.choosing) { paint(frame); speculative = true; }
    try {
      const op = await session.submit({
        ...spec,
        // The kit's updates.
        updates: spec.updates as LogSubmission['updates'],
        domain: 'os',
        attest: true,
      });
      const done = await op.materialized();
      if (done.outcome !== 'accepted') throw jobError(done.rejectionCode ?? 'Job refused.');
      return done;
    } catch (e: unknown) {
      throw Object.assign(e as Error, { operation: { operationId: spec.operationId } });
    }
  }
  if (argv) {
    const guests = typeof session.grants === 'function'
      ? guestsOf(session)
      : (await session.extensions.call('admission.state', []) as { guests?: ReturnType<typeof guestsOf> }).guests;
    const topic = 'os/desktop';
    await send(terminalJobUpdates({ topic, procTopic, pid, argv, cwd, tty: size(), permissions: roomProcessPermissions(guests), win: win as JobWindow, expectedPid: undefined }));
  }
  let proc = await get();
  if (!proc || !argv && finished(proc)) return { exitCode: 0 };
  if (!input.isTTY || !out.isTTY) throw Error('A running job requires an interactive terminal.');
  let queued: ProvisionalOp[] = [];
  let resized = false, detached = false, line = '';
  let basis: Process | undefined;
  grid = await nativeGrid(proc.argv?.[0] ?? argv?.[0] ?? win.appName ?? '', out, size, key => {
    if (!queued.length) beginDraft();
    enqueue(key);
  }, (action, name) => {
    const op = editorExit(proc, action, name);
    if (!op || queued.some(item => item.opKind !== 'stdin')) return false;
    if (!queued.length) beginDraft();
    queued.push(op);
    deadline = 0;
    changes.notify();
    return true;
  });
  let gridReady = false, deadline = 0, burst = 0, pendingEdit = false;
  async function renderGrid(): Promise<void> {
    if (!grid || !proc) return;
    gridReady = false;
    const text = follow(proc);
    const append = text.startsWith(gridText);
    const replay = grid.restore();
    if (replay) { out.write('\x1b[2J\x1b[H'); previous = ''; }
    paint(text);
    await grid.frame(displayBytes(append ? text.slice(gridText.length) : text), !append);
    gridText = text;
    gridReady = !finished(proc) && proc.status === 'waiting' && proc.waitReason === 'stdin';
    if (gridReady) grid.rendered();
    if (queued.length && deadline && !grid.predict(queued[0].data as string)) deadline = 0;
  }
  function beginDraft(): void {
    basis = proc as Process;
  }
  const samePrompt = () => proc && sameProcBasis(procBasis(basis as Process), procBasis(proc)) && proc.stdout === basis?.stdout && proc.tty?.echo && !proc.tty.raw &&
    proc.status === 'waiting' && proc.waitReason === 'stdin';
  const changes = topicWake(session, procTopic, signal);
  const decoder = new StringDecoder('utf8');
  const silence = createSilenceWatch({ limit: silentSteps });
  // A process takes only so much input at once. A long text goes in pieces, one after the other, and
  // so does what the process had no room for. What is typed meanwhile stays behind it.
  let piece: {
    update: { opKind: 'stdin'; data: string } | { opKind: 'signal'; signal: string };
    resolve: () => void;
    reject: (error: unknown) => void;
  } | null = null;
  let inputError: unknown;
  const waitingPiece = () => piece;
  const deliver = (update: NonNullable<typeof piece>['update']) => new Promise<void>((resolve, reject) => {
    piece = { update, resolve, reject };
    changes.notify();
  });
  const typed = createTypedInput({
    send: (data: string) => deliver({ opKind: 'stdin', data }),
    interrupt: () => deliver({ opKind: 'signal', signal: 'SIGINT' }),
    getProc: () => proc,
    onStop: (error: unknown) => { inputError = error; changes.notify(); },
  });
  function receive(data: string | Buffer): void {
    const text = typeof data === 'string' ? data : decoder.write(data);
    if (text.includes('\x1d')) {
      if (queued.at(-1)?.opKind === 'interaction') out.write('\r\nExit queued. Waiting for the preceding edit…\r\n');
      else detached = true;
    }
    else if (text && queued.at(-1)?.opKind !== 'interaction') {
      const offerChoice = grid?.choosing || (gridReady && (!queued.length || deadline));
      if (!offerChoice || !grid?.input(text)) enqueue(text);
    }
    if (detached) changes.notify();
  }
  function enqueue(text: string): void {
    if (silence.paused(pid) && /^[\r\n]+$/u.test(text)) { silence.goOn(pid); changes.notify(); return; }
    if (typed.busy) { typed.type(text); return; }
    const now = Date.now();
    if (grid && gridReady && !resized && (!queued.length || deadline) && grid.predict(text)) {
      if (!queued.length) { beginDraft(); burst = now; }
      // Short pauses combine edits. Continuous typists still publish
      // periodically, and any unpredicted key immediately ends the burst.
      deadline = Math.min(now + 160, burst + 800);
    } else deadline = 0;
    queued = compactProvisionalOps(queued, { opKind: 'stdin', data: text });
    changes.notify();
  }
  function resize(): void { grid?.reset(); resized = true; changes.notify(); }
  function detach(): void { detached = true; changes.notify(); }
  const raw = input.isRaw;
  input.setRawMode(true);
  input.on('data', receive).once('end', detach);
  out.on('resize', resize);
  signal?.addEventListener('abort', detach);
  input.resume();
  try {
    if (grid) await renderGrid();
    onReady?.();
    while (proc && !detached && !signal?.aborted) {
      if (grid && basis && queued.length && !sameProcBasis(procBasis(basis), procBasis(proc))) throw jobError('proc:state_moved');
      if (line && !samePrompt()) throw Error('The shared prompt changed. The unfinished line was not sent. Reattach to check the new prompt.');
      if (!line) {
        paint(follow(proc));
        speculative = false;
      }
      if (finished(proc)) return { exitCode: proc.exitCode ?? 1 };
      typed.changed();
      if (inputError) throw inputError;
      projection = undefined;
      const due = processWake(proc, Date.now());
      const paused = silence.paused(pid);
      const wake = due?.args && !silence.mayStep(pid, proc) ? null : due;
      if (silence.paused(pid) && !paused) {
        out.write(`\r\n${silentWords(silence.cost(pid))} Enter keeps it running, Ctrl-C stops it.\r\n`);
      }
      if (deadline > Date.now() && !resized && !wake?.args) {
        await changes.wait(deadline - Date.now());
        continue;
      }
      if (wake?.args || resized) gridReady = false;
      if (wake?.args) {
        await send([update(procTopic, 'step', wake.args)], true);
        silence.stepped(pid);
      }
      else if (waitingPiece()) {
        const { update: op, resolve, reject } = waitingPiece()!;
        piece = null;
        try {
          await send(buildProcUpdates(pid, [op], { topic: procTopic }), true);
          resolve();
        } catch (error: unknown) { reject(error); }
      }
      else if (resized && !line && !queued.length) {
        resized = false;
        await send([update(procTopic, 'resize', { pid, ...size(), step: true })], true);
      } else if (queued.length) {
        const ops = queued;
        if (ops.at(-1)?.opKind === 'interaction') {
          const { submission: prepared } = await prepare(buildProcUpdates(pid, ops, { topic: procTopic }), basis ?? proc);
          signal?.throwIfAborted();
          const operationId = prepared.operationId as string;
          const submission = { ...prepared, operationId, domain: 'os', attest: true };
          const done = Promise.resolve().then(async () => {
            const op = await session.submit(submission);
            const receipt = await op.materialized();
            if (receipt.outcome !== 'accepted') throw jobError(receipt.rejectionCode ?? 'Save refused.');
            const exit = await get();
            if (!exit || exit.incarnation !== proc?.incarnation || exit.status !== 'exited' || exit.exitCode !== 0)
              throw jobError('The operation returned without a clean exit. Inspect the terminal before continuing.');
            return exit;
          }).catch((error: unknown) => { throw Object.assign(error as object, { operation: { operationId } }); });
          if (onPending?.({ operationId, done, submission, pid, win }) === true) return { pending: true, exitCode: 0 };
          await done;
          return { exitCode: 0 };
        }
        const keys = ops[0].data as string;
        queued = [];
        // Only a blocking cooked line with echo enabled belongs to the local
        // editor. Forward raw apps, hidden input and control sequences intact.
        const edit = proc.status === 'waiting' && proc.waitReason === 'stdin' &&
          localLineEdit(proc.tty, keys, line.length);
        if (edit) {
          if (!line) beginDraft();
          if (edit.remove) {
            line = line.slice(0, -edit.remove);
            previous = previous.slice(0, -edit.remove);
            out.write('\b \b'.repeat(edit.remove));
          }
          line += edit.append;
          previous += edit.append;
          if (edit.append) out.write(edit.append);
          speculative = Boolean(line);
          continue;
        }
        if (line) ops[0].data = line + keys;
        pendingEdit = Boolean(grid && deadline);
        deadline = 0;
        gridReady = pendingEdit;
        const anchor = line || grid && basis ? basis : proc;
        basis = undefined;
        const updates = buildProcUpdates(pid, ops, { topic: procTopic });
        if (detached) break;
        line = '';
        const text = ops[0].data as string;
        if (isLongInput(text)) { typed.type(text); continue; }
        try { await send(updates, true, anchor); }
        catch (error: unknown) {
          if (!['proc:inbox_full', 'proc:http_pending'].includes((error as Error).message)) throw error;
          typed.type(text);
        }
      } else {
        await changes.wait(wake?.at ? Math.max(1, Math.min(500, wake.at - Date.now())) : 500);
        if (queued.length || (resized && !line)) continue;
        if (detached) break;
      }
      const next = await get();
      if (grid && next) {
        // Never answer a question opened by another participant.
        if (grid.choosing && !(projection
          ? sameProcBasis(projection, procBasis(next))
          : sameProcBasis(procBasis(proc), procBasis(next)))) grid.reset();
        if (pendingEdit && queued.length) {
          if (projection && !sameProcBasis(projection, procBasis(next))) throw jobError('proc:state_moved');
          basis = next;
        }
        if (grid.painted || pendingEdit || !gridReady || next.stdout !== proc.stdout || outputLength(next) !== outputLength(proc)) {
          proc = next;
          await renderGrid();
        }
      }
      pendingEdit = false;
      proc = next;
    }
    if (queued.at(-1)?.opKind === 'interaction') throw Error('Disconnected before the exit could be sent. Check the editor before continuing.');
    if (typed.busy) out.write('\r\nThe rest of the text was not sent.\r\n');
    return { detached: true };
  } finally {
    changes.close();
    typed.drop();
    if (grid?.restore()) out.write('\x1b[2J\x1b[H' + displayBytes(follow(proc)));
    grid?.dispose();
    if (speculative) paint(follow(proc));
    signal?.removeEventListener('abort', detach);
    input.off('data', receive).off('end', detach);
    out.off('resize', resize);
    input.pause();
    input.setRawMode(Boolean(raw));
    out.write('\x1b[0m\x1b[?25h\x1b[?1l\x1b[?2004l\x1b[?1049l');
  }
}
