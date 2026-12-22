// Your name on this Desktop, in one home: the session popover (#people-pop) keeps the name line
// (Edit · Stay anonymous, name-line.mjs), and the first time a signed-in member joins, a small hint
// under the session chip says how others see them. The hint never covers work: it sits under the
// status bar, Change and Stay anonymous answer it, and left alone it goes after a few seconds and
// keeps the shown name (the runtime's "Keep"). The page asks itself, so the runtime shows no name
// notice of its own (`tendril.hostUi.configure({ nameNotice: 'page' })`, page.mjs).
//
//   asksName(state)            whether the first-join hint shows for a `name.state` answer
//   keepChoice(state)          the `name.choose` argument that keeps what the hint showed
//   mountNameHome({ ... })     the popover's name line and the hint; returns { update(state), ask(state), close() }
import { mountNameLine, nameLineText } from '@tendriller/kit/helpers/name-line';
import { announce, button } from './desktop-design.mjs';

/** How long the hint stays when nobody touches it. */
export const NAME_HINT_MS = 9000;

/** A `name.state` answer: the line's fields, and the account the page service names. @typedef {import('@tendriller/kit/helpers/name-line').NameState & { account?: string | null }} NameState */
/** The page owner's `name.*` methods. @typedef {(name: string, ...args: unknown[]) => Promise<unknown>} NameCall */

/** The hint shows for a signed-in member who has not answered on this page yet (as the runtime's notice did). */
export function asksName(/** @type {NameState | null | undefined} */ state) {
  return state?.mode === 'member' && state.signedIn === true && state.acknowledged === false;
}

/** Keep the shown name: the account's name, or anonymous when there is none. */
export function keepChoice(/** @type {NameState | null | undefined} */ state) {
  return state?.name ? { choice: 'account' } : { choice: 'anonymous' };
}

/**
 * `section`: the popover's name section (hidden while there is nothing to say); `line`: where the
 * name line goes; `chip`: the session chip the hint points at; `call(name, ...args)`: the page
 * owner's `name.*` methods; `openPopover()`: opens the session popover; `onChange(state)`: a choice
 * was made (here or in the hint).
 * @param {{ section: HTMLElement, line: HTMLElement, chip?: HTMLElement | null, call: NameCall, openPopover?: () => unknown, onChange?: (state: NameState | null) => unknown, doc?: Document, delay?: number, hint?: boolean }} options
 */
export function mountNameHome({ section, line, chip, call, openPopover, onChange = () => {}, doc = document, delay = NAME_HINT_MS, hint: forceHint = false }) {
  /** @type {ReturnType<typeof mountNameLine> | null} */
  let nameLine = null;
  /** @type {(HTMLDivElement & { timer?: ReturnType<typeof setTimeout>, escape?: (event: Event) => void }) | null} */
  let hint = null;
  let asked = false;
  let closed = false;
  /** @type {NameState | null} */
  let state = null;
  // An answer may arrive after the home is gone: nothing left to draw then
  const changed = (/** @type {unknown} */ answer) => { const next = /** @type {NameState | null | undefined} */ (answer); if (closed) return; state = next ?? state; render(); onChange(state); };
  // The line reads the state this home already holds (every `update` and choice brings a fresh
  // one), so refreshing it asks the page owner nothing again
  const lineCall = (/** @type {string} */ name, /** @type {unknown[]} */ ...args) => name === 'name.state' && state ? Promise.resolve(state) : call(name, ...args);
  const render = () => {
    // A choice may be answered after close(): it is still reported (`onChange`), and nothing is mounted again
    if (closed) return;
    // Visitors without an account are anonymous and cannot pick a name: nothing to show
    const show = Boolean(state && state.mode !== 'agent' && (state.signedIn || state.mode === 'member'));
    section.hidden = !show;
    if (show && !nameLine) nameLine = mountNameLine(line, { call: lineCall, onChange: next => { closeHint(false); changed(next); } });
    else void nameLine?.refresh();
  };
  const choose = async (/** @type {ReturnType<typeof keepChoice>} */ choice) => {
    try { changed(await call('name.choose', choice)); }
    catch (error) { console.warn('Keeping your name failed:', error); }
  };
  // `answered`: the person chose already (or Change opens the editor, which records its own choice)
  function closeHint(/** @type {boolean} */ keep) {
    if (!hint) return;
    const node = hint;
    hint = null;
    clearTimeout(node.timer);
    chip?.removeEventListener?.('keydown', /** @type {(event: Event) => void} set as the hint showed */ (node.escape));
    // Focus inside the hint (its buttons, Escape) goes back to the chip it pointed at
    const hadFocus = node.contains(doc.activeElement);
    node.remove();
    if (hadFocus) chip?.focus?.({ preventScroll: true });
    if (keep && state && asksName(state)) void choose(keepChoice(state));
  }
  function showHint() {
    // Automated browsers (navigator.webdriver) get no hint over the windows they drive, as with the
    // trust coach mark; the popover's name line still answers (`hint: true` forces it, for tests)
    if (globalThis.navigator?.webdriver && !forceHint) return null;
    const rect = chip?.getBoundingClientRect?.();
    if (!rect?.width) return null;
    const { name, anonymous } = nameLineText(state);
    const node = /** @type {NonNullable<typeof hint>} */ (doc.createElement('div'));
    node.className = 'sb-coach name-hint';
    node.id = 'name-hint';
    // A group of buttons, said once as it shows (a live region inserted with its text may stay silent)
    node.setAttribute('role', 'group');
    node.setAttribute('aria-label', 'Your name in this Shared VM');
    const text = doc.createElement('p');
    const who = doc.createElement('b');
    who.textContent = name;
    text.append('Others see you as ', who, '.');
    const actions = doc.createElement('div');
    actions.className = 'sb-coach-actions';
    const change = button(anonymous ? 'Add your name' : 'Change', { variant: 'ghost', size: 'sm', doc, onClick: () => {
      // The editor answers the question; closing it unanswered keeps the name
      closeHint(true);
      openPopover?.();
      queueMicrotask(() => /** @type {HTMLElement | null} */ (line.querySelector('[data-action="edit"]'))?.click());
    } });
    change.dataset.action = 'change-name';
    actions.append(change);
    if (!anonymous) {
      const anon = button('Stay anonymous', { variant: 'ghost', size: 'sm', doc, onClick: () => { closeHint(false); void choose({ choice: 'anonymous' }); } });
      anon.dataset.action = 'anonymous';
      actions.append(anon);
    }
    const ok = button('OK', { size: 'sm', doc, onClick: () => closeHint(true) });
    ok.dataset.action = 'keep';
    actions.append(ok);
    node.append(text, actions);
    // Under the chip, its arrow pointing at the chip's middle
    const width = doc.documentElement.clientWidth;
    const left = Math.max(8, Math.min(rect.left, width - 288));
    node.style.left = left + 'px';
    node.style.setProperty('--coach-arrow-left', Math.max(10, rect.left + rect.width / 2 - left - 5) + 'px');
    // Hovering or focusing it holds it; leaving starts the countdown again
    const arm = () => { clearTimeout(node.timer); node.timer = setTimeout(() => closeHint(true), delay); };
    node.addEventListener('pointerenter', () => clearTimeout(node.timer));
    node.addEventListener('focusin', () => clearTimeout(node.timer));
    node.addEventListener('pointerleave', arm);
    node.addEventListener('focusout', arm);
    // Escape dismisses it from its own buttons or the chip it points at; elsewhere Escape is the
    // focused window's or dialog's, and does not answer the question for the person
    node.escape = event => {
      if (/** @type {KeyboardEvent} */ (event).key !== 'Escape' || hint !== node) return;
      event.stopPropagation();
      closeHint(true);
    };
    node.addEventListener('keydown', node.escape);
    chip?.addEventListener?.('keydown', node.escape);
    (doc.getElementById('computer-chassis') ?? doc.body).append(node);
    announce(`Others see you as ${name}.`, { doc });
    arm();
    return node;
  }
  return {
    /** A fresh `name.state` answer: the popover line follows it; the first time it asks, the hint shows once. */
    update(/** @type {NameState | null | undefined} */ next) {
      if (closed) return;
      state = next ?? null;
      render();
      if (asked || !asksName(state)) { if (hint && !asksName(state)) closeHint(false); return; }
      hint = showHint();
      asked = Boolean(hint);
    },
    get hint() { return hint; },
    close() { closed = true; closeHint(false); nameLine?.close(); nameLine = null; },
  };
}
