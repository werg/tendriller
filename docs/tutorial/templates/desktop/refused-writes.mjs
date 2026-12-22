// Every shared write the Desktop makes is followed until the log decides it, so a refused write
// never just vanishes. `materialized()` is this device's own fold, which can accept a write the
// page's service refuses later (its verdict then folds the write away: a fork's window opens and
// goes again). Following costs nothing on the normal path: nothing waits on the verdict, a
// listener only notes it when it comes.
//
//   followRefusals(session, { onRefused, explain })  the session, with each write it returns followed
//   describeWrite(submission)                        what a person calls the write ("Fork “pi”")
//   refusalWords(code, explain)                      { title, next, code } for a refusal code
//   refusalLog({ limit })                            the refusals this tab saw, newest first
//   alreadyTold(error)                               whether this tab told the refusal `error` came from

import { isProcessTreeTopic } from '@chronolog/wasm-os/jobs';
import { backgroundWrite } from './machine-timeline.mjs';

// The page service's own codes for a write it refuses for good (Chronolog's log service), which
// the OS words (friendly-failures.mjs) do not cover.
const SERVICE_REFUSALS = Object.freeze({
  UNAUTHORIZED: ['This page did not let you make that change.', 'Ask an administrator of this page for access, then try again.'],
  late: ['This change reached the page too late to count.', 'It was made while offline for too long. Make it again.'],
  quota: ['Too many changes this minute.', 'Wait a moment and try again.'],
});

/**
 * Plain words for refusal `code`: the OS's (`explain`, friendlyError), the service's, or a plain fallback.
 * @param {unknown} code
 * @param {(code: string) => { title: string, next?: string } | null | undefined} [explain]
 */
export function refusalWords(code, explain = () => null) {
  const text = String(code ?? 'refused');
  const os = explain(text);
  if (os) return { title: os.title, next: os.next ?? '', code: text };
  const service = /** @type {Readonly<Record<string, string[]>>} */ (SERVICE_REFUSALS)[text];
  if (service) return { title: service[0], next: service[1], code: text };
  return { title: 'The page refused this change.', next: 'Nothing of it was applied.', code: text };
}

/** A write's update, named directly or by a routed command. @typedef {{ topic?: string, command?: string, arguments?: Args, input?: { command?: string, arguments?: Args } }} Update */
/** @typedef {{ id?: string, client?: string, join?: boolean, title?: string, pid?: string, signal?: string, immediate?: boolean }} Args */
/** @typedef {{ updates?: readonly Update[], operationId?: string }} Submission */

const argsOf = (/** @type {Update | undefined} */ update) => update?.input?.arguments ?? update?.arguments ?? {};
const commandOf = (/** @type {Update | undefined} */ update) => update?.command ?? update?.input?.command ?? '';

/** What a person calls `submission`'s write: its window's title when it opens one, else its commands. */
export function describeWrite(/** @type {Submission | null | undefined} */ submission) {
  const updates = submission?.updates ?? [];
  // A routed command (`session.command`) names no topic
  const is = (/** @type {Update} */ u, /** @type {string} */ topic, /** @type {string} */ name) => (u?.topic === undefined || u.topic === topic) && commandOf(u) === name;
  const open = updates.find(u => is(u, 'wm', 'openWindow'));
  const seat = updates.find(u => is(u, 'wm', 'setSeat'));
  if (seat) return argsOf(seat).join === false ? 'Stop playing' : argsOf(seat).join ? 'Join the game' : 'Get ready';
  const fork = updates.find(u => isProcessTreeTopic(u.topic ?? '') && commandOf(u) === 'fork');
  const title = argsOf(open).title;
  if (fork) return title ? `Fork “${title}”` : 'Fork';
  // The job's window update attaches a process to the already open terminal.
  if (open && updates.some(u => commandOf(u) === 'exec')) return 'Start program';
  if (title) return `Open “${title}”`;
  if (updates.length && updates.every(typedInput)) return 'Typed input';
  const end = updates.find(u => isProcessTreeTopic(u.topic ?? '') && commandOf(u) === 'signal');
  // Process Manager's End takes the process off the running index in the same fact
  if (end && updates.every(u => u === end || is(u, 'wm', 'processEnded'))) return `End ${argsOf(end).pid ?? 'a process'}`;
  // Plain words for the commands people cause; an unknown one is just "A change"
  const words = [...new Set(updates.map(u => COMMAND_WORDS[commandOf(u)]).filter(Boolean))];
  return words.length === 1 ? words[0] : 'A change';
}

/** @type {Record<string, string>} */
const COMMAND_WORDS = {
  closeWindow: 'Closing a window', processEnded: 'Ending a process', moveWindow: 'Moving a window', resizeWindow: 'Resizing a window',
  setDesktopMeta: 'Renaming the desktop', saveGui: 'An app edit', reportPreviewStatus: 'A preview update',
  kick: 'Removing a person', ban: 'Banning a person', unban: 'Unbanning a person', setRole: 'Changing a role',
};

// Writes reported where they were made, not here: background work (due wake-ups and a shared
// simulation's clock, which another device may have done first). Typed process input refused at
// once is told by its terminal, which never shows it (proc-operation.mjs); refused after the
// terminal showed it, it is kept here too, so it outlives the window's pill. The keys' signals
// (^C, ^\) are typed input too; ending a process (SIGTERM, SIGKILL) is not, and its refusal is
// always told here.
const PROCESS_INPUT = new Set(['interact', 'deliver', 'resize', 'step']);
const TERMINAL_SIGNALS = new Set(['SIGINT', 'SIGQUIT']);
const typedInput = (/** @type {Update} */ u) => isProcessTreeTopic(u?.topic ?? '') && (PROCESS_INPUT.has(commandOf(u)) ||
  commandOf(u) === 'signal' && TERMINAL_SIGNALS.has(argsOf(u).signal ?? '') && argsOf(u).immediate !== true);
const typedOnly = (/** @type {Submission | null | undefined} */ submission) => Boolean(submission?.updates?.length) && /** @type {readonly Update[]} */ (submission?.updates).every(typedInput);

/** @typedef {{ outcome?: string, rejectionCode?: string | null }} Verdict */
/** A write's handle. @typedef {{ id?: unknown, materialized?: () => Promise<Verdict>, finalized?: () => Promise<Verdict> }} Write */

// The writes followRefusals follows: each one's submission and the refusals its caller expects
/** @typedef {((code: string | null) => unknown) | null} Expected */
/** @type {WeakMap<object, { submission: Submission, expected: Expected }>} */
const followed = new WeakMap();
// Whether followRefusals tells `verdict`, the `materialized()` outcome of `submission`, as it comes:
// a refusal, unless background work (told where it was made), typed input (its terminal tells it)
// or a refusal the caller expected and handles itself
const tellsAtOnce = (/** @type {Submission} */ submission, /** @type {Verdict | null | undefined} */ verdict, /** @type {Expected} */ expected) => verdict?.outcome === 'rejected'
  && !backgroundWrite(submission) && !typedOnly(submission) && !expected?.(verdict.rejectionCode ?? null);

/**
 * Whether the person was told of the refusal `error` comes from, so the caller's own error report
 * stays quiet instead of telling it twice. `error` is a refused write's (proc-operation.mjs
 * writeRefusal: its `operation` and `verdict`); false for any other failure.
 */
export function alreadyTold(/** @type {unknown} */ error) {
  const refusal = /** @type {{ operation?: object, verdict?: Verdict } | null | undefined} */ (error);
  const write = refusal?.operation ? followed.get(refusal.operation) : undefined;
  return write !== undefined && tellsAtOnce(write.submission, refusal?.verdict, write.expected);
}

/** A refused write as the tray lists it. @typedef {{ id: unknown, label: string, late: boolean, title: string, next: string, code: string }} Refusal */
/** @typedef {Refusal & { atMs: number }} LoggedRefusal */

/**
 * `session` with every write it returns (`submit`, `command`, `write`) followed: a write
 * refused when this device folds it, or accepted here and refused later by the page's service,
 * calls `onRefused({ id, label, code, title, next, late })` once. `late` is true when this
 * device had shown the write. A caller that handles some refusals itself (it tries something
 * else) says which, `submit(submission, { expected: code => … })`, and those are not told. Reads
 * and everything else pass through.
 * @template {object} S
 * @param {S} session
 * @param {{ onRefused?: (refusal: Refusal) => unknown, explain?: Parameters<typeof refusalWords>[1] }} [options]
 * @returns {S}
 */
export function followRefusals(session, { onRefused, explain } = {}) {
  const report = (/** @type {Write} */ op, /** @type {Submission} */ submission, /** @type {Verdict | undefined} */ outcome, /** @type {boolean} */ late) => {
    if (outcome?.outcome !== 'rejected') return;
    onRefused?.({ id: op.id, label: describeWrite(submission), late, ...refusalWords(outcome.rejectionCode, explain) });
  };
  const follow = (/** @type {Write} */ op, /** @type {Submission} */ submission, /** @type {Expected} */ expected = null) => {
    if (!op || typeof op.materialized !== 'function' || backgroundWrite(submission)) return op;
    followed.set(op, { submission, expected });
    const materialized = /** @type {() => Promise<Verdict>} */ (op.materialized.bind(op));
    void Promise.resolve().then(materialized).then(done => {
      if (done?.outcome === 'rejected') return tellsAtOnce(submission, done, expected) ? report(op, submission, done, false) : undefined;
      // A provisional acceptance: the service's verdict may still refuse it (a listener, never a wait)
      if (typeof op.finalized === 'function') return op.finalized().then(final => report(op, submission, final, true));
    }).catch(() => {});
    return op;
  };
  const asSubmission = (/** @type {string} */ name, /** @type {Args} */ args, /** @type {object} */ options = {}) => ({ ...options, updates: [{ command: name, input: { command: name, arguments: args } }] });
  return new Proxy(session, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      if (property === 'submit') return async (/** @type {Submission} */ submission, /** @type {{ expected?: Expected }} */ { expected = null } = {}) => follow(await value.call(target, submission), submission, expected);
      if (property === 'command') return async (/** @type {string} */ name, /** @type {Args} */ args, /** @type {object} */ options) => follow(await value.call(target, name, args, options), asSubmission(name, args, options));
      if (property === 'write') return async (/** @type {string} */ topic, /** @type {string} */ name, /** @type {Args} */ args, /** @type {object} */ options) => follow(await value.call(target, topic, name, args, options),
        { ...options, updates: [{ topic, command: name, input: { command: name, arguments: args } }] });
      return value.bind(target);
    },
  });
}

/**
 * The refusals this tab saw, newest first, at most `limit`; `subscribe(fn)` hears each new one.
 * @param {{ limit?: number, now?: () => number }} [options]
 */
export function refusalLog({ limit = 20, now = () => Date.now() } = {}) {
  /** @type {LoggedRefusal[]} */
  const entries = [];
  /** @type {Set<(entry: LoggedRefusal | null) => unknown>} */
  const listeners = new Set();
  return {
    add(/** @type {Refusal} */ refusal) {
      entries.unshift({ ...refusal, atMs: now() });
      entries.length = Math.min(entries.length, limit);
      for (const fn of listeners) fn(entries[0]);
    },
    list: () => entries.slice(),
    /** Forget them (the tray's Clear): `subscribe` listeners hear `null`. */
    clear() {
      entries.length = 0;
      for (const fn of listeners) fn(null);
    },
    subscribe(/** @type {(entry: LoggedRefusal | null) => unknown} */ fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
}

/** What the tray button says for `n` refusals: its accessible name and its tooltip. */
export function refusalTrayLabel(/** @type {number} */ n) {
  const what = `${n} change${n === 1 ? '' : 's'} refused`;
  return { label: `${what}: show which and why`, title: `${what} by this page, so not applied anywhere. Click to see which and why.` };
}

/**
 * Shows each refusal as it comes (`toast`, the Desktop's notice) and keeps it in the tray:
 * `button` (hidden until the first refusal) counts them in `count` and says what it counts, and
 * `list` names each with its reason, so a write refused while its window was off screen or after it
 * closed still leaves a trace. `clear` (a button in the list's popover) empties it.
 * @param {object} options
 * @param {Pick<ReturnType<typeof refusalLog>, 'list' | 'subscribe'> & Partial<Pick<ReturnType<typeof refusalLog>, 'clear'>>} options.log
 * @param {HTMLButtonElement} options.button
 * @param {HTMLElement | null} [options.count]
 * @param {HTMLElement} options.list
 * @param {typeof import('./desktop-design.mjs').toast} [options.toast]
 * @param {HTMLElement | null} [options.clear]
 * @param {Document} [options.doc]
 */
export function mountRefusals({ log, button, count, list, toast, clear = null, doc = globalThis.document }) {
  const item = (/** @type {LoggedRefusal} */ r) => {
    const li = doc.createElement('li');
    const what = doc.createElement('strong');
    what.textContent = r.label;
    const why = doc.createElement('span');
    why.textContent = `${r.title} ${r.next}`.trim();
    const code = doc.createElement('small');
    code.textContent = r.code;
    li.append(what, why, code);
    return li;
  };
  const render = () => {
    const entries = log.list();
    button.hidden = entries.length === 0;
    if (count) count.textContent = String(entries.length);
    const { label, title } = refusalTrayLabel(entries.length);
    button.title = title;
    button.setAttribute?.('aria-label', label);
    list.replaceChildren(...entries.map(item));
  };
  // Clearing empties the list: the popover the tray button opens (its popovertarget) closes with it
  if (clear) clear.onclick = () => {
    log.clear?.();
    const pop = /** @type {HTMLElement | null} */ (button.popoverTargetElement);
    if (pop?.matches(':popover-open')) pop.hidePopover();
  };
  render();
  return log.subscribe(r => {
    render();
    if (r) toast?.(`${r.label} was refused. ${r.title}`, { tone: 'danger', duration: 12_000 });
  });
}
