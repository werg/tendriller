// Desktop keyboard shortcuts: one registry every part of the Desktop adds its keys to, so keys
// never collide, the help overlay (Alt+Shift+/) lists them all, and each key works the same on
// every keyboard layout and on macOS, where Option+letter types a symbol. Keys match the
// physical key (`event.code`), not the character.
//
//   const keys = desktopShortcuts();          // the page's registry
//   const off = keys.register({ id: 'life.step', keys: ['Alt+Shift+Period'], label: 'Step the simulation',
//     group: 'Game of Life', within: windowElement, run: () => step() });
//   off();                                    // when the window closes
//
// A combo is modifiers then one key, joined with '+': `Mod` (Ctrl, or ⌘ on a Mac), `Ctrl`, `Alt`
// (Option), `Shift`, `Meta`, then a key: a letter, a digit, an `event.code` (`ArrowLeft`, `Slash`,
// `Period`, `F6`, …) or one of `/ - = [ ] , . ;`.

import { openDialog } from './desktop-design.mjs';

const ORDER = ['Ctrl', 'Alt', 'Shift', 'Meta'];
/** @type {Record<string, string>} */
const PUNCT = { '/': 'Slash', '-': 'Minus', '=': 'Equal', '[': 'BracketLeft', ']': 'BracketRight', ',': 'Comma', '.': 'Period', ';': 'Semicolon', '`': 'Backquote' };
/** @type {Record<string, string>} */
const NAMES = { Slash: '/', Minus: '−', Equal: '=', BracketLeft: '[', BracketRight: ']', Comma: ',', Period: '.', Semicolon: ';', Backquote: '`',
  ArrowLeft: '←', ArrowRight: '→', ArrowUp: '↑', ArrowDown: '↓', Escape: 'Esc', Enter: 'Enter', Space: 'Space', Tab: 'Tab' };
/** @type {Record<string, string>} */
const MAC = { Ctrl: '⌃', Alt: '⌥', Shift: '⇧', Meta: '⌘' };
// What the browser keeps for itself or a page must never take: tabs, windows, quitting, devtools.
const RESERVED = new Set(['Ctrl+KeyW', 'Ctrl+KeyT', 'Ctrl+KeyN', 'Ctrl+KeyQ', 'Ctrl+Tab', 'Ctrl+Shift+Tab', 'Ctrl+Shift+KeyW',
  'Ctrl+Shift+KeyT', 'Ctrl+Shift+KeyN', 'Ctrl+Shift+KeyQ', 'Ctrl+Shift+KeyI', 'Ctrl+Shift+KeyJ', 'Ctrl+Shift+KeyC', 'Ctrl+KeyL',
  'Meta+KeyW', 'Meta+KeyT', 'Meta+KeyN', 'Meta+KeyQ', 'Meta+Shift+KeyW', 'Meta+Shift+KeyT', 'Meta+KeyL', 'Alt+F4', 'F5', 'Ctrl+KeyR', 'Meta+KeyR', 'F12']);

/** @param {Navigator & { userAgentData?: { platform?: string } }} [nav] */
export const isMacPlatform = (nav = globalThis.navigator) =>
  /Mac|iPhone|iPad/u.test(nav?.userAgentData?.platform ?? nav?.platform ?? '');

function keyCode(/** @type {string} */ key) {
  if (/^[a-z]$/iu.test(key)) return 'Key' + key.toUpperCase();
  if (/^[0-9]$/u.test(key)) return 'Digit' + key;
  if (PUNCT[key]) return PUNCT[key];
  if (/^(Key[A-Z]|Digit[0-9]|F[0-9]{1,2}|Arrow(Left|Right|Up|Down)|[A-Z][A-Za-z]+)$/u.test(key)) return key;
  throw new TypeError(`Unknown key "${key}"`);
}

/** Normalise a combo: `'Alt+Shift+m'` → `'Alt+Shift+KeyM'`; `Mod` becomes Meta on a Mac, Ctrl elsewhere. */
export function parseCombo(/** @type {string} */ combo, { mac = isMacPlatform() } = {}) {
  const parts = String(combo).split('+');
  // '+' itself is not a key here; '=' with Shift is.
  if (parts.some(p => !p)) throw new TypeError(`Bad combo "${combo}"`);
  const key = keyCode(/** @type {string} split yields one part at least */ (parts.pop()));
  const mods = new Set();
  for (const raw of parts) {
    const mod = raw === 'Mod' ? (mac ? 'Meta' : 'Ctrl') : raw === 'Option' ? 'Alt' : raw === 'Cmd' ? 'Meta' : raw;
    if (!ORDER.includes(mod)) throw new TypeError(`Unknown modifier "${raw}" in "${combo}"`);
    mods.add(mod);
  }
  return [...ORDER.filter(m => mods.has(m)), key].join('+');
}

/** The combo a keydown event presses, in parseCombo's form. */
export function comboOf(/** @type {KeyboardEvent} */ event) {
  const mods = [event.ctrlKey && 'Ctrl', event.altKey && 'Alt', event.shiftKey && 'Shift', event.metaKey && 'Meta'].filter(Boolean);
  return [...mods, event.code].join('+');
}

/** How a combo reads to people: `Alt+Shift+M`, or `⌥⇧M` on a Mac. */
export function keyLabel(/** @type {string} */ combo, { mac = isMacPlatform() } = {}) {
  const parts = parseCombo(combo, { mac }).split('+');
  const key = /** @type {string} */ (parts.pop());
  const name = NAMES[key] ?? key.replace(/^Key|^Digit/u, '');
  return mac ? parts.map(m => MAC[m]).join('') + name : [...parts, name].join('+');
}

const editable = (/** @type {EventTarget | null} */ target) => Boolean(/** @type {Element | null} */ (target)?.closest?.('input, textarea, select, [contenteditable=""], [contenteditable=true], .xterm'));

/**
 * One shortcut: see `createShortcuts`. `combos` are its keys, parsed.
 * @typedef {{ id: string, keys: readonly string[], label: string, group?: string, run(event: KeyboardEvent): unknown, within?: Element | null, when?: () => boolean, hidden?: boolean }} ShortcutDef
 */
/** @typedef {ShortcutDef & { group: string, within: Element | null, combos: string[] }} Shortcut */
/** @typedef {ReturnType<typeof createShortcuts>} Shortcuts */
/** @typedef {{ group: string, items: { id: string, label: string, keys: string[] }[] }} ShortcutGroup */

/**
 * A shortcut registry. `register(def)` returns `unregister()`; it throws on a key another
 * shortcut in the same place already uses, on a browser-reserved key, and on a global key
 * without Ctrl, Alt or ⌘ (it would break typing).
 *
 * def: { id, keys: [combo…], label, group = 'Desktop', run(event), within?: Element,
 *        when?: () => boolean, hidden?: boolean }
 * - `within`: active only while focus is inside that element (a window); such keys may reuse
 *   a key of another window and may go without modifiers. They win over global keys.
 * - `when`: active only while it returns true.
 */
export function createShortcuts({ mac = isMacPlatform() } = {}) {
  /** @type {Map<string, Shortcut>} */
  const defs = new Map();
  /** @type {Set<() => unknown>} */
  const listeners = new Set();
  const changed = () => { for (const fn of listeners) fn(); };
  function register(/** @type {ShortcutDef} */ def) {
    const { id, keys, label, run, within = null } = def;
    if (!id || typeof run !== 'function' || !label || !Array.isArray(keys) || !keys.length) throw new TypeError('A shortcut needs id, keys, label and run');
    if (defs.has(id)) throw new Error(`Shortcut "${id}" is already registered`);
    const combos = keys.map(k => parseCombo(k, { mac }));
    for (const combo of combos) {
      if (RESERVED.has(combo)) throw new Error(`${keyLabel(combo, { mac })} belongs to the browser`);
      if (!within && !/(^|\+)(Ctrl|Alt|Meta)\+/u.test(combo) && !/^F\d/u.test(/** @type {string} */ (combo.split('+').pop()))) {
        throw new Error(`${keyLabel(combo, { mac })} needs Ctrl, Alt or ⌘ to be a desktop-wide shortcut`);
      }
      for (const other of defs.values()) {
        if (other.within === within && other.combos.includes(combo)) {
          throw new Error(`${keyLabel(combo, { mac })} is already “${other.label}” (${other.id})`);
        }
      }
    }
    defs.set(id, { group: 'Desktop', ...def, within, combos });
    changed();
    return () => { if (defs.get(id)?.run === run) { defs.delete(id); changed(); } };
  }
  /** The shortcut a keydown event triggers, or null. */
  function match(/** @type {KeyboardEvent} */ event) {
    const combo = comboOf(event);
    let global = null;
    for (const def of defs.values()) {
      if (!def.combos.includes(combo) || (def.when && !def.when())) continue;
      if (def.within) {
        if (def.within.isConnected !== false && def.within.contains?.(/** @type {Node} */ (event.target))) return def;
      } else global ??= def;
    }
    // Global keys never steal a plain keystroke from a text field or terminal.
    if (global && editable(event.target) && !/(^|\+)(Ctrl|Alt|Meta)\+/u.test(combo) && !/^F\d/u.test(event.code)) return null;
    return global;
  }
  /** Run the matching shortcut; returns true when one ran (the event is then consumed). */
  function handle(/** @type {KeyboardEvent} */ event) {
    if (event.defaultPrevented || event.isComposing || event.repeat && !event.code.startsWith('Arrow')) return false;
    const def = match(event);
    if (!def) return false;
    event.preventDefault();
    event.stopPropagation();
    def.run(event);
    return true;
  }
  /** Shortcuts to show: `[{ group, items: [{ id, label, keys: [label…] }] }]`, global first, then the focused window's. */
  /** @param {{ focus?: Element | null }} [options] @returns {ShortcutGroup[]} */
  function list({ focus = globalThis.document?.activeElement } = {}) {
    /** @type {Map<string, ShortcutGroup['items']>} */
    const groups = new Map();
    for (const def of defs.values()) {
      if (def.hidden || (def.when && !def.when())) continue;
      if (def.within && !(def.within.isConnected !== false && (!focus || def.within.contains?.(focus)))) continue;
      if (!groups.has(def.group)) groups.set(def.group, []);
      /** @type {ShortcutGroup['items']} */ (groups.get(def.group)).push({ id: def.id, label: def.label, keys: def.combos.map(c => keyLabel(c, { mac })) });
    }
    return [...groups].map(([group, items]) => ({ group, items }));
  }
  return {
    register, match, handle, list, mac,
    has: (/** @type {string} */ id) => defs.has(id),
    keysOf: (/** @type {string} */ id) => defs.get(id)?.combos.map(c => keyLabel(c, { mac })) ?? [],
    onChange(/** @type {() => unknown} */ fn) { listeners.add(fn); return () => listeners.delete(fn); },
  };
}

// The Desktop's own keys. page.mjs supplies `run` for each through `registerDesktopKeys`.
export const DESKTOP_KEYS = Object.freeze([
  { id: 'palette', keys: ['Mod+K'], label: 'Search apps, windows and files' },
  { id: 'apps', keys: ['Alt+Shift+A'], label: 'Open or close the Apps menu' },
  { id: 'help', keys: ['Alt+Shift+/'], label: 'Show keyboard shortcuts' },
  { id: 'taskbar', keys: ['Alt+Shift+T'], label: 'Move focus to the taskbar (also leaves a terminal)' },
  { id: 'welcome', keys: ['Alt+Shift+G'], label: 'Open or close the Welcome guide' },
  { id: 'window-next', keys: ['Alt+Shift+ArrowDown'], label: 'Next window', group: 'Windows' },
  { id: 'window-previous', keys: ['Alt+Shift+ArrowUp'], label: 'Previous window', group: 'Windows' },
  ...[1, 2, 3, 4, 5, 6, 7, 8, 9].map(n => ({ id: `window-${n}`, keys: [`Alt+${n}`], label: `Window ${n} in the taskbar`, group: 'Windows', hidden: n > 1 })),
  { id: 'window-left', keys: ['Alt+Shift+ArrowLeft'], label: 'Move the window to the left pane', group: 'Windows' },
  { id: 'window-right', keys: ['Alt+Shift+ArrowRight'], label: 'Move the window to the right pane', group: 'Windows' },
  { id: 'split-narrower', keys: ['Alt+Shift+-'], label: 'Make the left pane narrower', group: 'Windows' },
  { id: 'split-wider', keys: ['Alt+Shift+='], label: 'Make the left pane wider', group: 'Windows' },
  { id: 'window-maximize', keys: ['Alt+Shift+M'], label: 'Maximize or restore the window', group: 'Windows' },
  { id: 'window-minimize', keys: ['Alt+Shift+H'], label: 'Minimize the window to the taskbar', group: 'Windows' },
  { id: 'window-close', keys: ['Alt+Shift+W'], label: 'Close the window', group: 'Windows' },
]);

/** Register DESKTOP_KEYS with `actions[id]` as run; ids without an action are skipped. */
export function registerDesktopKeys(/** @type {Shortcuts} */ registry, /** @type {Partial<Record<string, ShortcutDef['run']>>} */ actions) {
  const offs = DESKTOP_KEYS.filter(def => actions[def.id]).map(def => registry.register({ ...def, run: /** @type {ShortcutDef['run']} filtered above */ (actions[def.id]) }));
  return () => { for (const off of offs) off(); };
}

/** @type {Shortcuts | null} */
let shared = null;
/** The page's registry, listening on the window in the capture phase (so keys work inside a terminal). */
export function desktopShortcuts(/** @type {Window | undefined} */ target = globalThis.window) {
  if (shared) return shared;
  const registry = shared = createShortcuts();
  target?.addEventListener?.('keydown', event => { registry.handle(event); }, true);
  return shared;
}

/** The help overlay: every shortcut that works right now, grouped, in a dialog. */
export function showShortcutHelp(/** @type {Shortcuts} */ registry, { doc = document } = {}) {
  const focus = doc.activeElement;
  const body = registry.list({ focus }).map(({ group, items }) => {
    const section = doc.createElement('section');
    const h = doc.createElement('h3');
    h.className = 'os-keys-group';
    h.textContent = group;
    const dl = doc.createElement('dl');
    dl.className = 'os-keys';
    for (const item of items) {
      const dt = doc.createElement('dt');
      dt.textContent = item.label;
      const dd = doc.createElement('dd');
      item.keys.forEach((key, i) => {
        if (i) dd.append(' or ');
        const kbd = doc.createElement('kbd');
        kbd.className = 'os-kbd';
        kbd.textContent = key;
        dd.append(kbd);
      });
      dl.append(dt, dd);
    }
    section.append(h, dl);
    return section;
  });
  const note = doc.createElement('p');
  note.className = 'os-keys-note';
  note.textContent = 'Alt+1 to Alt+9 switch to that window in the taskbar. Escape closes menus and dialogs. Tab and Shift+Tab move between controls; inside a terminal, Tab completes, so use Alt+Shift+T to leave it.';
  return openDialog({ title: 'Keyboard shortcuts', body: [...body, note], doc });
}
