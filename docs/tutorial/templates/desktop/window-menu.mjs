// Each window's title-bar menu (the ⋯ button). Parts of the Desktop add their items here instead
// of another title-bar button:
//
//   const off = addWindowMenuItem(win => win.isLocal ? null : { id: 'copy-link', text: 'Copy link', run: () => copy(win) });
//   titlebar.append(windowMenuButton(win));    // page.mjs, once per window
//
// An item function sees the window each time the menu opens and returns an item or null. The menu
// is a button with a popup of menu items: arrow keys move, Enter runs, Escape or a click outside
// closes, and focus returns to the button.

import { button } from './desktop-design.mjs';

/**
 * One row of a window's ⋯ menu, also what the command palette lists for the focused window.
 * @typedef {{ id?: string, text: string, run(): unknown, shortcut?: { label: string, aria: string } }} WindowMenuItem
 */
/** @typedef {import('./desktop-store.mjs').DesktopWindow} DesktopWindow */
/** An item for `win`, or null when none applies. @typedef {(win: DesktopWindow) => WindowMenuItem | null | undefined} WindowMenuSource */

/** @type {Map<number, WindowMenuSource>} */
const items = new Map();
let seq = 0;
// Each mounted ⋯ button and its window: shown while an item applies (refreshWindowMenus)
/** @type {Set<{ trigger: HTMLButtonElement, win: DesktopWindow, mounted: boolean }>} */
const triggers = new Set();

/** Add `fn(win) → { id, text, run, shortcut?: { label, aria } } | null` to every window's menu, in order of adding. Returns its removal. */
export function addWindowMenuItem(/** @type {WindowMenuSource} */ fn) {
  const key = ++seq;
  items.set(key, fn);
  refreshWindowMenus();
  return () => { items.delete(key); refreshWindowMenus(); };
}

// Actions on a window that its own view shows in its content (a game's Stop playing), listed in
// the command palette (Ctrl+K) while that window is focused, never as another title-bar item
/** @type {Map<number, WindowMenuSource>} */
const commands = new Map();

/** Add `fn(win) → { id, text, run } | null` to the palette's actions for the focused window. Returns its removal. */
export function addWindowCommand(/** @type {WindowMenuSource} */ fn) {
  const key = ++seq;
  commands.set(key, fn);
  return () => { commands.delete(key); };
}

/** The palette's actions for `win` now. */
export function windowCommands(/** @type {DesktopWindow} */ win) {
  /** @type {WindowMenuItem[]} */
  const out = [];
  for (const fn of commands.values()) {
    try { const item = fn(win); if (item?.text && typeof item.run === 'function') out.push(item); } catch { /* one part's action never hides the rest */ }
  }
  return out;
}

/** Show or hide each window's ⋯ button for the items that apply to it now (call when an item's availability changes). */
export function refreshWindowMenus() {
  for (const entry of triggers) {
    if (!entry.trigger.isConnected && entry.mounted) { triggers.delete(entry); continue; }
    if (entry.trigger.isConnected) entry.mounted = true;
    const hidden = windowMenuItems(entry.win).length === 0;
    if (entry.trigger.hidden !== hidden) entry.trigger.hidden = hidden;
  }
}

/** The items `win`'s menu shows now. */
export function windowMenuItems(/** @type {DesktopWindow} */ win) {
  /** @type {WindowMenuItem[]} */
  const out = [];
  for (const fn of items.values()) {
    try { const item = fn(win); if (item?.text && typeof item.run === 'function') out.push(item); } catch { /* one part's item never hides the rest */ }
  }
  return out;
}

const STYLE = `.wm-menu{position:fixed;z-index:var(--os-z-popover,1000);min-width:12rem;display:grid;padding:var(--os-space-1);border-radius:var(--os-r-sm);
  max-width:calc(100vw - 8px);max-height:calc(100dvh - 8px);overflow:auto;
  background:var(--os-surface);color:var(--os-ink);border:1px solid var(--os-line-strong);box-shadow:var(--os-shadow-lg)}
.wm-menu [role=menuitem]{all:unset;box-sizing:border-box;padding:var(--os-space-2) var(--os-space-3);border-radius:var(--os-r-xs);cursor:pointer;font:var(--os-text-sm)/1.3 var(--os-font-sans)}
.wm-menu [role=menuitem]:hover,.wm-menu [role=menuitem]:focus-visible{background:var(--os-hover);outline:2px solid var(--os-focus);outline-offset:-2px}
.wm-menu [role=menuitem]{display:flex;justify-content:space-between;gap:var(--os-space-4)}
.wm-menu kbd{font:var(--os-text-xs)/1.3 var(--os-font-sans);color:var(--os-muted)}
@media (pointer:coarse){.wm-menu [role=menuitem]{min-height:44px;align-items:center}}`;

function installStyle(/** @type {Document} */ doc) {
  if (doc.getElementById('wm-menu-style')) return;
  const style = doc.createElement('style');
  style.id = 'wm-menu-style';
  style.textContent = STYLE;
  doc.head.append(style);
}

/**
 * A popup menu of `items` ({ id?, text, run, shortcut? }) at `anchor` (a DOMRect: below it, right
 * edges aligned; or { x, y }: at that point). Arrow keys move, Enter runs, Escape or a click outside
 * closes, and focus returns to `returnFocus`. Returns `close({ refocus })`.
 * @param {readonly WindowMenuItem[]} items
 * @param {{ anchor?: DOMRect | { x: number, y: number }, label?: string, returnFocus?: HTMLElement | null, onClose?: () => unknown, doc?: Document }} [options] `anchor` is needed to place it
 */
export function openMenu(items, { anchor, label = 'Menu', returnFocus = null, onClose = () => {}, doc = globalThis.document } = {}) {
  installStyle(doc);
  const menu = doc.createElement('div');
  menu.className = 'wm-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', label);
  let open = true;
  const close = ({ refocus = true } = {}) => {
    if (!open) return;
    open = false;
    menu.remove();
    doc.removeEventListener('pointerdown', outside, true);
    onClose();
    if (refocus) returnFocus?.focus({ preventScroll: true });
  };
  const outside = (/** @type {PointerEvent} */ event) => { if (!menu.contains(/** @type {Node} */ (event.target)) && event.target !== returnFocus) close({ refocus: false }); };
  for (const item of items) {
    const entry = doc.createElement('button');
    entry.type = 'button';
    entry.setAttribute('role', 'menuitem');
    entry.tabIndex = -1;
    entry.textContent = item.text;
    // An optional shortcut, shown at the end of the row and given to assistive technology
    if (item.shortcut) {
      const kbd = doc.createElement('kbd');
      kbd.textContent = item.shortcut.label;
      entry.append(kbd);
      entry.setAttribute('aria-keyshortcuts', item.shortcut.aria);
    }
    if (item.id) entry.dataset.item = item.id;
    entry.addEventListener('click', () => { close(); void Promise.resolve().then(() => item.run()); });
    menu.append(entry);
  }
  menu.addEventListener('keydown', event => {
    const entries = [...menu.querySelectorAll('[role=menuitem]')];
    const at = entries.indexOf(/** @type {PageElement} */ (doc.activeElement));
    if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      entries[(at + (event.key === 'ArrowDown' ? 1 : entries.length - 1)) % entries.length]?.focus();
    } else if (event.key === 'Home' || event.key === 'End') { event.preventDefault(); entries[event.key === 'Home' ? 0 : entries.length - 1]?.focus(); }
    else if (event.key === 'Tab') close({ refocus: false });
  });
  (doc.fullscreenElement ?? doc.body).append(menu);
  const width = menu.offsetWidth, height = menu.offsetHeight;
  const view = doc.documentElement.clientWidth, viewHeight = doc.documentElement.clientHeight;
  const place = /** @type {DOMRect | { x: number, y: number }} every caller passes one */ (anchor);
  const point = 'bottom' in place ? { x: place.right - width, y: place.bottom + 4 } : place;
  menu.style.top = `${Math.round(Math.max(4, Math.min(point.y, viewHeight - height - 4)))}px`;
  menu.style.left = `${Math.round(Math.max(4, Math.min(point.x, view - width - 4)))}px`;
  doc.addEventListener('pointerdown', outside, true);
  menu.querySelector('[role=menuitem]')?.focus();
  return close;
}

/** The ⋯ button for `win`'s title bar; hidden while no item applies to the window. */
export function windowMenuButton(/** @type {DesktopWindow} */ win, { doc = globalThis.document } = {}) {
  installStyle(doc);
  const trigger = button('⋯', { variant: 'ghost', size: 'sm', label: 'Window menu', title: 'More for this window', doc });
  trigger.dataset.action = 'window-menu';
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.hidden = windowMenuItems(win).length === 0;
  triggers.add({ trigger, win, mounted: false });
  /** @type {ReturnType<typeof openMenu> | null} */
  let close = null;
  trigger.addEventListener('click', event => {
    event.stopPropagation();
    if (close) { close(); return; }
    const list = windowMenuItems(win);
    if (!list.length) { trigger.hidden = true; return; }
    trigger.setAttribute('aria-expanded', 'true');
    close = openMenu(list, { anchor: trigger.getBoundingClientRect(), label: 'Window menu', returnFocus: trigger, doc,
      onClose: () => { close = null; trigger.setAttribute('aria-expanded', 'false'); } });
  });
  return trigger;
}
