import { processTreeTopic } from '@chronolog/wasm-os/jobs';
import { localLineEdit } from '../../../dist/kit/helpers/predictive-echo.mjs';
import { editorExit } from '../../../docs/tutorial/templates/desktop/nano-exit.ts';
import { nativeGrid } from './terminal-grid.ts';
import { actUpdates, openProcessInput } from '@chronolog/wasm-os/process-input';
import type { InputApp, ProcessAct } from '@chronolog/wasm-os/process-input';
import { topicWake } from './terminal-delivery.ts';
import { guestsOf } from '../../../dist/kit/helpers/local-sandbox.mjs';
import { followOutput, outputLength } from '@chronolog/wasm-os/run-output';
import type { FollowedOutput } from '@chronolog/wasm-os/run-output';
import { StringDecoder } from 'node:string_decoder';
import { processWake, writerWait } from '../../../dist/kit/helpers/process-scheduler.mjs';
import { createSilenceWatch, silentWords } from '../../../dist/kit/helpers/silent-steps.mjs';
import { roomProcessPermissions, terminalJobUpdates } from '../../../dist/kit/helpers/proc-operation.mjs';
import type { JobWindow } from '../../../dist/kit/helpers/proc-operation.mjs';
import { serveJob } from './os-network.ts';
import type { PageOwnerSession } from '@tendriller/core/native-owner';
import type { LogSubmission } from '@chronolog/peer-session';
import type { ProcRecord } from '@chronolog/wasm-os/shapes';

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
  submit: PageOwnerSession['submit'];
  draft: InputApp['draft'];
  readView: PageOwnerSession['readView'];
  operations: PageOwnerSession['operations'];
  interests?: PageOwnerSession['interests'];
  extensions: { call(name: string, args: unknown[]): Promise<unknown> };
}

/**
 * The account that what this session signs counts for, as a process's `waitsFor` names it, and the
 * names of the page's members.
 */
async function signingAccount(session: TerminalSession): Promise<{ account: string | null; nameOf: (account: string) => string }> {
  const call = (name: string) => Promise.resolve().then(() => session.extensions.call(name, [])).catch(() => null);
  const admission = await call('admission.state') as {
    principalId?: string; members?: readonly { principalId: string; accountId?: string | null; label?: string | null; self?: boolean }[];
  } | null;
  const own = admission?.members?.find(member => member.self);
  // A guest is no member: it writes under the account it signed in with
  const account = own ? own.accountId ?? own.principalId
    : ((await call('name.state')) as { account?: string | null } | null)?.account ?? admission?.principalId ?? null;
  return { account, nameOf: other => admission?.members?.find(member => member.accountId === other || member.principalId === other)?.label ?? 'another person' };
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
  return Error(['proc:state_moved', 'proc:stdinmoved', 'proc:prompt_changed'].includes(reason)
    ? 'The shared prompt changed. Reattach and check the new prompt before retrying. (' + reason + ')'
    : reason);
}

export async function commandJob(
  { session, win, argv, cwd, input, out, signal, onReady, onPending, silentSteps }: JobOptions,
): Promise<{ exitCode?: number; detached?: boolean; pending?: boolean }> {
  const pid = argv ? 'term-' + crypto.randomUUID().slice(0, 12) : win.pid;
  const procTopic = argv ? processTreeTopic(pid) : win.procTopic ?? processTreeTopic(pid);
  const leaveInterest = await session.interests?.join?.(procTopic);
  let network: Awaited<ReturnType<typeof serveJob>> | undefined;
  // What was started here gets its network from here, as far as the page's OS allows it
  const onStarted = argv ? async (proc: Process) => { network = await serveJob(session, { name: 'desktop', topic: procTopic, proc }); } : undefined;
  try {
    return await runCommandJob({ session, win, argv, cwd, input, out, signal, onReady, onPending, silentSteps, pid, procTopic, onStarted });
  } finally {
    network?.stop();
    if (network?.refused.size) out.write('Not allowed: ' + displayBytes([...network.refused].join(', ')) + '. The page\'s OS names the sites its programs may use: tendril os network\r\n');
    leaveInterest?.();
  }
}

async function runCommandJob(
  { session, win, argv, cwd, input: stdin, out, signal, onReady, onPending, silentSteps, pid, procTopic, onStarted }: JobOptions & { pid: string; procTopic: string; onStarted?: (proc: Process) => Promise<void> },
): Promise<{ exitCode?: number; detached?: boolean; pending?: boolean }> {
  /** The process as last read, by whoever read it. */
  let latest: Process | null = null;
  const get = async () => latest = await session.query(procTopic, { query: 'get', arguments: { pid } }) as Process | null;
  const size = () => ({ cols: bounds(out.columns, 20, 80), rows: bounds(out.rows, 5, 24) });
  let previous = '', speculative = false;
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
  /** A write that is no input of the person here: the job's start, and the steps that keep it going. */
  async function send(updates: readonly object[]) {
    signal?.throwIfAborted();
    const operationId = 'term.' + crypto.randomUUID();
    try {
      // The kit's updates.
      const op = await session.submit({ operationId, updates: updates as LogSubmission['updates'] });
      const done = await op.materialized();
      if (done.outcome !== 'accepted') throw jobError(done.rejectionCode ?? 'Job refused.');
    } catch (e: unknown) {
      throw Object.assign(e as Error, { operation: { operationId } });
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
  if (!stdin.isTTY || !out.isTTY) throw Error('A running job requires an interactive terminal.');
  await onStarted?.(proc);
  let resized = false, detached = false, line = '';
  /** A checked exit from the editor, with the edits that go before it. */
  let exit: ProcessAct[] | null = null;
  /** The process as it was when the line or the edit that isn't written yet began. */
  let began: Process | undefined;
  let inputError: unknown;
  const changes = topicWake(session, procTopic, signal);
  const writing = new Set<Promise<unknown>>(), mine = new Set<string>();
  let lastWrite: string | undefined;
  const refusedWrite = (reason: string) => Object.assign(jobError(reason), lastWrite && { operation: { operationId: lastWrite } });
  type Write = Awaited<ReturnType<ReturnType<InputApp['draft']>['end']>>;
  const followed = new WeakMap<Write, Write>();
  /** The write, with the process read again before its outcome is told: what there was no room for is judged by that. */
  function reading(write: Write): Write {
    let same = followed.get(write);
    if (!same) {
      let done: ReturnType<Write['materialized']> | undefined;
      same = {
        operationId: write.operationId,
        commandIds: write.commandIds,
        materialized: () => done ??= write.materialized().then(async outcome => { await get(); return outcome; }),
        finalized: () => write.finalized(),
      };
      followed.set(write, same);
    }
    return same;
  }
  const input = openProcessInput({
    // Drafts of the session; each that is ended here is waited for before the process is read again
    app: {
      draft(text) {
        const draft = session.draft(text);
        return {
          operationId: draft.operationId,
          ended: draft.ended.then(write => write && reading(write)),
          amend: next => draft.amend(next),
          drop: () => draft.drop(),
          end() {
            const written = draft.end().then(reading);
            const done = written.then(write => write.materialized());
            writing.add(done);
            void done.catch(() => {}).finally(() => writing.delete(done));
            return written;
          },
        };
      },
    },
    pid,
    topic: procTopic,
    proc: () => latest ?? undefined,
    onChange() {
      // Typing on forgets a refusal, so it is taken here at once
      if (input.refused) inputError ??= refusedWrite(input.refused.code);
      changes.notify();
    },
    onWritten(write) {
      lastWrite = write.operationId;
      for (const id of write.commandIds) mine.add(id);
    },
  });
  async function settled(): Promise<void> {
    while (writing.size) await Promise.allSettled([...writing]);
    await new Promise(resolve => setImmediate(resolve));
  }
  const openText = () => input.open.map(act => act.kind === 'text' ? act.data : '').join('');
  grid = await nativeGrid(proc.argv?.[0] ?? argv?.[0] ?? win.appName ?? '', out, size, key => enqueue(key), (action, name) => {
    const act = editorExit(proc, action, name);
    if (!act || exit || writing.size || input.open.some(open => open.kind !== 'text')) return false;
    if (input.open.length && began?.lastInput !== proc?.lastInput) return false;
    exit = [...input.open, act];
    input.discard();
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
    if (deadline && openText() && !grid.predict(openText())) flush();
  }
  async function advance(): Promise<void> {
    const next = await get();
    if (grid && next && proc) {
      // Never answer a question opened by another participant.
      if (grid.choosing && (next.incarnation !== proc.incarnation ||
        next.lastInput !== proc.lastInput && !mine.has(next.lastInput ?? ''))) grid.reset();
      if (grid.painted || pendingEdit || !gridReady || next.stdout !== proc.stdout || outputLength(next) !== outputLength(proc)) {
        proc = next;
        await renderGrid();
      }
    }
    pendingEdit = false;
    proc = next;
  }
  function flush(): void {
    deadline = 0;
    pendingEdit = Boolean(grid);
    input.finish();
  }
  const samePrompt = () => proc && began && proc.incarnation === began.incarnation && proc.lastInput === began.lastInput &&
    proc.stdout === began.stdout && proc.tty?.echo && !proc.tty.raw && proc.status === 'waiting' && proc.waitReason === 'stdin';
  const lineMoved = () => Error('The shared prompt changed. The unfinished line was not sent. Reattach to check the new prompt.');
  const decoder = new StringDecoder('utf8');
  const silence = createSilenceWatch({ limit: silentSteps });
  function receive(data: string | Buffer): void {
    const text = typeof data === 'string' ? data : decoder.write(data);
    if (text.includes('\x1d')) {
      if (exit) out.write('\r\nExit queued. Waiting for the preceding edit…\r\n');
      else detached = true;
    }
    else if (text && !exit) {
      const offerChoice = grid?.choosing || (gridReady && (!input.open.length || deadline));
      if (!offerChoice || !grid?.input(text)) enqueue(text);
    }
    if (detached) changes.notify();
  }
  function enqueue(text: string): void {
    if (inputError || !proc) return;
    if (silence.paused(pid) && /^[\r\n]+$/u.test(text)) { silence.goOn(pid); changes.notify(); return; }
    // Only a blocking cooked line with echo enabled belongs to the local
    // editor. Forward raw apps, hidden input and control sequences intact.
    const edit = !input.busy && proc.status === 'waiting' && proc.waitReason === 'stdin' &&
      localLineEdit(proc.tty, text, line.length);
    if (edit) {
      if (!line) began = proc;
      if (edit.remove) {
        line = line.slice(0, -edit.remove);
        previous = previous.slice(0, -edit.remove);
        out.write('\b \b'.repeat(edit.remove));
      }
      line += edit.append;
      previous += edit.append;
      if (edit.append) out.write(edit.append);
      speculative = Boolean(line);
      return;
    }
    if (line && !samePrompt()) { inputError = lineMoved(); changes.notify(); return; }
    const data = line + text;
    line = '';
    const now = Date.now();
    if (grid && gridReady && !resized && (!input.open.length || deadline) && grid.predict(text)) {
      if (!input.open.length) { began = proc; burst = now; }
      // Short pauses combine edits. Continuous typists still publish
      // periodically, and any unpredicted key immediately ends the burst.
      deadline = Math.min(now + 160, burst + 800);
      input.act({ kind: 'text', data });
    } else {
      deadline = 0;
      // What the terminal doesn't show stays here until Enter or a control key
      const hidden = proc.tty != null && !proc.tty.raw && proc.tty.echo === false;
      input.act({ kind: 'text', data }, { now: !hidden || /[\x00-\x08\x0a-\x1f]/u.test(data) });
    }
    changes.notify();
  }
  function resize(): void { grid?.reset(); resized = true; changes.notify(); }
  function detach(): void { detached = true; changes.notify(); }
  const raw = stdin.isRaw;
  const { account, nameOf } = await signingAccount(session);
  /** Whose device the person was last told the job waits for. */
  let told = '';
  stdin.setRawMode(true);
  stdin.on('data', receive).once('end', detach);
  out.on('resize', resize);
  signal?.addEventListener('abort', detach);
  stdin.resume();
  try {
    if (grid) await renderGrid();
    onReady?.();
    while (proc && !detached && !signal?.aborted) {
      if (inputError) throw inputError;
      // What was just written is shown from the process as it is after it, never from the one before
      if (writing.size) {
        await settled();
        if (inputError) throw inputError;
        await advance();
        continue;
      }
      if (line && !samePrompt()) throw lineMoved();
      if (!line) {
        paint(follow(proc));
        speculative = false;
      }
      if (finished(proc)) return { exitCode: proc.exitCode ?? 1 };
      input.changed();
      const due = processWake(proc, Date.now(), account);
      const waits = writerWait(proc, account, nameOf);
      // Said once, and again only for somebody else: without it the terminal looks stuck
      if (waits?.blocked && waits.text !== told) out.write('\r\n' + displayBytes(waits.text) + ' Ctrl-] detaches.\r\n');
      told = waits?.blocked ? waits.text : '';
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
        try {
          await send([update(procTopic, 'step', wake.args)]);
          silence.stepped(pid);
        } catch (error) {
          // Another device of this account sent the awaited step first
          if (!wake.awaited || !/proc:(input_pending|terminated)/u.test((error as Error).message)) throw error;
        }
      }
      // Never with text that waits here: it would take it along before its Enter
      else if (resized && !line && !input.open.length) {
        resized = false;
        input.act({ kind: 'resize', ...size() }, { now: true });
        await settled();
      } else if (exit) {
        const operationId = 'term.' + crypto.randomUUID();
        const submission = { operationId, updates: actUpdates(pid, exit, procTopic) as LogSubmission['updates'] };
        signal?.throwIfAborted();
        const done = Promise.resolve().then(async () => {
          const op = await session.submit(submission);
          const receipt = await op.materialized();
          if (receipt.outcome !== 'accepted') throw jobError(receipt.rejectionCode ?? 'Save refused.');
          const exited = await get();
          if (!exited || exited.incarnation !== proc?.incarnation || exited.status !== 'exited' || exited.exitCode !== 0)
            throw jobError('The operation returned without a clean exit. Inspect the terminal before continuing.');
          return exited;
        }).catch((error: unknown) => { throw Object.assign(error as object, { operation: { operationId } }); });
        if (onPending?.({ operationId, done, submission, pid, win }) === true) return { pending: true, exitCode: 0 };
        await done;
        return { exitCode: 0 };
      } else if (deadline) {
        flush();
        continue;
      } else {
        await changes.wait(wake?.at ? Math.max(1, Math.min(500, wake.at - Date.now())) : 500);
        if (writing.size || deadline || (resized && !line)) continue;
        if (detached) break;
      }
      await advance();
    }
    if (inputError) throw inputError;
    if (exit) throw Error('Disconnected before the exit could be sent. Check the editor before continuing.');
    if (input.busy && !input.open.length) out.write('\r\nThe rest of the text was not sent.\r\n');
    return { detached: true };
  } finally {
    changes.close();
    input.discard();
    if (grid?.restore()) out.write('\x1b[2J\x1b[H' + displayBytes(follow(proc)));
    grid?.dispose();
    if (speculative) paint(follow(proc));
    signal?.removeEventListener('abort', detach);
    stdin.off('data', receive).off('end', detach);
    out.off('resize', resize);
    stdin.pause();
    stdin.setRawMode(Boolean(raw));
    out.write('\x1b[0m\x1b[?25h\x1b[?1l\x1b[?2004l\x1b[?1049l');
  }
}
