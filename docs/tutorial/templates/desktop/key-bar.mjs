// The terminal key bar: the keys a phone's keyboard lacks (Esc, Tab, Ctrl, Alt, arrows, Ctrl-C and
// a few symbols), on one row above the soft keyboard. It sends to the terminal that last had
// focus, exactly as if the key were typed there (xterm's `input`), so a shell line, a terminal
// program and a foreground job get the same bytes a hardware keyboard sends. Ctrl and Alt latch
// for the next key, from the bar or the keyboard. Its buttons never take focus, so the soft
// keyboard stays open. Shown on touch screens while a terminal is in use.
//
//   KEY_BAR_KEYS                  the bar's keys, in order
//   keySequence(id, mods)         the bytes a bar key sends
//   modifyText(text, mods)        typed text with latched Ctrl/Alt applied
//   registerTerminal(widget)      a createTerminalWidget result the bar may send to
//   mountKeyBar({ doc, win })     the bar (once per page)

/** The bar's keys: id, visible label and accessible name. */
export const KEY_BAR_KEYS = Object.freeze([
  { id: 'esc', label: 'Esc', name: 'Escape' },
  { id: 'tab', label: 'Tab', name: 'Tab' },
  { id: 'ctrl', label: 'Ctrl', name: 'Control (applies to the next key)', modifier: true },
  { id: 'alt', label: 'Alt', name: 'Alt (applies to the next key)', modifier: true },
  { id: 'left', label: '←', name: 'Left arrow' },
  { id: 'up', label: '↑', name: 'Up arrow' },
  { id: 'down', label: '↓', name: 'Down arrow' },
  { id: 'right', label: '→', name: 'Right arrow' },
  { id: 'ctrl-c', label: '^C', name: 'Control C: stop the running program' },
  { id: 'pipe', label: '|', name: 'Vertical bar' },
  { id: 'tilde', label: '~', name: 'Tilde' },
  { id: 'slash', label: '/', name: 'Slash' },
  { id: 'dash', label: '-', name: 'Dash' },
].map(key => Object.freeze(key)));

/** @type {Record<string, string>} */
const ARROWS = { up: 'A', down: 'B', right: 'C', left: 'D' };
/** @type {Record<string, string>} */
const TEXT = { pipe: '|', tilde: '~', slash: '/', dash: '-' };

/** One character with Ctrl held, as a terminal sends it (Ctrl-C is 0x03, Ctrl-[ is Esc). */
export function ctrlChar(/** @type {string} */ ch) {
  if (ch === ' ' || ch === '@' || ch === '2') return '\x00';
  const code = ch.toUpperCase().charCodeAt(0);
  if (ch.length === 1 && code >= 0x40 && code < 0x7f) return String.fromCharCode(code & 0x1f);
  if (ch === '?' || ch === '8') return '\x7f';
  if (ch === '/') return '\x1f';
  if (ch === '3') return '\x1b';
  if (ch === '4') return '\x1c';
  if (ch === '5') return '\x1d';
  if (ch === '6') return '\x1e';
  if (ch === '7' || ch === '-') return '\x1f';
  return ch;
}

/**
 * The bytes a bar key sends. `appCursor` is the terminal's application cursor mode (`ESC [ ?1 h`,
 * set by full-screen programs like nano and less): arrows are `ESC O A` there and `ESC [ A`
 * otherwise. Ctrl on an arrow is the xterm modifier form `ESC [ 1 ; 5 A`; Alt prefixes Esc.
 * @param {string} id
 * @param {{ ctrl?: boolean, alt?: boolean, appCursor?: boolean }} [mods]
 */
export function keySequence(id, { ctrl = false, alt = false, appCursor = false } = {}) {
  let out;
  if (id === 'esc') out = '\x1b';
  else if (id === 'tab') out = '\t';
  else if (id === 'ctrl-c') return '\x03';
  else if (Object.hasOwn(ARROWS, id)) {
    if (ctrl || alt) return `\x1b[1;${1 + (alt ? 2 : 0) + (ctrl ? 4 : 0)}${ARROWS[id]}`;
    return (appCursor ? '\x1bO' : '\x1b[') + ARROWS[id];
  } else if (Object.hasOwn(TEXT, id)) out = ctrl ? ctrlChar(TEXT[id]) : TEXT[id];
  else throw new RangeError(`Unknown key bar key: ${id}`);
  return alt ? '\x1b' + out : out;
}

/** Typed text with latched modifiers: Ctrl applies to its first character, Alt prefixes Esc. */
export function modifyText(/** @type {string} */ text, { ctrl = false, alt = false } = {}) {
  if (!text) return text;
  const first = ctrl ? ctrlChar(text[0]) : text[0];
  return (alt ? '\x1b' : '') + first + text.slice(1);
}

/** @typedef {ReturnType<typeof import('@tendriller/kit/helpers/xterm-terminal').createTerminalWidget>} TerminalWidget */

/** @type {WeakMap<Element, TerminalWidget>} */
const targets = new WeakMap();
/** @type {TerminalWidget | null} */
let active = null;
/** @type {Set<() => unknown>} */
const listeners = new Set();
const changed = () => { for (const listener of listeners) listener(); };

/** Let the bar send to this terminal (a createTerminalWidget result) while it has focus. */
export function registerTerminal(/** @type {TerminalWidget | null | undefined} */ widget) {
  const el = widget?.el, terminal = widget?.terminal;
  if (!el || !terminal || targets.has(el)) return;
  targets.set(el, widget);
  el.addEventListener('focusin', () => { active = widget; changed(); });
  // After the whole tap: a tap's mousedown moves the focus, and hiding the bar before its click moves
  // the taskbar down from under the finger, so the tap would miss the button it was on
  el.addEventListener('focusout', () => setTimeout(changed));
}

function send(/** @type {TerminalWidget | null} */ widget, /** @type {string} */ data) {
  if (!widget?.el?.isConnected) return false;
  widget.terminal.input(data, true);
  return true;
}

/**
 * Mount the bar once. It shows on a coarse pointer while a registered terminal has focus (or
 * had it last and is still on screen), and sits above the soft keyboard (`--os-keyboard`, set
 * by viewport.mjs). Returns `{ element, latched, destroy }`.
 */
export function mountKeyBar({ doc = document, win = window } = {}) {
  const coarse = win.matchMedia?.('(pointer: coarse)');
  const bar = doc.createElement('div');
  bar.className = 'term-keybar';
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', 'Terminal keys');
  bar.hidden = true;
  const mods = { ctrl: false, alt: false };
  /** @type {Map<string, HTMLButtonElement>} */
  const buttons = new Map();
  const paint = () => {
    for (const id of ['ctrl', 'alt']) /** @type {HTMLButtonElement} made below */ (buttons.get(id)).setAttribute('aria-pressed', String(mods[/** @type {'ctrl' | 'alt'} */ (id)]));
  };
  const clear = () => { mods.ctrl = mods.alt = false; paint(); };
  for (const key of KEY_BAR_KEYS) {
    const button = doc.createElement('button');
    button.type = 'button';
    button.className = 'term-key';
    button.dataset.key = key.id;
    button.textContent = key.label;
    button.setAttribute('aria-label', key.name);
    button.tabIndex = -1;
    if (key.modifier) button.setAttribute('aria-pressed', 'false');
    // Keep focus (and the soft keyboard) in the terminal.
    button.addEventListener('pointerdown', event => event.preventDefault());
    button.addEventListener('mousedown', event => event.preventDefault());
    button.addEventListener('click', () => {
      if (key.modifier) { const id = /** @type {'ctrl' | 'alt'} */ (key.id); mods[id] = !mods[id]; paint(); return; }
      const appCursor = Boolean(active?.terminal?.modes?.applicationCursorKeysMode);
      if (send(active, keySequence(key.id, { ...mods, appCursor }))) navigator.vibrate?.(5);
      clear();
    });
    buttons.set(key.id, button);
    bar.append(button);
  }
  // With Ctrl or Alt latched, the next key typed on the keyboard is modified instead.
  const typed = (/** @type {KeyboardEvent | InputEvent} */ event) => {
    if ((!mods.ctrl && !mods.alt) || !active?.el?.contains(/** @type {Node} */ (event.target))) return;
    let text = null;
    if (event.type === 'keydown') { const key = /** @type {KeyboardEvent} */ (event); if (key.key?.length === 1 && !key.ctrlKey && !key.metaKey && !key.altKey) text = key.key; }
    else if (event.type === 'beforeinput') { const input = /** @type {InputEvent} */ (event); if (input.inputType === 'insertText' && input.data) text = input.data; }
    if (!text) return;
    event.preventDefault();
    event.stopPropagation();
    send(active, modifyText(text, mods));
    clear();
  };
  doc.addEventListener('keydown', typed, true);
  doc.addEventListener('beforeinput', typed, true);
  const sync = () => {
    const using = Boolean(active?.el?.isConnected && active.el.offsetParent !== null &&
      (active.el.contains(doc.activeElement) || bar.matches(':hover')));
    const show = Boolean(coarse?.matches) && using;
    if (bar.hidden === show) bar.hidden = !show;
    // The layout keeps clear of the bar (index.html `--os-keybar`).
    doc.documentElement.style.setProperty('--os-keybar', show ? `${bar.offsetHeight}px` : '0px');
    if (!show && (mods.ctrl || mods.alt)) clear();
  };
  listeners.add(sync);
  coarse?.addEventListener?.('change', sync);
  doc.body.append(bar);
  sync();
  return {
    element: bar,
    latched: () => ({ ...mods }),
    destroy() { listeners.delete(sync); doc.removeEventListener('keydown', typed, true); doc.removeEventListener('beforeinput', typed, true); bar.remove(); },
  };
}
