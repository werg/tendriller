import { previewOfWrite, showPreview } from '@tendriller/kit/helpers/previews';
// A shared app window someone else opened, shown without loading its app. A visitor sees what the
// window is, its latest step, who signed it and whether this device ran it, and opens the app
// only by choosing to (Open, a tab, a link). The app loads at once for whoever is part of the
// window: the device that opened it, a seated player, or a visitor who already opened it here.

/** @typedef {import('./desktop-store.mjs').DesktopWindow} DesktopWindow */
/** A window's saved step, with who signed it and the fact that saved it. @typedef {import('./shared-points.mjs').SharedPoint & { author?: string, factId?: unknown }} ShownPoint */
/** A mounted window, with what a terminal adds. @typedef {import('./page.mjs').WindowController & { machinePoint?: () => unknown, runCommand?: (command: string) => unknown, note?: (text: string) => unknown }} Pane */
/** @typedef {(author: string | undefined) => string} Who names a key for a person */

const shortId = (/** @type {unknown} */ who) => (typeof who === 'string' && who.length > 16 ? who.slice(0, 8) + '…' : String(who ?? 'someone'));

/**
 * Whether this visitor is part of `win`: it opened it, holds a seat in it, chose to open it here, or it is a lightweight inline app.
 * @param {DesktopWindow | null | undefined} win
 * @param {{ me?: readonly (string | null | undefined)[], opened?: { has(id: string): boolean }, inlineApps?: { has(name: string): boolean } | null }} [options]
 */
export function partOfWindow(win, { me = [], opened = new Set(), inlineApps = null } = {}) {
  if (!win || win.isLocal || win.kind !== 'gui' || win.pkg) return true;
  if (inlineApps?.has?.(win.appName ?? '')) return true;
  if (opened.has(win.id)) return true;
  const mine = new Set(me.filter(Boolean));
  if (win.owner && mine.has(win.owner)) return true;
  return Array.isArray(win.seats) && win.seats.some(seat => seat && mine.has(seat.author));
}

/**
 * The shared windows a viewer chose to open on this device (Open, a tab, a link), remembered in the
 * page's own storage (page-storage.mjs) under that viewer, so a reload never asks again. `viewer()`
 * names who views (null before the session opens: remembered for this page view only), `storage()`
 * is the page's storage (null until it opens). At most `limit` per viewer; the oldest go first.
 * @param {{ storage: () => Pick<Storage, 'getItem' | 'setItem'> | null | undefined, viewer: () => string | null | undefined, limit?: number }} options
 */
export function rememberedOpens({ storage, viewer, limit = 64 }) {
  /** @type {Map<string | null, Set<string>>} */
  const views = new Map();
  /** @type {{ key: string | null, raw: string | null, ids: string[] }} */
  let cached = { key: null, raw: null, ids: [] };
  const keyOf = (/** @type {string} */ who) => 'observed-opened:' + who;
  const stored = (/** @type {string | null} */ who) => {
    const store = who ? storage() : null;
    if (!who || !store) return [];
    const raw = store.getItem(keyOf(who));
    if (cached.key === who && cached.raw === raw) return cached.ids;
    /** @type {string[]} */
    let ids = [];
    try { const list = JSON.parse(raw ?? '[]'); if (Array.isArray(list)) ids = /** @type {unknown[]} */ (list).filter(id => typeof id === 'string'); } catch { /* A damaged entry opens nothing. */ }
    cached = { key: who, raw, ids };
    return ids;
  };
  return {
    has(/** @type {string} */ id) {
      const who = viewer() ?? null;
      return Boolean(views.get(who)?.has(id)) || stored(who).includes(id);
    },
    add(/** @type {string} */ id) {
      const who = viewer() ?? null;
      if (!views.has(who)) views.set(who, new Set());
      /** @type {Set<string>} */ (views.get(who)).add(id);
      const store = who ? storage() : null;
      if (!who || !store) return;
      const ids = [...stored(who).filter(item => item !== id), id].slice(-limit);
      try { store.setItem(keyOf(who), JSON.stringify(ids)); } catch { /* Storage full: this view still remembers. */ }
    },
  };
}

function formatBundleSize(/** @type {number | null} */ bytes) {
  if (bytes === null || !Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes >= 1024 * 1024) return `~${(bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
  return `~${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/**
 * Who plays a game window (a shared simulation, Chess), by name, and whether there is room:
 * "Ada is playing · room for 3 more", "Ada and Bob are playing · full: you can watch". People
 * never see the places underneath. Null for a window that is not a game.
 * @param {DesktopWindow['seats']} seats
 * @param {{ who?: Who }} [options]
 */
export function playersLine(seats, { who = shortId } = {}) {
  if (!Array.isArray(seats)) return null;
  const names = [...new Set(seats.flatMap(s => s ? [s.author] : []))].map(author => who(author));
  const free = seats.filter(s => !s).length;
  const playing = !names.length ? 'Nobody is playing yet'
    : names.length === 1 ? `${names[0]} is playing`
      : names.length === 2 ? `${names[0]} and ${names[1]} are playing` : `${names.length} playing`;
  return playing + (!free ? ' · full: you can watch' : names.length ? ` · room for ${free} more` : ` · room for ${free}`);
}

/**
 * What the window shows before its app loads: plain text from the window record alone.
 * @param {DesktopWindow | null | undefined} win
 * @param {{ who?: Who, sizeBytes?: number | null }} [options]
 */
export function observedSummary(win, { who = shortId, sizeBytes = null } = {}) {
  const point = /** @type {ShownPoint | null} */ (win?.points?.at?.(-1) ?? null);
  const seats = Array.isArray(win?.seats) ? win.seats : null;
  const lines = [];
  // A game says who plays; who opened it says less, so it shows only for other apps
  if (seats) lines.push(playersLine(seats, { who }));
  if (point) {
    lines.push(`Latest: ${point.action?.summary || point.label || 'a saved step'}`);
    lines.push(`Signed by ${who(point.author)}${Number.isFinite(point.time) ? ' · ' + new Date(point.time).toLocaleTimeString() : ''} · not replayed here`);
  } else if (!seats) lines.push('No saved steps yet');
  if (!seats) lines.push(`Opened by ${who(win?.owner)}`);
  const sizeLabel = formatBundleSize(sizeBytes);
  if (sizeLabel) lines.push(`${sizeLabel} app bundle · downloads only when you open it`);
  return lines;
}

/**
 * Mount `win` as a summary with an Open button; `open()` is the visitor's choice. `live()` mounts
 * the app (a window controller). The controller swaps to the app when `update(win)` finds this
 * visitor part of the window (`isPart(win)`), and passes everything to the app from then on.
 *
 * `previews` (previews.mjs: `{ list, read }`) shows the picture its author signed into the write
 * of the latest point, labelled as theirs. It is read (one node, at most 16 KiB) only while the
 * summary is on screen in a shown tab; a hidden summary reads nothing.
 * @param {HTMLElement} body
 * @param {DesktopWindow} win
 * @param {object} options
 * @param {() => unknown} [options.open]
 * @param {() => Pane} options.live
 * @param {(win: DesktopWindow) => unknown} options.isPart
 * @param {Who} [options.who]
 * @param {number | null} [options.sizeBytes]
 * @param {import('@tendriller/kit/helpers/previews').SessionPreviews | null} [options.previews]
 * @param {string} [options.topic]
 */
export function mountObservedWindow(body, win, { open, live, isPart, who = shortId, sizeBytes = null, previews = null, topic = 'wm' }) {
  /** @type {Pane | null} */
  let app = null;
  let current = win, shown = true;
  const pad = document.createElement('div');
  pad.className = 'pane-pad observed-window';
  const card = document.createElement('div');
  card.className = 'observed-card';
  const title = document.createElement('strong');
  const facts = document.createElement('div');
  facts.className = 'observed-facts';
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'os-btn primary';
  button.dataset.action = 'open-observed';
  button.title = 'Load this app in your browser.';
  button.onclick = e => { e?.stopPropagation?.(); open?.(); };
  card.onclick = () => open?.();
  if (card.style) card.style.cursor = 'pointer';
  const figure = document.createElement('figure');
  figure.className = 'observed-preview';
  figure.hidden = true;
  const img = document.createElement('img');
  img.alt = '';
  img.hidden = true;
  const caption = document.createElement('figcaption');
  figure.append(img, caption);
  card.append(title, figure, facts, button);
  pad.append(card);
  body.replaceChildren(pad);
  const onScreen = () => shown && !app && !globalThis.document?.hidden;
  const picture = previews ? showPreview(img, null, { read: p => /** @type {NonNullable<typeof previews>} */ (previews).read(p), shown: onScreen, onShown: p => {
    figure.hidden = false;
    caption.textContent = `Picture signed by ${who(p.authorHex)} with this step · not replayed here`;
    img.alt = `What ${who(p.authorHex)} saw: ${current.title || current.appName || 'the app'}`;
  } }) : null;
  // The latest point's picture, once per point, by the fact that saved it; listing reads nothing
  /** @type {unknown} */
  let lookedUp;
  const findPicture = () => {
    const point = /** @type {ShownPoint | undefined} */ (current.points?.at?.(-1))?.factId ?? null;
    if (!picture || point === lookedUp) return picture?.refresh();
    lookedUp = point;
    void previewOfWrite(/** @type {NonNullable<typeof previews>} a picture has them */ (previews), topic, point).then(found => {
      if (lookedUp !== point) return;
      if (!found) figure.hidden = true;
      picture.set(found);
    }, () => {});
  };
  const onVisibility = () => picture?.refresh();
  globalThis.document?.addEventListener?.('visibilitychange', onVisibility);
  const render = () => {
    title.textContent = current.title || current.appName || 'Shared app';
    // A game with room is joined by loading it (the view seats whoever may play); a full one is watched
    button.textContent = !current?.sim ? 'Open App' : current.seats?.some?.(s => !s) ? '▶ Join Game' : '▶ Watch Live';
    facts.replaceChildren(...observedSummary(current, { who, sizeBytes }).map(text => Object.assign(document.createElement('div'), { textContent: text })));
    findPicture();
  };
  render();
  const stopPicture = () => {
    picture?.stop();
    globalThis.document?.removeEventListener?.('visibilitychange', onVisibility);
  };
  const start = () => {
    if (app) return;
    stopPicture();
    pad.remove();
    app = live();
    app.visibility?.(shown);
  };
  return {
    get live() { return Boolean(app); },
    start,
    update(/** @type {DesktopWindow} */ next) {
      current = next;
      if (!app && isPart(next)) start();
      if (app) app.update?.(next); else render();
    },
    visibility(/** @type {boolean} */ value) { shown = value; app?.visibility?.(value); picture?.refresh(); },
    fit() { app?.fit?.(); },
    focus() { return app?.focus?.(); },
    openPath(/** @type {string} */ path) { return app?.openPath?.(path); },
    // A cell link reaches the app once it is open (`start`); a picture has no cells
    reveal(/** @type {number | string} */ cell) { return app?.reveal?.(cell) ?? Promise.resolve(false); },
    machinePoint() { return app?.machinePoint?.(); },
    flush(/** @type {Parameters<NonNullable<Pane['flush']>>[0]} */ options) { return app?.flush?.(options) ?? Promise.resolve(); },
    destroy() { stopPicture(); app?.destroy?.(); pad.remove(); },
  };
}

/**
 * A window controller that mounts (`mount()`) the first time its window is shown, or when asked
 * to open a path. Until then it renders nothing and keeps only the latest update, which it
 * passes on at mount. A window nobody shows costs nothing.
 */
export function mountWhenShown(/** @type {() => Pane | null | undefined} */ mount) {
  /** @type {Pane | null | undefined} */
  let inner = null;
  let destroyed = false;
  /** @type {Parameters<NonNullable<Pane['update']>>} */
  let last = [];
  const ensure = () => {
    if (!inner && !destroyed) { inner = mount(); inner?.update?.(...last); }
    return inner;
  };
  return {
    get mounted() { return Boolean(inner); },
    visibility(/** @type {boolean} */ shown) {
      if (shown) ensure();
      inner?.visibility?.(shown);
    },
    update(/** @type {Parameters<NonNullable<Pane['update']>>[0]} */ win, /** @type {Parameters<NonNullable<Pane['update']>>[1]} */ extra = undefined) { last = [win, extra]; inner?.update?.(win, extra); },
    fit() { inner?.fit?.(); },
    focus() { return ensure()?.focus?.(); },
    openPath(/** @type {string} */ path) { return ensure()?.openPath?.(path); },
    // A terminal's scene hint and commands (the fork scene, the tour) mount it
    note(/** @type {string} */ text) { return ensure()?.note?.(text); },
    runCommand(/** @type {string} */ command) { return ensure()?.runCommand?.(command); },
    flush(/** @type {Parameters<NonNullable<Pane['flush']>>[0]} */ options) { return inner?.flush?.(options) ?? Promise.resolve(); },
    destroy() { destroyed = true; inner?.destroy?.(); },
  };
}
