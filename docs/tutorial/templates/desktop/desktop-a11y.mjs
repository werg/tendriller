// Keyboard and screen-reader access to the Desktop's window manager: the Alt+Shift keys
// (desktop-keys.mjs) wired to the windows, a keyboard-operable split divider, arrow keys along
// the taskbar, skip links, the shortcut help, and the close and minimise animations.
// page.mjs passes `wm`, a handful of window-manager functions; this module touches no state.
import { announce, reducedMotion } from './desktop-design.mjs';
import { desktopShortcuts, registerDesktopKeys, showShortcutHelp } from './desktop-keys.mjs';

const $ = id => document.getElementById(id);
const SPLIT_MIN = 25, SPLIT_MAX = 75, SPLIT_STEP = 5;

/** Fade and shrink a closing window, then remove it (at once when motion is reduced). */
export function removeWindowAnimated(el) {
  // Focus inside a closing window moves to the window now in front, or the desktop.
  if (el.contains(document.activeElement)) setTimeout(focusDesktop);
  if (reducedMotion() || !el.isConnected || el.hidden || !el.animate) { el.remove(); return; }
  el.classList.add('os-closing');
  const done = () => el.remove();
  el.addEventListener('animationend', done, { once: true });
  setTimeout(done, 400);
}

/** A ghost of the window glides into its taskbar button (skipped when motion is reduced). */
export function animateMinimize(el, tab) {
  if (reducedMotion() || !el?.isConnected || !tab?.isConnected) return;
  const from = el.getBoundingClientRect(), to = tab.getBoundingClientRect();
  if (!from.width || !to.width) return;
  const ghost = document.createElement('div');
  ghost.className = 'os-minimize-ghost';
  ghost.setAttribute('aria-hidden', 'true');
  Object.assign(ghost.style, { left: from.left + 'px', top: from.top + 'px', width: from.width + 'px', height: from.height + 'px' });
  document.body.append(ghost);
  requestAnimationFrame(() => requestAnimationFrame(() => {
    ghost.style.transform = `translate(${to.left - from.left}px, ${to.top - from.top}px) scale(${to.width / from.width}, ${to.height / from.height})`;
    ghost.style.opacity = '0';
  }));
  setTimeout(() => ghost.remove(), 450);
}

/** The split divider between the two panes, as an ARIA separator moved with the arrow keys. */
export function splitPercent(desktop) {
  const value = parseFloat(desktop.style.getPropertyValue('--split-left'));
  return Number.isFinite(value) ? value : 50;
}
export const nextSplit = (current, delta) => Math.max(SPLIT_MIN, Math.min(SPLIT_MAX, Math.round((current + delta) / SPLIT_STEP) * SPLIT_STEP));

function mountSplit(desktop, wm) {
  const handle = $('split-resizer');
  if (!handle) return () => {};
  handle.tabIndex = 0;
  handle.setAttribute('aria-valuemin', String(SPLIT_MIN));
  handle.setAttribute('aria-valuemax', String(SPLIT_MAX));
  handle.setAttribute('aria-label', 'Resize panes: left pane width');
  const paint = () => {
    const value = splitPercent(desktop);
    handle.setAttribute('aria-valuenow', String(Math.round(value)));
    handle.setAttribute('aria-valuetext', `Left pane ${Math.round(value)}%`);
  };
  const set = value => {
    desktop.style.setProperty('--split-left', `${value}%`);
    paint();
    wm.fit();
  };
  handle.addEventListener('keydown', event => {
    const keys = { ArrowLeft: -SPLIT_STEP, ArrowRight: SPLIT_STEP, ArrowDown: -SPLIT_STEP, ArrowUp: SPLIT_STEP };
    if (keys[event.key]) set(nextSplit(splitPercent(desktop), keys[event.key]));
    else if (event.key === 'Home') set(SPLIT_MIN);
    else if (event.key === 'End') set(SPLIT_MAX);
    else if (event.key === 'Enter') set(50);
    else return;
    event.preventDefault();
  });
  // Dragging and double-clicking (page.mjs) change the style; keep the value in step.
  const watch = new MutationObserver(paint);
  watch.observe(desktop, { attributes: true, attributeFilter: ['style'] });
  paint();
  return value => set(nextSplit(splitPercent(desktop), value));
}

// Left and Right move along the taskbar's window buttons; Home and End jump to the ends.
function mountTaskbarArrows() {
  const bar = $('window-tabs');
  if (!bar) return;
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', 'Open windows');
  bar.addEventListener('keydown', event => {
    const tabs = [...bar.querySelectorAll('button')];
    const at = tabs.indexOf(document.activeElement);
    if (at < 0) return;
    const to = { ArrowLeft: at - 1, ArrowRight: at + 1, Home: 0, End: tabs.length - 1 }[event.key];
    if (to === undefined) return;
    event.preventDefault();
    tabs[(to + tabs.length) % tabs.length]?.focus();
  });
}

function mountSkipLinks() {
  if ($('os-skip-windows')) return;
  const links = [['os-skip-windows', 'Skip to windows', () => focusDesktop()], ['os-skip-taskbar', 'Skip to taskbar', () => focusTaskbar()]];
  for (const [id, text, go] of links.reverse()) {
    const a = document.createElement('a');
    a.id = id;
    a.className = 'os-skip';
    a.href = '#';
    a.textContent = text;
    a.addEventListener('click', event => { event.preventDefault(); go(); });
    document.body.prepend(a);
  }
}

let wmRef = null;
function focusDesktop() {
  const id = wmRef?.focusedId();
  if (id) wmRef.focus(id);
  else document.querySelector('#empty-hint button:not([hidden])')?.focus();
}
function focusTaskbar() {
  const target = document.querySelector('#window-tabs .wtab.active') ?? document.querySelector('#window-tabs button') ?? $('dock-toggle');
  target?.focus();
}

// The Escape-to-close palette is a modal: Tab stays inside, and the page behind is inert.
function mountPaletteModal() {
  const palette = $('cmd-palette');
  if (!palette) return;
  palette.setAttribute('aria-modal', 'true');
  const input = $('palette-input');
  input?.setAttribute('aria-controls', 'palette-list');
  $('palette-list')?.setAttribute('role', 'listbox');
  $('palette-list')?.setAttribute('aria-label', 'Results');
  palette.addEventListener('keydown', event => {
    if (event.key !== 'Tab') return;
    const items = [...palette.querySelectorAll('input, button')].filter(n => !n.hidden && !n.disabled);
    if (!items.length) return;
    const first = items[0], last = items.at(-1);
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
  });
}

/**
 * Wire it all up. `wm`:
 *   list() → [{ id, title }] in taskbar order · focusedId() · focus(id) moves focus into the window
 *   maximize(id) · minimize(id) · move(id, 'left'|'right') → false when there is one pane
 *   close(id) → false when not allowed · fit() · openPalette() · tab(id) → its taskbar button
 */
// The Welcome guide sits outside the window manager. Its shortcut opens it with focus inside, and
// however it closes (the shortcut, Escape, its own buttons), focus that would fall to <body> goes
// back to where it was before, or to the Welcome button in the taskbar.
let beforeWelcome = null;
export function toggleWelcome(doc = document) {
  const welcome = doc.getElementById('welcome'), tour = doc.getElementById('open-tour');
  if (!welcome || !tour) return false;
  const opening = welcome.hidden;
  if (opening) beforeWelcome = doc.activeElement;
  tour.click();
  if (opening && !welcome.hidden) {
    if (!welcome.hasAttribute('tabindex')) welcome.setAttribute('tabindex', '-1');
    welcome.focus({ preventScroll: true });
  }
  return true;
}
export function welcomeClosed(doc = document) {
  const welcome = doc.getElementById('welcome');
  if (!welcome?.hidden) return;
  const back = beforeWelcome?.isConnected && beforeWelcome !== doc.body ? beforeWelcome : doc.getElementById('open-tour');
  beforeWelcome = null;
  const active = doc.activeElement;
  if (active && active !== doc.body && !welcome.contains(active)) return;
  back?.focus?.();
}
function mountWelcomeFocus() {
  const welcome = $('welcome');
  if (!welcome || typeof MutationObserver !== 'function') return;
  new MutationObserver(() => welcomeClosed()).observe(welcome, { attributes: true, attributeFilter: ['hidden'] });
}

export function mountDesktopA11y(wm) {
  wmRef = wm;
  const desktop = $('desktop');
  const keys = desktopShortcuts();
  const resize = mountSplit(desktop, wm);
  mountTaskbarArrows();
  mountSkipLinks();
  mountPaletteModal();
  mountWelcomeFocus();
  const withFocused = fn => () => {
    const id = wm.focusedId();
    if (!id) { announce('No window is open'); return; }
    fn(id);
  };
  const cycle = step => () => {
    const list = wm.list();
    if (!list.length) { announce('No window is open'); return; }
    const at = list.findIndex(w => w.id === wm.focusedId());
    const next = list[(at + step + list.length) % list.length];
    wm.focus(next.id);
    announce(`${next.title}, window ${list.indexOf(next) + 1} of ${list.length}`);
  };
  const actions = {
    palette: () => wm.openPalette(),
    apps: () => $('dock-toggle')?.click(),
    help: () => { if (!document.querySelector('dialog.os-dialog[open]')) showShortcutHelp(keys); },
    taskbar: focusTaskbar,
    welcome: () => toggleWelcome(),
    'window-next': cycle(1),
    'window-previous': cycle(-1),
    'window-left': withFocused(id => { if (wm.move(id, 'left') === false) announce('Open a second window to use both panes'); }),
    'window-right': withFocused(id => { if (wm.move(id, 'right') === false) announce('Open a second window to use both panes'); }),
    'split-narrower': () => resize(-SPLIT_STEP),
    'split-wider': () => resize(SPLIT_STEP),
    'window-maximize': withFocused(id => wm.maximize(id)),
    'window-minimize': withFocused(id => {
      const title = wm.list().find(w => w.id === id)?.title ?? 'Window';
      wm.minimize(id);
      announce(`${title} minimized. Alt+Shift+T to reach the taskbar.`);
    }),
    'window-close': withFocused(id => { if (wm.close(id) === false) announce('You cannot close this window'); }),
  };
  for (let n = 1; n <= 9; n++) actions[`window-${n}`] = () => { const win = wm.list()[n - 1]; if (win) wm.focus(win.id); };
  return registerDesktopKeys(keys, actions);
}
