// The Desktop's own words and place for refused writes: a toast as one comes and the tray, which
// keeps it until it is dismissed, over reloads and in every tab. What was refused comes from the
// page session (`session.refusedWrites`, @tendriller/core/page-session), the source of the notice
// other pages show; that notice stays quiet here.
//
//   followRefusals(session, { onRefused, onGone, explain })  the session; each refused write is told
//   describeWrite(submission)                        what a person calls the write ("Fork “pi”")
//   refusalWords(code, explain)                      { title, next, code } for a refusal code
//   refusalLog({ limit })                            the refusals the tray lists, newest first
//   alreadyTold(error)                               whether the Desktop tells the refusal `error` came from

import { isProcessTreeTopic } from '@chronolog/wasm-os/jobs';
import { backgroundWrite, refusalWords as pageWords, writtenText } from '@tendriller/core/refused-writes';

/**
 * Plain words for refusal `code`: the OS's (`explain`, friendlyError), else the page's
 * (@tendriller/core/refused-writes).
 * @param {unknown} code
 * @param {(code: string) => { title: string, next?: string } | null | undefined} [explain]
 */
export function refusalWords(code, explain = () => null) {
  const text = String(code ?? 'refused');
  const os = explain(text);
  if (os) return { title: os.title, next: os.next ?? '', code: text };
  const { title, next } = pageWords(text);
  return { title, next, code: text };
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
/** A write's handle. @typedef {{ operationId?: string, materialized?: () => Promise<Verdict> }} Write */

// The writes the Desktop made here: each one's submission and the refusals its caller expects
/** @typedef {((code: string | null) => unknown) | null} Expected */
/** @type {WeakMap<object, { submission: Submission, expected: Expected }>} */
const made = new WeakMap();
// Refused at once, a write is told by its caller, not here, when it is typed input (its terminal
// shows it) or the caller expected the refusal and handles it
const callersOwn = (/** @type {Submission} */ submission, /** @type {string | null} */ code, /** @type {Expected} */ expected) => typedOnly(submission) || Boolean(expected?.(code));

/**
 * Whether the Desktop tells the refusal `error` comes from, so the caller's own error report
 * stays quiet instead of telling it twice. `error` is a refused write's (proc-operation.mjs
 * writeRefusal: its `operation` and `verdict`); false for any other failure.
 */
export function alreadyTold(/** @type {unknown} */ error) {
  const refusal = /** @type {{ operation?: object, verdict?: Verdict } | null | undefined} */ (error);
  const write = refusal?.operation ? made.get(refusal.operation) : undefined;
  return write !== undefined && refusal?.verdict?.outcome === 'rejected' && !backgroundWrite(write.submission) &&
    !callersOwn(write.submission, refusal.verdict.rejectionCode ?? null, write.expected);
}

/**
 * A refused write as the tray lists it: `late` when this device had shown it, `again` when the same
 * change can go through now, `earlier` when it was refused before this page opened.
 * @typedef {{ id: string, label: string, late: boolean, title: string, next: string, code: string, text: string, again: boolean, earlier: boolean }} Refusal
 */

/**
 * `session`, its refused writes told here: `onRefused(refusal)` once for each, `onGone(id)` when one is over
 * (dismissed in another tab, sent again, or accepted after all). A caller that handles some refusals
 * itself (it tries something else) says which, `submit(submission, { expected: code => … })`, and
 * those are not told.
 * @template {object} S
 * @param {S} session
 * @param {{ onRefused?: (refusal: Refusal) => unknown, onGone?: (id: string) => unknown, explain?: Parameters<typeof refusalWords>[1] }} [options]
 * @returns {S}
 */
export function followRefusals(session, { onRefused, onGone, explain } = {}) {
  const { refusedWrites } = /** @type {import('@tendriller/core/page-session').PageSession} */ (/** @type {unknown} */ (session));
  /** Writes made here, by operation: what their callers expect. @type {Map<string, Expected>} */
  const expects = new Map();
  /** Writes on their way: a refusal may be listed before `submit` answers. @type {Set<Promise<unknown>>} */
  const sending = new Set();
  const follow = async (/** @type {Promise<Write>} */ sent, /** @type {Submission} */ submission, /** @type {Expected} */ expected = null) => {
    const settled = sent.then(op => {
      if (!op || typeof op.materialized !== 'function') return op;
      made.set(op, { submission, expected });
      if (typeof op.operationId === 'string') expects.set(op.operationId, expected);
      return op;
    });
    sending.add(settled);
    try { return await settled; } finally { sending.delete(settled); }
  };
  refusedWrites.tell({
    claims: id => sending.size > 0 || expects.has(id),
    async show(refusal, { earlier }) {
      await Promise.allSettled([...sending]);
      const { operationId: id, code, late, updates } = refusal;
      if (!late && callersOwn(/** @type {Submission} */ (refusal), code, expects.get(id) ?? null)) return refusedWrites.dismiss(id);
      return onRefused?.({ id, label: describeWrite(/** @type {Submission} */ (refusal)), late, earlier, ...refusalWords(code, explain),
        text: writtenText(refusal),
        // A process has moved on since: its input and steps mean something else now
        again: pageWords(code).again && !updates.some(u => isProcessTreeTopic(u.topic)) });
    },
    hide: id => onGone?.(id),
  });
  const asSubmission = (/** @type {string} */ name, /** @type {Args} */ args, /** @type {object} */ options = {}) => ({ ...options, updates: [{ command: name, input: { command: name, arguments: args } }] });
  return new Proxy(session, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof value !== 'function') return value;
      if (property === 'submit') return (/** @type {Submission} */ submission, /** @type {{ expected?: Expected }} */ { expected = null } = {}) => follow(value.call(target, submission), submission, expected);
      if (property === 'command') return (/** @type {string} */ name, /** @type {Args} */ args, /** @type {object} */ options) => follow(value.call(target, name, args, options), asSubmission(name, args, options));
      if (property === 'write') return (/** @type {string} */ topic, /** @type {string} */ name, /** @type {Args} */ args, /** @type {object} */ options) => follow(value.call(target, topic, name, args, options),
        { ...options, updates: [{ topic, command: name, input: { command: name, arguments: args } }] });
      return value.bind(target);
    },
  });
}

/**
 * The refusals the tray lists, newest first, at most `limit`; `subscribe(fn)` hears each new one,
 * and `null` when one went.
 * @param {{ limit?: number }} [options]
 */
export function refusalLog({ limit = 20 } = {}) {
  /** @type {Refusal[]} */
  let entries = [];
  /** @type {Set<(entry: Refusal | null) => unknown>} */
  const listeners = new Set();
  return {
    add(/** @type {Refusal} */ refusal) {
      entries = [refusal, ...entries].slice(0, limit);
      for (const fn of listeners) fn(refusal);
    },
    remove(/** @type {string} */ id) {
      entries = entries.filter(entry => entry.id !== id);
      for (const fn of listeners) fn(null);
    },
    list: () => entries.slice(),
    subscribe(/** @type {(entry: Refusal | null) => unknown} */ fn) { listeners.add(fn); return () => listeners.delete(fn); },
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
 * `list` names each with its reason and what to do with it, so a write refused while its window was
 * off screen or after it closed still leaves a trace. `clear` (a button in the list's popover)
 * dismisses them all.
 * @param {object} options
 * @param {Pick<ReturnType<typeof refusalLog>, 'list' | 'subscribe'>} options.log
 * @param {HTMLButtonElement} options.button
 * @param {HTMLElement | null} [options.count]
 * @param {HTMLElement} options.list
 * @param {(id: string) => unknown} options.dismiss
 * @param {(id: string) => unknown} options.sendAgain
 * @param {typeof import('./desktop-design.mjs').toast} [options.toast]
 * @param {HTMLElement | null} [options.clear]
 * @param {Document} [options.doc]
 */
export function mountRefusals({ log, button, count, list, dismiss, sendAgain, toast, clear = null, doc = globalThis.document }) {
  const item = (/** @type {Refusal} */ r) => {
    const li = doc.createElement('li');
    const what = doc.createElement('strong');
    what.textContent = r.label;
    const why = doc.createElement('span');
    why.textContent = `${r.title} ${r.next}`.trim();
    const code = doc.createElement('small');
    code.textContent = r.code;
    const acts = doc.createElement('div');
    acts.className = 'pop-actions';
    const act = (/** @type {string} */ label, /** @type {() => unknown} */ run) => {
      const made = doc.createElement('button');
      made.type = 'button';
      made.textContent = label;
      made.onclick = async () => {
        made.disabled = true;
        try { await run(); } catch (error) { why.textContent = /** @type {{ message?: string } | null} */ (error)?.message ?? 'That did not work.'; }
        made.disabled = false;
      };
      acts.append(made);
    };
    if (r.again) act('Send again', () => sendAgain(r.id));
    if (r.text) act('Copy', () => navigator.clipboard.writeText(r.text));
    act('Dismiss', () => dismiss(r.id));
    li.append(what, why, code, acts);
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
    // Nothing left to list: the popover the tray button opens (its popovertarget) closes with it
    const pop = /** @type {HTMLElement | null | undefined} */ (button.popoverTargetElement);
    if (!entries.length && pop?.matches(':popover-open')) pop.hidePopover();
  };
  if (clear) clear.onclick = () => { for (const { id } of log.list()) void dismiss(id); };
  render();
  return log.subscribe(r => {
    render();
    if (r && !r.earlier) toast?.(`${r.label} was refused. ${r.title}`, { tone: 'danger', duration: 12_000 });
  });
}
