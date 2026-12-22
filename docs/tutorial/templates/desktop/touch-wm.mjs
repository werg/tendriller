// The window manager on touch screens and phones. The Desktop tiles at most two windows; under
// 860 px it shows one at a time (page.mjs). On top of that, for fingers:
// - Drag a window's title bar onto the other pane to swap them (HTML drag and drop, which the
//   mouse uses, does not start from a touch).
// - On a phone, swipe the title bar left or right to go to the next or previous window, as the
//   taskbar tabs would.
// - The soft keyboard: `--os-keyboard` is how much of the layout it covers (iOS overlays it
//   instead of resizing), and the focused input is kept in view.
// Taps, close and maximize are ordinary buttons. A mouse keeps its own behaviour.
//
//   swipeDirection(dx, dy)          'next' | 'previous' | null for a finished swipe
//   keyboardInset(viewport, height) the part of the layout the soft keyboard covers, in px
//   focusesInput(asked, { touch })  whether showing a window puts the caret in its terminal
//   mountTouchWm({ desktop, swap, focus })  install once; `swap(sourceId, targetId)` swaps two panes,
//                                    `focus(id)` shows the window a phone swipe goes to

const DRAG_START = 10;   // px a finger moves before a press becomes a drag
const SWIPE_MIN = 64;    // px a swipe travels to switch windows

/**
 * Whether showing a window (opening it, a swipe, its taskbar button, the palette) puts the caret
 * in its terminal, as `asked`. On a touch screen it never does: the caret raises the soft
 * keyboard and the key bar over the one window on screen, so only the person's own tap into the
 * terminal does that. With a mouse or a keyboard the caret follows the window as asked.
 */
export function focusesInput(/** @type {unknown} */ asked, { touch = false } = {}) {
  return Boolean(asked) && !touch;
}

/** Which way a finished title-bar swipe goes: mostly sideways and far enough, else null. */
export function swipeDirection(/** @type {number} */ dx, /** @type {number} */ dy) {
  if (Math.abs(dx) < SWIPE_MIN || Math.abs(dx) < 2 * Math.abs(dy)) return null;
  return dx < 0 ? 'next' : 'previous';
}

/**
 * How many px of the layout viewport the soft keyboard covers: the layout height minus the
 * visual viewport's bottom edge. Zero when the browser resizes the layout instead (Android with
 * `interactive-widget=resizes-content`) or nothing covers it; small differences are zoom noise.
 * @param {{ height?: number, offsetTop?: number, scale?: number }} viewport
 * @param {number} layoutHeight
 */
export function keyboardInset({ height, offsetTop = 0, scale = 1 } = {}, layoutHeight) {
  if (height === undefined || !Number.isFinite(height) || !Number.isFinite(layoutHeight) || scale > 1.01) return 0;
  const covered = Math.round(layoutHeight - (height + offsetTop));
  return covered > 40 ? covered : 0;
}

// A single pane can split. A drop onto an existing tile replaces or swaps the whole tile.
export function tileDropSide(/** @type {number} */ x, /** @type {{ left: number, width: number }} */ pane, /** @type {string} */ split, /** @type {boolean} */ canSplit) {
  if (!canSplit) return '';
  const divider = Math.max(260, pane.width * parseFloat(split) / 100);
  return x < pane.left + divider ? 'left' : 'right';
}

/**
 * Install the touch behaviours. Returns `{ destroy }`.
 * @param {{ desktop: HTMLElement, swap: (source: string, target: string) => unknown, focus: (id: string) => unknown, doc?: Document, win?: Window }} options
 */
export function mountTouchWm({ desktop, swap, focus, doc = document, win = window }) {
  /** @type {(() => void)[]} */
  const offs = [];
  /**
   * @template {Event} E
   * @param {EventTarget} target
   * @param {string} type
   * @param {(event: E) => void} fn
   * @param {AddEventListenerOptions} [options]
   */
  const on = (target, type, fn, options) => { const listener = /** @type {EventListener} */ (fn); target.addEventListener(type, listener, options); offs.push(() => target.removeEventListener(type, listener, options)); };
  // One query for the page's life: it says whether the layout is a phone's at each move
  const phone = win.matchMedia?.('(max-width: 860px)') ?? null;
  const narrow = () => Boolean(phone?.matches);
  /** @type {{ id: string | undefined, source: HTMLElement, x: number, y: number, moving: boolean, target: HTMLElement | null, pointerId: number, bar: HTMLElement } | null} */
  let drag = null;

  const windowAt = (/** @type {number} */ x, /** @type {number} */ y) => /** @type {HTMLElement | null} */ (doc.elementFromPoint(x, y)?.closest?.('.wm-window') ?? null);
  const clearOver = () => { for (const el of desktop.querySelectorAll('.wm-window.drag-over')) el.classList.remove('drag-over'); };

  on(desktop, 'pointerdown', (/** @type {PointerEvent} */ event) => {
    if (event.pointerType === 'mouse' || !event.isPrimary) return;
    const pressed = /** @type {Element} */ (event.target);
    const bar = /** @type {HTMLElement | null} */ (pressed.closest?.('.wm-titlebar'));
    // A swipe may start on a title-bar button (on a phone they fill most of the bar): a tap still
    // presses it, a swipe does not (the click after it is swallowed)
    if (!bar || pressed.closest('input, select, textarea, a')) return;
    const source = /** @type {HTMLElement | null} */ (bar.closest('.wm-window'));
    if (!source) return;
    drag = { id: source.dataset.winId, source, x: event.clientX, y: event.clientY, moving: false, target: null, pointerId: event.pointerId, bar };
  });
  on(desktop, 'pointermove', (/** @type {PointerEvent} */ event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
    if (!drag.moving) {
      if (Math.hypot(dx, dy) < DRAG_START) return;
      drag.moving = true;
      try { drag.bar.setPointerCapture?.(event.pointerId); } catch { /* A synthetic or ended pointer. */ }
      drag.source.classList.add('touch-dragging');
    }
    if (narrow()) {
      drag.source.style.setProperty('--swipe-x', `${Math.round(dx)}px`);
      return;
    }
    const over = windowAt(event.clientX, event.clientY);
    const target = over && over !== drag.source ? over : null;
    if (target !== drag.target) { clearOver(); target?.classList.add('drag-over'); drag.target = target; }
  });
  const finish = (/** @type {PointerEvent} */ event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    const { moving, source, target, id, x, y } = drag;
    drag = null;
    source.classList.remove('touch-dragging');
    source.style.removeProperty('--swipe-x');
    clearOver();
    if (!moving || event.type === 'pointercancel') return;
    if (narrow()) {
      const way = swipeDirection(event.clientX - x, event.clientY - y);
      if (way) switchWindow(way);
    } else if (target?.dataset.winId && id) swap(id, target.dataset.winId);
    swallowClick();
  };
  // The click a finished drag would send to the button it started on
  function swallowClick() {
    const swallow = (/** @type {Event} */ event) => { event.preventDefault(); event.stopPropagation(); };
    doc.addEventListener('click', swallow, { capture: true, once: true });
    // A touch click follows its pointerup within a frame or two; a later tap is a new one
    setTimeout(() => doc.removeEventListener('click', swallow, { capture: true }), 300);
  }
  on(desktop, 'pointerup', finish);
  on(desktop, 'pointercancel', finish);

  // The taskbar's window buttons are the order windows switch in: an idle pin would launch an app
  // and Welcome is not a window to swipe to
  function switchWindow(/** @type {'next' | 'previous'} */ way) {
    const tabs = [.../** @type {NodeListOf<HTMLButtonElement>} */ (doc.querySelectorAll('#window-tabs .wtab[data-tab-win-id]'))]
      .filter(tab => !tab.hidden && !tab.disabled && tab.dataset.tabWinId !== 'welcome');
    const at = tabs.findIndex(tab => tab.classList.contains('active'));
    if (at < 0 || tabs.length < 2) return;
    const to = tabs[(at + (way === 'next' ? 1 : tabs.length - 1)) % tabs.length];
    // Focus its window: a click on a stacked button (two terminals) would open the stack's menu
    focus(/** @type {string} the selector asks for it */ (to.dataset.tabWinId));
  }

  // The soft keyboard: publish the covered height, and keep the focused field above it.
  const vv = win.visualViewport;
  if (vv) {
    let last = -1;
    const update = () => {
      const inset = keyboardInset(vv, win.innerHeight);
      if (inset === last) return;
      last = inset;
      doc.documentElement.style.setProperty('--os-keyboard', `${inset}px`);
      doc.documentElement.classList.toggle('keyboard-open', inset > 0);
      const field = doc.activeElement;
      if (inset > 0 && field?.matches?.('input, textarea, [contenteditable]')) {
        win.requestAnimationFrame(() => field.scrollIntoView?.({ block: 'nearest' }));
      }
    };
    on(vv, 'resize', update);
    on(vv, 'scroll', update);
    update();
  }
  return { destroy() { for (const off of offs.splice(0)) off(); } };
}
