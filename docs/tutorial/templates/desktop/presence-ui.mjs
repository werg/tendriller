// Who is where, drawn on the Desktop: the other viewers' pointers over a shared window, a "typing"
// line under the shared terminal, and avatars in each window's title bar (who has it open, a ring
// for who has it focused). The live state comes from the window's group
// (kit helpers/live-presence.mjs over helpers/window-group.mjs); the title-bar avatars come from
// the page's presence. Nothing here is simulated: with nobody else here it draws nothing.
import { attachLivePresence, presenceColor, presenceInitials, readPresencePayload } from '@tendriller/kit/helpers/live-presence';

/** Someone who has a window open. @typedef {{ device: string, label?: string | null, kind?: string }} Viewer */
/** @typedef {ReturnType<typeof attachLivePresence>} LivePresence */
/** Another viewer's live state. @typedef {{ key: string, label: string, color: string, cell?: unknown, at?: readonly number[] | null, on?: unknown, typing?: unknown }} LiveViewer */

const reducedMotion = () => globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
const SVG_NS = 'http://www.w3.org/2000/svg';

function cursorEl(/** @type {LiveViewer} */ viewer) {
  const el = document.createElement('div');
  el.className = 'live-cursor';
  el.dataset.viewer = viewer.key;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', 'M1 1l5.5 13 1.8-5.7L14 6.5z');
  svg.append(path);
  const tag = document.createElement('span');
  el.append(svg, tag);
  return el;
}

/** One avatar: initials on the person's colour, their name as its accessible label. */
export function avatarEl(/** @type {{ device: string, label: string, focused?: boolean }} */ { device, label, focused = false }) {
  const el = document.createElement('span');
  el.className = `live-avatar${focused ? ' focused' : ''}`;
  el.style.setProperty('--who', presenceColor(device));
  el.textContent = presenceInitials(label);
  el.title = focused ? `${label} (using this window)` : label;
  el.setAttribute('role', 'img');
  el.setAttribute('aria-label', el.title);
  return el;
}

/**
 * Title-bar avatars of a window: `viewers` (kit presenceViewers: who has it open), a ring for the
 * devices in `focused`. At most four, then "+n".
 */
export function renderWindowAvatars(/** @type {HTMLElement} */ host, /** @type {readonly Viewer[]} */ viewers, /** @type {Set<unknown>} */ focused = new Set()) {
  const shown = viewers.slice(0, 4).map(person => avatarEl({ device: person.device, label: person.label ?? (person.kind === 'agent' ? 'Agent' : 'Visitor'), focused: focused.has(person.device) }));
  if (viewers.length > 4) {
    const more = document.createElement('span');
    more.className = 'live-avatar more';
    more.textContent = `+${viewers.length - 4}`;
    shown.push(more);
  }
  host.replaceChildren(...shown);
  host.hidden = !viewers.length;
  host.title = viewers.length ? `Also here: ${viewers.map(p => p.label ?? 'Visitor').join(', ')}` : '';
}

/**
 * Live presence in shared window `body`: this tab's pointer (and its typing in a shell) goes to the
 * window's group, the others' are drawn over the body. `group` is the window's
 * `joinWindowGroup(...)`. `kind` is the window kind ('terminal' shares what is typed in its command
 * line; 'tui' shares only that someone is typing). Returns `{ destroy() }`.
 */
// This visitor's name, as its live presence shows it (the newest window that mounted presence)
/** @type {string | (() => string) | null | undefined} */
let selfLabel = null;
export function myLabel() {
  try { return String((typeof selfLabel === 'function' ? selfLabel() : selfLabel) ?? '').slice(0, 48) || null; } catch { return null; }
}

/**
 * @param {HTMLElement} body
 * @param {{ group?: ReturnType<typeof import('@tendriller/kit/helpers/window-group').joinWindowGroup> | null, tabId: string, label?: string | (() => string), kind?: string }} options
 */
export function mountWindowPresence(body, { group, tabId, label, kind }) {
  selfLabel = label;
  if (!group?.signals) return { destroy() {} };
  const stop = new AbortController();
  const layer = document.createElement('div');
  layer.className = 'live-layer';
  layer.setAttribute('aria-hidden', 'true');
  const typingLine = document.createElement('div');
  typingLine.className = 'live-typing';
  typingLine.hidden = true;
  const keepAttached = () => {
    if (stop.signal.aborted) return;
    if (getComputedStyle(body).position === 'static') body.style.position = 'relative';
    if (layer.parentNode !== body) body.append(layer);
    if (typingLine.parentNode !== body) body.append(typingLine);
  };
  keepAttached();
  const bodyObserver = typeof MutationObserver === 'function' ? new MutationObserver(keepAttached) : null;
  bodyObserver?.observe(body, { childList: true });
  stop.signal.addEventListener('abort', () => bodyObserver?.disconnect(), { once: true });
  /** @type {Map<string, HTMLElement>} */
  const cursors = new Map();

  function draw(/** @type {readonly LiveViewer[]} */ list) {
    keepAttached();
    const seen = new Set();
    const canvas = body.querySelector('canvas');
    const target = body.querySelector('[data-presence-target]');
    const area = body.getBoundingClientRect();
    // The app draws what only it can place (an exact cell): it gets every viewer's fields
    const shared = list.map(v => ({ key: v.key, label: v.label, color: v.color, cell: v.cell, at: v.at, on: v.on, typing: v.typing }));
    for (const el of body.querySelectorAll('[data-presence-target]')) el.dispatchEvent(new CustomEvent('live-presence', { detail: shared }));
    for (const viewer of list) {
      // A place the app posted is the app's to draw (it gets the viewers), not a pointer over it
      if (!viewer.at || (viewer.on === 'app' && target)) continue;
      seen.add(viewer.key);
      let el = cursors.get(viewer.key);
      if (!el) { el = cursorEl(viewer); cursors.set(viewer.key, el); layer.append(el); }
      el.style.setProperty('--who', viewer.color);
      /** @type {HTMLSpanElement} cursorEl made it */ (el.querySelector('span')).textContent = viewer.label;
      el.classList.toggle('still', reducedMotion());
      // A point on the drawing surface lands on the same cell here, whatever the window's size
      const box = viewer.on === 'canvas' && canvas ? canvas.getBoundingClientRect() : area;
      const x = box.left - area.left + viewer.at[0] * box.width, y = box.top - area.top + viewer.at[1] * box.height;
      el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
    }
    for (const [key, el] of cursors) if (!seen.has(key)) { el.remove(); cursors.delete(key); }
    const typing = list.filter(viewer => viewer.typing !== null && viewer.typing !== undefined);
    typingLine.hidden = !typing.length;
    typingLine.replaceChildren(...typing.map(viewer => {
      const row = document.createElement('div');
      row.style.setProperty('--who', viewer.color);
      const who = document.createElement('b');
      who.textContent = viewer.label;
      row.append(who, viewer.typing ? ` is typing: ${viewer.typing}` : ' is typing…');
      return row;
    }));
  }

  const live = attachLivePresence(group.signals, {
    tab: tabId, label: /** @type {() => string} it takes a string too */ (label), signal: stop.signal,
    viewers: () => group.isOpen && group.viewers().length > 0,
    onChange: draw,
  });

  // This tab's pointer, relative to the drawing surface when it is over one
  let frame = 0;
  /** @type {{ at: number[], on: string } | null} */
  let last = null;
  const onMove = (/** @type {PointerEvent} */ event) => {
    if (event.pointerType === 'touch' && event.type === 'pointermove' && !event.isPrimary) return;
    const canvas = event.target instanceof Element ? event.target.closest('canvas') : null;
    const box = (canvas && body.contains(canvas) ? canvas : body).getBoundingClientRect();
    if (!box.width || !box.height) return;
    const x = (event.clientX - box.left) / box.width, y = (event.clientY - box.top) / box.height;
    if (x < 0 || x > 1 || y < 0 || y > 1) return;
    last = { at: [Math.round(x * 1000) / 1000, Math.round(y * 1000) / 1000], on: canvas ? 'canvas' : 'body' };
    frame ||= requestAnimationFrame(() => { frame = 0; live.set(last); });
  };
  const onLeave = (/** @type {PointerEvent} */ event) => {
    if (event && Number.isFinite(event.clientX) && Number.isFinite(event.clientY)) {
      const childFrame = body.querySelector('iframe');
      if (childFrame) {
        const rect = childFrame.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0 &&
            event.clientX >= rect.left && event.clientX <= rect.right &&
            event.clientY >= rect.top && event.clientY <= rect.bottom) return;
      }
    }
    if (frame) { cancelAnimationFrame(frame); frame = 0; }
    last = null;
    live.set({ at: null });
  };
  // An app's own presence (app-frame.mjs relays a frame's; an app in the page dispatches it):
  // `{ cell, at, surface }`, `at` in 0..1 of the app's surface (or of `body` when relayed from an iframe).
  // A bad value is dropped here, as every other device would drop it.
  body.addEventListener('app-presence', event => {
    const { cell, at, surface } = /** @type {CustomEvent<{ cell?: unknown, at?: unknown, surface?: unknown } | null>} */ (event).detail ?? {};
    const on = at ? (surface === 'body' ? 'body' : 'app') : null;
    const fields = { ...(cell !== undefined ? { cell: cell ?? null } : {}), ...(at !== undefined ? { at: at ?? null, on } : {}) };
    if (Object.keys(fields).length && readPresencePayload({ v: 1, tab: 'app', n: 0, ...fields })) live.set(fields);
  }, { signal: stop.signal });
  body.addEventListener('pointerenter', onMove, { signal: stop.signal, passive: true });
  body.addEventListener('pointermove', onMove, { signal: stop.signal, passive: true });
  body.addEventListener('pointerdown', onMove, { signal: stop.signal, passive: true });
  body.addEventListener('pointerleave', onLeave, { signal: stop.signal });

  // Typing: a shell shares its command line as it is typed (everyone sees the command run anyway);
  // a full-screen program shares only that someone is typing
  if (kind === 'terminal' || kind === 'tui') {
    /** @type {ReturnType<typeof setTimeout> | undefined} */
    let idle;
    const quiet = () => { clearTimeout(idle); idle = setTimeout(() => live.set({ typing: null }), kind === 'tui' ? 1_500 : 8_000); };
    // The shell's command line (kit xterm-terminal `terminal-line`). Keys that reach a program
    // instead (nano in the terminal, a full-screen app) carry no text: only "is typing".
    let lined = false;
    body.addEventListener('terminal-line', event => {
      lined = true;
      const line = String(/** @type {CustomEvent<{ line?: unknown } | null>} */ (event).detail?.line ?? '');
      live.set({ typing: line ? line.slice(0, 160) : null });
      quiet();
    }, { signal: stop.signal });
    body.addEventListener('keydown', event => {
      if (event.key.length !== 1 || event.ctrlKey || event.metaKey) return;
      lined = false;
      setTimeout(() => { if (!lined && !stop.signal.aborted) { live.set({ typing: '' }); quiet(); } }, 0);
    }, { signal: stop.signal });
    body.addEventListener('focusout', () => { if (kind === 'terminal') live.set({ typing: null }); }, { signal: stop.signal });
    stop.signal.addEventListener('abort', () => clearTimeout(idle), { once: true });
  }

  return {
    /** Someone opened the window: tell them where this tab is now. */
    viewersChanged() { live.announce(); },
    list: () => live.list(),
    destroy() {
      cancelAnimationFrame(frame);
      live.close();
      stop.abort();
      layer.remove();
      typingLine.remove();
    },
  };
}
