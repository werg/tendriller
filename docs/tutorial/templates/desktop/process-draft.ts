// What somebody does to the process of a window, and the process as it will be once everybody's open input is
// written. Chronolog's drafts say when input goes out and who sees it, and Chronolog OS (`process-input`) what it
// says to the process. Here is what the window shows of both.
import { actUpdates, openProcessInput, writtenAtOnce, type InputApp, type ProcessAct, type RefusedInput } from '@chronolog/wasm-os/process-input';
import { isCookedLineTty } from '@chronolog/wasm-os/proc-interactions';
import type { CommandUpdate, ProcRecord } from '@chronolog/wasm-os/shapes';
import { friendlyError, jobFailure } from './friendly-failures.ts';

export type { ProcessAct };

/** What a window says of itself in its title bar. Null: nothing. */
export type WindowStatus = Pick<InputStatus, 'text'> & Partial<Omit<InputStatus, 'phase'>> & { phase: string } | null;

/** What the title bar and the window's own row say of the input. */
export interface InputStatus {
  phase: 'idle' | 'provisional' | 'queued' | 'conflict';
  text: string;
  /** A line that waits here for Enter. */
  heldLine: boolean;
  /** Held here until somebody chooses Done. */
  staged: boolean;
  canFlushNow: boolean;
  /** What the process did not take, for whoever wants to copy it. */
  refused: RefusedInput | null;
  /** Something can be taken back. */
  hasDraft: boolean;
}

/** The session, as far as drafts go. */
export interface DraftSession extends InputApp {
  readonly drafts: {
    list(): Promise<readonly { readonly mine: boolean; readonly outcome: string; readonly updates: readonly { readonly topic: string }[] }[]>;
    query(topic: string, input?: unknown): Promise<unknown>;
    onChange(listener: () => void): () => void;
  };
}

export interface ShownProcess {
  /** Some of it isn't written yet. */
  open: boolean;
  /** Everything done here so far is in it. */
  newest: boolean;
}

type Write = Parameters<NonNullable<Parameters<typeof openProcessInput>[0]['onWritten']>>[0];

export interface ProcessDraftOptions {
  pid: string;
  topic: string;
  /** Null for a private window: nobody else sees its input. */
  session: DraftSession | null;
  /** Writes to a private window's process. */
  writeLocal: (updates: readonly CommandUpdate[]) => Promise<unknown>;
  /** Input stays here until `flush`, with a preview of what it will do. */
  staged: boolean;
  /** Runs `updates` here without writing them, and answers the process after them or why it is refused. */
  preview: (updates: readonly CommandUpdate[]) => Promise<{ proc: ProcRecord | null; code: string | null }>;
  /** The process as the log has it. */
  procOf: () => ProcRecord | null | undefined;
  /** Plain text may land though somebody else typed meanwhile. */
  together?: (proc: ProcRecord | null | undefined) => boolean;
  onShown: (proc: ProcRecord, about: ShownProcess) => unknown;
  onStatus: (status: InputStatus) => unknown;
  onWritten?: (write: Write) => unknown;
  onError?: (error: unknown) => unknown;
}

const wordsFor = (code: string): string => { const plain = friendlyError(code); return plain ? `${plain.title} ${plain.next}` : code; };
const textOf = (acts: readonly ProcessAct[]): string => acts.map(act => act.kind === 'text' ? act.data : '').join('');

export function processDraft({
  pid, topic, session, writeLocal, staged, preview, procOf, together = () => false, onShown, onStatus, onWritten = () => {}, onError = () => {},
}: ProcessDraftOptions) {
  let shown: ProcRecord | null = null;
  let closed = false;
  let acted = 0;
  let previewCode: string | null = null;
  let sized: Extract<ProcessAct, { kind: 'resize' }> | null = null;
  const writing = new Set<Promise<unknown>>();
  const waiters = new Set<() => void>();
  const current = () => shown ?? procOf();

  const input = openProcessInput({
    app: session ?? writtenAtOnce(async updates => { await writeLocal(updates); return []; }),
    pid, topic,
    proc: () => procOf() ?? null,
    shown: () => current() ?? null,
    together: () => together(current()),
    onChange: changed,
    onWritten(write) {
      const done = write.materialized().then(({ outcome, rejectionCode }) => {
        if (outcome === 'rejected') throw jobFailure(rejectionCode ?? 'proc:refused');
      });
      writing.add(done);
      void done.catch(() => {}).finally(() => { writing.delete(done); changed(); });
      onWritten(write);
    },
  });

  /** A line, or a passphrase, that waits here for Enter. */
  function heldLine(): string | null {
    const [act, more] = input.open;
    const tty = current()?.tty;
    if (staged || act?.kind !== 'text' || more !== undefined || !tty) return null;
    return (isCookedLineTty(tty) && tty.blockingStdin !== false) || (tty.raw !== true && tty.echo === false) ? act.data : null;
  }

  function status(): InputStatus {
    const { refused, waiting, open } = input;
    const line = heldLine() !== null;
    const say = (phase: InputStatus['phase'], text: string, canFlushNow = false): InputStatus =>
      ({ phase, text, heldLine: line, staged: staged && open.length > 0, canFlushNow, refused, hasDraft: open.length > 0 || waiting !== null });
    if (refused !== null) return say('conflict', wordsFor(refused.code));
    if (waiting !== null) return say('queued', `${waiting.left.toLocaleString()} characters wait until the program reads them`);
    if (staged && open.length > 0) return previewCode === null ? say('provisional', 'Only you see this until you choose Done', true) : say('conflict', wordsFor(previewCode));
    if (line && isCookedLineTty(current()?.tty)) return say('provisional', 'Not sent yet');
    return say('idle', '');
  }

  function changed() {
    for (const wake of [...waiters]) wake();
    if (closed) return;
    onStatus(status());
    // A line that waits here changes nothing that others see
    if (heldLine() === null) look();
  }

  // The newest look wins. One that runs while more happens is followed by another
  let looking = false, again = false;
  function look() {
    again = true;
    if (looking || closed) return;
    looking = true;
    void (async () => {
      while (again && !closed) {
        again = false;
        await read().catch(onError);
      }
    })().finally(() => { looking = false; });
  }
  async function read() {
    const at = acted;
    const acts = staged ? input.open : [];
    if (acts.length > 0) {
      const { proc, code } = await preview(actUpdates(pid, acts, topic));
      if (closed || input.open.length === 0) return;
      if (code !== previewCode) { previewCode = code; onStatus(status()); }
      if (proc) show(proc, { open: true, newest: at === acted });
      return;
    }
    previewCode = null;
    if (session !== null) {
      const drafts = (await session.drafts.list()).filter(({ updates }) => updates.some(update => update.topic === topic));
      if (drafts.length > 0 || shown !== null) {
        const proc = await session.drafts.query(topic, { query: 'get', arguments: { pid, history: 'refs' } }) as ProcRecord | null;
        if (proc && !closed) show(proc, { open: drafts.length > 0, newest: at === acted });
        return;
      }
    }
    const proc = procOf();
    if (proc) show(proc, { open: false, newest: at === acted && input.open.length === 0 });
  }
  function show(proc: ProcRecord, about: ShownProcess) {
    shown = proc;
    onShown(proc, about);
    // Without drafts the page's own copy of the process is what counts, once it has caught up
    const own = procOf();
    if (!about.open && own && (own.incarnation !== proc.incarnation || (own.step ?? 0) >= (proc.step ?? 0))) shown = null;
  }

  const stop = session?.drafts.onChange(look);

  /** Everything done so far is in the log, or it says why it isn't. */
  async function settled(): Promise<void> {
    for (;;) {
      if (input.refused !== null) throw jobFailure(input.refused.code);
      if (writing.size > 0) { await Promise.all([...writing]); continue; }
      if (input.waiting !== null) throw new Error('The program has not read all of the text yet.');
      // What only waits here (a line for Enter, input held for Done) stays
      if (!input.busy || !input.sending && (staged || heldLine() !== null)) return;
      await new Promise<void>(resolve => { const wake = () => { waiters.delete(wake); resolve(); }; waiters.add(wake); });
    }
  }

  return {
    /** `now`: it is finished. `whole`: half of it means nothing, like a shape that is still being dragged. */
    act(act: ProcessAct, { now = false, whole = false }: { now?: boolean; whole?: boolean } = {}) {
      acted++;
      if (act.kind === 'resize') sized = act;
      input.act(act, { now, hold: staged && !now, whole });
    },
    /** What is done here and not written yet. */
    get open() { return input.open; },
    get refused() { return input.refused; },
    /** The size asked for that has not reached the process yet. */
    get resizing() { return input.busy ? sized : null; },
    /** Text typed here is on its way. */
    get typing() { return writing.size > 0 || input.busy && textOf(input.open) !== ''; },
    get shown() { return current() ?? null; },
    heldLine,
    settled,
    /**
     * Finishes what is open. A line that waits for Enter stays: half a command is nobody's wish. Input held until Done
     * goes only where the person says it is `done`.
     */
    async flush({ done = false, requireSaved = false, background = false }: { done?: boolean; requireSaved?: boolean; background?: boolean } = {}) {
      if (heldLine() === null && (!staged || done)) input.finish();
      if (requireSaved) await settled();
      else if (!background) await settled().catch(onError);
    },
    discard() { const had = input.busy; input.discard(); return had; },
    /** Whoever saw that something was refused has seen it. */
    dismiss() { const had = input.refused !== null; if (had) input.seen(); return had; },
    /** The page has read the process again. */
    changed() { input.changed(); look(); },
    destroy() {
      if (closed) return;
      // What others see already is written. What only this window knew goes with it
      if (staged || heldLine() !== null) input.discard();
      else input.finish();
      closed = true;
      stop?.();
      for (const wake of [...waiters]) wake();
    },
  };
}
export type ProcessDraft = ReturnType<typeof processDraft>;

/**
 * A Ctrl-C ends the step that `stepper` is running here, of which nothing is left, so that the program gets the key at
 * once and not after the step. The stepper goes on when what `send` did is written.
 */
export function interrupting(draft: Pick<ProcessDraft, 'settled'>, stepper: { interrupt(send: () => Promise<unknown>): Promise<void> } | null, send: () => void): void {
  if (!stepper) return send();
  void stepper.interrupt(async () => {
    send();
    // What wasn't taken is said by the window's row
    await draft.settled().catch(() => {});
  });
}

/** The row of a window that holds input back, or whose input was refused: Done, Discard, and the text to copy. */
export function draftRow(body: HTMLElement, { onDone, onDiscard, onDismiss }: { onDone: () => unknown; onDiscard: () => unknown; onDismiss: () => unknown }) {
  const bar = document.createElement('div');
  bar.className = 'pane-row process-draft staged';
  bar.hidden = true;
  const label = document.createElement('span');
  label.setAttribute('role', 'status');
  const button = (text: string, run: () => unknown) => {
    const element = document.createElement('button');
    element.type = 'button';
    element.textContent = text;
    element.onclick = () => void run();
    return element;
  };
  const done = button('Done', onDone), discard = button('Discard', onDiscard);
  const review = button('Show my text', () => {
    text.hidden = !text.hidden;
    if (!text.hidden) text.select();
  });
  const dismiss = button('Dismiss', onDismiss);
  const text = document.createElement('textarea');
  text.readOnly = true;
  text.hidden = true;
  text.setAttribute('aria-label', 'Text that was not sent');
  bar.append(label, done, review, discard, dismiss, text);
  body.append(bar);
  return (st: InputStatus) => {
    const unsent = st.refused === null ? '' : textOf(st.refused.acts).replace(/[\x00-\x08\x0b-\x1f]/gu, c => '^' + String.fromCharCode(c.charCodeAt(0) + 64));
    const waits = st.phase === 'queued';
    bar.hidden = !st.staged && st.refused === null && !waits;
    label.textContent = st.text;
    done.hidden = !st.staged || st.refused !== null;
    done.disabled = !st.canFlushNow;
    discard.hidden = st.refused !== null || !st.staged && !waits;
    dismiss.hidden = st.refused === null;
    review.hidden = unsent === '';
    if (unsent === '') text.hidden = true;
    if (text.value !== unsent) text.value = unsent;
  };
}
