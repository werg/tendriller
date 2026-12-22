// Keyboard and screen-reader access to the Desktop's window manager: the Alt+Shift keys
// (desktop-keys.mjs) wired to the windows, a keyboard-operable split divider, arrow keys along
// the taskbar, skip links, the shortcut help, and the close and minimise animations.
// page.mjs passes `wm`, a handful of window-manager functions; this module touches no state.
import { announce, reducedMotion } from './desktop-design.mjs';
import { desktopShortcuts, registerDesktopKeys, showShortcutHelp } from './desktop-keys.mjs';

/**
 * The window-manager functions page.mjs passes (see `mountDesktopA11y`).
 * @typedef {object} WindowManager
 * @property {() => { id: string, title?: string }[]} list
 * @property {() => string | null | undefined} focusedId
 * @property {(id: string) => unknown} focus
 * @property {(id: string) => unknown} maximize
 * @property {(id: string) => unknown} minimize
 * @property {(id: string, side: 'left' | 'right') => unknown} move
 * @property {(id: string) => unknown} close
 * @property {() => unknown} fit
 * @property {() => unknown} openPalette
 */

/** @param {string} id @returns {PageElement} */
const $ = id => /** @type {PageElement} */ (document.getElementById(id));
const SPLIT_MIN = 25, SPLIT_MAX = 75, SPLIT_STEP = 5;

// Windows closed from the keyboard (`refocusWhenGone`): id -> until when focus follows their close
/** @type {Map<string, number>} */
const refocusAsked = new Map();

/**
 * A window closed from the keyboard: when the window manager removes it (`removeWindowAnimated`;
 * a shared window goes only once the Shared VM agrees, after focus has fallen to the page), focus
 * goes to the window now in front, unless something took it meanwhile. Asked once per close; a
 * close that never happens (the Shared VM refused it) is forgotten after `within` ms.
 */
export function refocusWhenGone(/** @type {string | number} */ id, { within = 30_000, now = Date.now() } = {}) {
  for (const [asked, until] of refocusAsked) if (until < now) refocusAsked.delete(asked);
  refocusAsked.set(String(id), now + within);
}

/**
 * Fade and shrink a closing window, then remove it (at once when motion is reduced): the window
 * manager's one way to take a window away. `doc`, `refocus` and `now` are a test's.
 * @param {HTMLElement} el
 * @param {{ doc?: Document, refocus?: () => unknown, now?: number }} [options]
 */
export function removeWindowAnimated(el, { doc = document, refocus = focusDesktop, now = Date.now() } = {}) {
  const id = el.dataset?.winId;
  const followed = id !== undefined && (refocusAsked.get(id) ?? -1) >= now;
  if (id !== undefined) refocusAsked.delete(id);
  // Focus inside a closing window moves to the window now in front, or the desktop; so does focus
  // that fell to the page when the window was closed from the keyboard
  if (el.contains(doc.activeElement)) setTimeout(refocus);
  else if (followed) setTimeout(() => { if (!doc.activeElement || doc.activeElement === doc.body) refocus(); });
  if (reducedMotion(doc) || !el.isConnected || el.hidden || !el.animate) { el.remove(); return; }
  el.classList.add('os-closing');
  const done = () => el.remove();
  el.addEventListener('animationend', done, { once: true });
  setTimeout(done, 400);
}

/** A ghost of the window glides into its taskbar button (skipped when motion is reduced). */
export function animateMinimize(/** @type {Element | null | undefined} */ el, /** @type {Element | null | undefined} */ tab) {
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
export function splitPercent(/** @type {HTMLElement} */ desktop) {
  const value = parseFloat(desktop.style.getPropertyValue('--split-left'));
  return Number.isFinite(value) ? value : 50;
}
export const nextSplit = (/** @type {number} */ current, /** @type {number} */ delta) => Math.max(SPLIT_MIN, Math.min(SPLIT_MAX, Math.round((current + delta) / SPLIT_STEP) * SPLIT_STEP));

function mountSplit(/** @type {HTMLElement} */ desktop, /** @type {WindowManager} */ wm) {
  // A focusable separator (index.html) whose value is the left pane's width
  const handle = $('split-resizer');
  if (!handle) return () => {};
  handle.setAttribute('aria-valuemin', String(SPLIT_MIN));
  handle.setAttribute('aria-valuemax', String(SPLIT_MAX));
  const paint = () => {
    const value = splitPercent(desktop);
    handle.setAttribute('aria-valuenow', String(Math.round(value)));
    handle.setAttribute('aria-valuetext', `Left pane ${Math.round(value)}%`);
  };
  const set = (/** @type {number} */ value) => {
    desktop.style.setProperty('--split-left', `${value}%`);
    paint();
    wm.fit();
  };
  handle.addEventListener('keydown', event => {
    /** @type {Record<string, number>} */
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
  return (/** @type {number} */ value) => set(nextSplit(splitPercent(desktop), value));
}

/**
 * Where an arrow key moves focus in a row (`orientation: 'horizontal'`: tabs, a toolbar) or a
 * column (`'vertical'`: a menu) of `count` items, from index `at` (-1: none focused yet). Wraps at
 * the ends; Home and End jump to them. Null when `key` moves nothing.
 * @param {string} key
 * @param {number} at
 * @param {number} count
 * @param {{ orientation?: string }} [options]
 */
export function rovingTarget(key, at, count, { orientation = 'horizontal' } = {}) {
  if (!(count > 0)) return null;
  const [back, forward] = orientation === 'vertical' ? ['ArrowUp', 'ArrowDown'] : ['ArrowLeft', 'ArrowRight'];
  if (key === 'Home') return 0;
  if (key === 'End') return count - 1;
  if (key === forward) return at < 0 ? 0 : (at + 1) % count;
  if (key === back) return at < 0 ? count - 1 : (at - 1 + count) % count;
  return null;
}

/**
 * The `right` offset (px) of a status-bar popover `width` px wide in a view `viewport` px wide:
 * under its trigger's right edge (`triggerRight`, or the view's edge when the trigger is hidden),
 * moved left no further than keeps the whole popover `margin` inside the view.
 * @param {{ viewport: number, triggerRight?: number, width: number, margin?: number }} options
 */
export function popoverRight({ viewport, triggerRight, width, margin = 8 }) {
  const under = triggerRight !== undefined && Number.isFinite(triggerRight) && triggerRight > 0 ? viewport - triggerRight - margin : margin;
  const most = Math.max(margin, viewport - width - margin);
  return Math.round(Math.max(margin, Math.min(under, most)));
}

/** The words the session chip shows for its mode (the chip's label span). */
export const sessionChipLabel = (/** @type {unknown} */ shared) => (shared ? 'Shared VM' : 'Private VM');

/**
 * The session chip's accessible name. WCAG 2.5.3 (Label in Name): it contains the words the chip
 * shows, in their order, so a person who says what they see ("Shared VM", "Share") reaches it
 * and a screen reader says what the eye reads first. A Private VM chip also shows its Share cue,
 * so the name carries "Private VM · Share"; the detail the dot and avatars carry follows: how many
 * are here, and a degraded connection. The avatars' initials are drawn by CSS (they are not words
 * of the label, and a checker that counts hidden decoration would find them missing here).
 * @param {{ shared?: unknown, online?: number, cap?: number | null, degraded?: string }} [options]
 */
export function sessionChipName({ shared, online = 1, cap = null, degraded = '' } = {}) {
  const here = `${online}${cap ? ` of ${cap}` : ''} ${online === 1 && !cap ? 'person' : 'people'} here`;
  return [shared ? `${sessionChipLabel(true)} · ${here}` : `${sessionChipLabel(false)} · Share · saved in this browser`,
    degraded ? `connection: ${degraded}` : ''].filter(Boolean).join(' · ');
}

// What a popover focuses when it opens: its first button or link, never a text field (a phone
// would raise its keyboard over the popover). Its [autofocus] element, if any, comes first.
const FIRST_FOCUS = '[autofocus], button, [href], select, summary, [role=tab][aria-selected=true], [tabindex="0"]';
function firstFocusable(/** @type {Element} */ root) {
  return /** @type {HTMLElement[]} */ ([...root.querySelectorAll(FIRST_FOCUS)]).find(node => !('disabled' in node && node.disabled) && node.tabIndex >= 0
    && !node.closest('[hidden], [inert]') && node.getClientRects().length > 0) ?? null;
}

/**
 * The status bar's popovers (session, agent, settings, refused changes): announced as dialogs,
 * their triggers say whether they are open (aria-expanded, also on a button that opens one from
 * script, like the desktop name), focus moves inside on open, and returns to the trigger when a
 * popover closes with focus inside it. Escape and a click outside close them (native popover).
 */
export function mountStatusPopovers(doc = document) {
  for (const pop of /** @type {NodeListOf<HTMLElement>} */ (doc.querySelectorAll('.sb-pop[popover]:not([popover=manual])'))) {
    if (pop.dataset.a11y) continue;
    pop.dataset.a11y = 'on';
    if (!pop.hasAttribute('role')) pop.setAttribute('role', 'dialog');
    const triggers = () => [...doc.querySelectorAll(`[popovertarget="${CSS.escape(pop.id)}"]`)];
    for (const trigger of triggers()) {
      trigger.setAttribute('aria-haspopup', 'dialog');
      trigger.setAttribute('aria-expanded', 'false');
    }
    /** @type {Element | null} */
    let opener = null;
    /** @type {Element[]} */
    let expanded = [];
    pop.addEventListener('beforetoggle', /** @param {Event & { newState?: string }} event */ event => {
      if (event.newState === 'open') opener = doc.activeElement && doc.activeElement !== doc.body ? doc.activeElement : null;
    });
    pop.addEventListener('toggle', /** @param {Event & { newState?: string }} event */ event => {
      const open = event.newState === 'open';
      if (open) expanded = [...new Set(opener?.matches?.('[aria-haspopup]') ? [...triggers(), opener] : triggers())];
      for (const trigger of expanded) trigger.setAttribute('aria-expanded', String(open));
      if (open) {
        if (!pop.contains(doc.activeElement)) firstFocusable(pop)?.focus({ preventScroll: true });
        return;
      }
      // Escape and light dismiss restore focus natively; a popover closed from script with focus inside does
      // not. Back to the opener, or its status-bar button when the opener has gone (a menu item, say).
      const active = doc.activeElement;
      if (!active || active === doc.body || pop.contains(active)) {
        const shown = (/** @type {Element | null} */ node) => node?.isConnected && node.getClientRects().length > 0;
        /** @type {HTMLElement | undefined} */ ([opener, ...triggers()].find(shown))?.focus({ preventScroll: true });
      }
      opener = null;
      expanded = [];
    });
  }
}

/**
 * A tab list (role=tablist): one Tab stop, the selected tab; Left and Right (Home, End) select the
 * next tab and focus it. Selecting is the tab's click, so the page's own handler shows its panel;
 * whoever changes aria-selected, the Tab stop follows it.
 */
export function mountTablist(/** @type {HTMLElement | null} */ list, doc = document) {
  if (!list || list.dataset.keys) return;
  list.dataset.keys = 'on';
  const tabs = () => /** @type {HTMLButtonElement[]} */ ([...list.querySelectorAll('[role=tab]')]).filter(tab => !tab.hidden && !tab.disabled);
  const sync = () => { for (const tab of tabs()) tab.tabIndex = tab.getAttribute('aria-selected') === 'true' ? 0 : -1; };
  list.addEventListener('keydown', event => {
    const all = tabs();
    const to = rovingTarget(event.key, all.indexOf(/** @type {HTMLButtonElement} */ (doc.activeElement)), all.length, { orientation: list.getAttribute('aria-orientation') ?? 'horizontal' });
    if (to === null) return;
    event.preventDefault();
    all[to].click();
    all[to].focus();
  });
  new MutationObserver(sync).observe(list, { subtree: true, attributes: true, attributeFilter: ['aria-selected', 'hidden', 'disabled'] });
  sync();
}

/**
 * A menu shown by toggling `hidden` (role=menu with menuitems): Up and Down (Home, End) move
 * between items, focus leaving the menu closes it, and when it closes with focus inside or lost,
 * focus returns to where it was before the menu took it.
 */
export function mountMenuKeys(/** @type {HTMLElement | null} */ menu, doc = document) {
  if (!menu || menu.dataset.keys) return;
  menu.dataset.keys = 'on';
  /** @type {HTMLElement | null} */
  let before = null;
  menu.addEventListener('focusin', event => {
    if (event.relatedTarget && !menu.contains(/** @type {Node} */ (event.relatedTarget))) before = /** @type {HTMLElement} */ (event.relatedTarget);
  });
  menu.addEventListener('focusout', event => {
    if (event.relatedTarget && !menu.contains(/** @type {Node} */ (event.relatedTarget))) menu.hidden = true;
  });
  menu.addEventListener('keydown', event => {
    const items = /** @type {HTMLButtonElement[]} */ ([...menu.querySelectorAll('[role^=menuitem]')]).filter(item => !item.hidden && !item.disabled);
    const to = rovingTarget(event.key, items.indexOf(/** @type {HTMLButtonElement} */ (doc.activeElement)), items.length, { orientation: 'vertical' });
    if (to === null) return;
    event.preventDefault();
    items[to].focus();
  });
  new MutationObserver(() => {
    if (!menu.hidden) return;
    const active = doc.activeElement;
    if (before?.isConnected && (!active || active === doc.body || menu.contains(active))) before.focus({ preventScroll: true });
    before = null;
  }).observe(menu, { attributes: true, attributeFilter: ['hidden'] });
}

// The taskbar's buttons a person can reach: pinned apps and window buttons alike, without the
// hidden ones (Chat outside a Shared VM, idle pins on a phone, which CSS hides)
function taskbarButtons(doc = document) {
  return [...(doc.getElementById('window-tabs')?.querySelectorAll('button') ?? [])]
    .filter(button => !button.hidden && button.getClientRects().length > 0);
}

// Left and Right move along the taskbar (a toolbar, index.html); Home and End jump to the ends.
function mountTaskbarArrows() {
  $('window-tabs')?.addEventListener('keydown', event => {
    const buttons = taskbarButtons();
    const at = buttons.indexOf(/** @type {HTMLButtonElement} */ (document.activeElement));
    if (at < 0) return;
    const to = rovingTarget(event.key, at, buttons.length);
    if (to === null) return;
    event.preventDefault();
    buttons[to].focus();
  });
}

function mountSkipLinks() {
  if ($('os-skip-windows')) return;
  /** @type {Array<[string, string, () => void]>} */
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

/** @type {WindowManager | null} */
let wmRef = null;
function focusDesktop() {
  const id = wmRef?.focusedId();
  if (id) /** @type {WindowManager} it named the window */ (wmRef).focus(id);
  else /** @type {HTMLElement | null} */ (document.querySelector('#empty-hint button:not([hidden])'))?.focus();
}
/** Focus the taskbar: its current window's button, else its first shown button, else Apps. */
export function focusTaskbar(doc = document) {
  const buttons = taskbarButtons(doc);
  (buttons.find(button => button.classList.contains('active')) ?? buttons[0] ?? doc.getElementById('dock-toggle'))?.focus();
}

// The Escape-to-close palette is a modal: Tab stays inside, and the page behind is inert.
function mountPaletteModal() {
  const palette = $('cmd-palette');
  if (!palette) return;
  palette.setAttribute('aria-modal', 'true');
  const input = $('palette-input');
  // A combobox: focus stays in the search field, the arrow keys move the selected result
  // (dock.mjs sets aria-activedescendant), and the results are options, not Tab stops.
  input?.setAttribute('role', 'combobox');
  input?.setAttribute('aria-expanded', 'true');
  input?.setAttribute('aria-autocomplete', 'list');
  input?.setAttribute('aria-controls', 'palette-list');
  input?.setAttribute('aria-label', input.getAttribute('aria-label') ?? 'Search apps, windows, actions and files');
  $('palette-list')?.setAttribute('role', 'listbox');
  $('palette-list')?.setAttribute('aria-label', 'Results');
  palette.addEventListener('keydown', event => {
    if (event.key !== 'Tab') return;
    const items = /** @type {Array<HTMLInputElement | HTMLButtonElement>} */ ([...palette.querySelectorAll('input, button')]).filter(n => !n.hidden && !n.disabled && n.tabIndex >= 0);
    if (!items.length) return;
    // Tab cycles inside, also from a result a click focused
    event.preventDefault();
    const at = items.indexOf(/** @type {HTMLInputElement | HTMLButtonElement} */ (document.activeElement));
    items[at < 0 ? 0 : (at + (event.shiftKey ? -1 : 1) + items.length) % items.length].focus();
  });
}

// The Welcome guide sits outside the window manager. Its shortcut opens it with focus inside, and
// however it closes (the shortcut, Escape, its own buttons), focus that would fall to <body> goes
// back to where it was before, or to the Welcome button in the taskbar.
/** @type {Element | null} */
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
  /** @type {HTMLElement | null} */ (back)?.focus?.();
}
function mountWelcomeFocus() {
  const welcome = $('welcome');
  if (!welcome || typeof MutationObserver !== 'function') return;
  new MutationObserver(() => welcomeClosed()).observe(welcome, { attributes: true, attributeFilter: ['hidden'] });
}

/**
 * Wire it all up. `wm`:
 *   list() → [{ id, title }] in taskbar order · focusedId() · focus(id) moves focus into the window
 *   maximize(id) · minimize(id) · move(id, 'left'|'right') → false when there is one pane
 *   close(id) → false when not allowed · fit() · openPalette()
 * @param {WindowManager} wm
 */
export function mountDesktopA11y(wm) {
  wmRef = wm;
  const desktop = $('desktop');
  const keys = desktopShortcuts();
  const resize = mountSplit(desktop, wm);
  mountTaskbarArrows();
  mountSkipLinks();
  mountPaletteModal();
  mountWelcomeFocus();
  mountStatusPopovers();
  mountTablist(document.querySelector('#settings-pop [role=tablist]'));
  mountMenuKeys($('desk-context-menu'));
  const withFocused = (/** @type {(id: string) => unknown} */ fn) => () => {
    const id = wm.focusedId();
    if (!id) { announce('No window is open'); return; }
    fn(id);
  };
  const cycle = (/** @type {number} */ step) => () => {
    const list = wm.list();
    if (!list.length) { announce('No window is open'); return; }
    const at = list.findIndex(w => w.id === wm.focusedId());
    const next = list[(at + step + list.length) % list.length];
    wm.focus(next.id);
    announce(`${next.title}, window ${list.indexOf(next) + 1} of ${list.length}`);
  };
  /** @type {Record<string, () => unknown>} */
  const actions = {
    palette: () => wm.openPalette(),
    apps: () => $('dock-toggle')?.click(),
    help: () => { if (!document.querySelector('dialog.os-dialog[open]')) showShortcutHelp(keys); },
    taskbar: () => focusTaskbar(),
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
    'window-close': withFocused(id => {
      if (wm.close(id) === false) { announce('You cannot close this window'); return; }
      refocusWhenGone(id);
    }),
  };
  // Alt+N is the Nth window button in the taskbar (a running pinned app counts where its pin is)
  const taskbarWindow = (/** @type {number} */ n) => {
    const ids = [...document.querySelectorAll('#window-tabs .wtab[data-tab-win-id]')]
      .map(tab => /** @type {HTMLElement} */ (tab).dataset.tabWinId).filter(id => id !== 'welcome');
    const known = new Set(wm.list().map(win => win.id));
    return ids.length ? (known.has(/** @type {string} */ (ids[n - 1])) ? ids[n - 1] : null) : wm.list()[n - 1]?.id ?? null;
  };
  for (let n = 1; n <= 9; n++) actions[`window-${n}`] = () => { const id = taskbarWindow(n); if (id) wm.focus(id); };
  return registerDesktopKeys(keys, actions);
}
