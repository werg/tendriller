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

const items = new Map();
let seq = 0;

/** Add `fn(win) → { id, text, run } | null` to every window's menu, in order of adding. Returns its removal. */
export function addWindowMenuItem(fn) {
  const key = ++seq;
  items.set(key, fn);
  return () => items.delete(key);
}

/** The items `win`'s menu shows now. */
export function windowMenuItems(win) {
  const out = [];
  for (const fn of items.values()) {
    try { const item = fn(win); if (item?.text && typeof item.run === 'function') out.push(item); } catch { /* one part's item never hides the rest */ }
  }
  return out;
}

const STYLE = `.wm-menu{position:fixed;z-index:var(--os-z-popover,1000);min-width:12rem;display:grid;padding:var(--os-space-1);border-radius:var(--os-r-sm);
  background:var(--os-surface);color:var(--os-ink);border:1px solid var(--os-line);box-shadow:var(--os-shadow-2)}
.wm-menu [role=menuitem]{all:unset;box-sizing:border-box;padding:var(--os-space-2) var(--os-space-3);border-radius:var(--os-r-xs);cursor:pointer;font:var(--os-text-sm)/1.3 var(--os-font-sans)}
.wm-menu [role=menuitem]:hover,.wm-menu [role=menuitem]:focus-visible{background:var(--os-hover);outline:2px solid var(--os-focus);outline-offset:-2px}`;

/** The ⋯ button for `win`'s title bar; hidden while no item applies to the window. */
export function windowMenuButton(win, { doc = globalThis.document } = {}) {
  if (!doc.getElementById('wm-menu-style')) {
    const style = doc.createElement('style');
    style.id = 'wm-menu-style';
    style.textContent = STYLE;
    doc.head.append(style);
  }
  const trigger = button('⋯', { variant: 'ghost', size: 'sm', label: 'Window menu', title: 'More for this window', doc });
  trigger.dataset.action = 'window-menu';
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.hidden = windowMenuItems(win).length === 0;
  let menu = null;

  const close = ({ refocus = true } = {}) => {
    if (!menu) return;
    menu.remove();
    menu = null;
    trigger.setAttribute('aria-expanded', 'false');
    doc.removeEventListener('pointerdown', outside, true);
    if (refocus) trigger.focus({ preventScroll: true });
  };
  const outside = event => { if (menu && !menu.contains(event.target) && event.target !== trigger) close({ refocus: false }); };

  trigger.addEventListener('click', event => {
    event.stopPropagation();
    if (menu) { close(); return; }
    const list = windowMenuItems(win);
    if (!list.length) { trigger.hidden = true; return; }
    menu = doc.createElement('div');
    menu.className = 'wm-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', 'Window menu');
    for (const item of list) {
      const entry = doc.createElement('button');
      entry.type = 'button';
      entry.setAttribute('role', 'menuitem');
      entry.tabIndex = -1;
      entry.textContent = item.text;
      if (item.id) entry.dataset.item = item.id;
      entry.addEventListener('click', () => { close(); void Promise.resolve().then(() => item.run()); });
      menu.append(entry);
    }
    menu.addEventListener('keydown', event => {
      const entries = [...menu.querySelectorAll('[role=menuitem]')];
      const at = entries.indexOf(doc.activeElement);
      if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); close(); }
      else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        entries[(at + (event.key === 'ArrowDown' ? 1 : entries.length - 1)) % entries.length]?.focus();
      } else if (event.key === 'Home' || event.key === 'End') { event.preventDefault(); entries[event.key === 'Home' ? 0 : entries.length - 1]?.focus(); }
      else if (event.key === 'Tab') close({ refocus: false });
    });
    (doc.fullscreenElement ?? doc.body).append(menu);
    const box = trigger.getBoundingClientRect();
    const width = menu.offsetWidth;
    const view = doc.documentElement.clientWidth;
    menu.style.top = `${Math.round(box.bottom + 4)}px`;
    menu.style.left = `${Math.round(Math.max(4, Math.min(box.right - width, view - width - 4)))}px`;
    trigger.setAttribute('aria-expanded', 'true');
    doc.addEventListener('pointerdown', outside, true);
    menu.querySelector('[role=menuitem]')?.focus();
  });
  return trigger;
}
