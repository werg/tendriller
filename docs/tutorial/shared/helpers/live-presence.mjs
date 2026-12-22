// Live presence inside one shared window: where each other viewer's pointer is, where their caret
// is, what they are typing, which cell they are in. It rides the window's live group
// (helpers/window-group.mjs `joinWindowGroup`): signed, disposable frames between the devices that
// have the window open, over their direct links (the page log service relays a frame to a viewer
// no link reaches). Nothing is written to the log and nothing is kept: a viewer that stops sending
// fades out after `ttlMs`.
//
// Each tab sends its own state on one lane (`presence`): `{ v: 1, tab, n, label, at, on, caret,
// typing, cell }` (`at` is [x, y] in 0..1 of the window body, of its canvas when `on` is
// 'canvas', of the app's own surface when 'app'; `cell` is an app-defined place such as "12,7" or
// a notebook cell id, at most 64 of `A-Za-z0-9_.:,-`), the newest first by `n`. What a peer sends is untrusted, so every field is
// checked and bounded here, and a malformed frame is dropped whole.
//
//   createPresenceRoom({ selfTab })          the merge: apply(frame), prune(), list()
//   attachLivePresence(signals, options)     send this tab's state and merge everyone else's
//   presenceColor(author), presenceInitials(label)

export const PRESENCE_LANE = 'presence';
const MAX_LABEL = 48, MAX_TYPING = 160, MAX_CELL = 64, MAX_TAB = 32;

/**
 * One tab's state, as checked: `at` in 0..1 of the surface `on` names, `caret` as [row, col].
 * @typedef {object} PresenceState
 * @property {readonly [number, number] | null} [at]
 * @property {'body' | 'canvas' | 'app' | null} [on]
 * @property {readonly [number, number] | null} [caret]
 * @property {string | null} [typing]
 * @property {string | null} [cell]
 */
/** @typedef {PresenceState & { tab: string, n: number, label?: string | null, gone?: true }} PresencePayload */
/** A frame of a window group's signals. @typedef {{ authorId?: string, payload?: unknown }} PresenceFrame */
/** @typedef {Readonly<{ key: string, author: string, tab: string, label: string, initials: string, color: string, at: readonly [number, number] | null, on: 'body' | 'canvas' | 'app', caret: readonly [number, number] | null, typing: string | null, cell: string | null, seenAtMs: number }>} PresenceViewer */
/**
 * @typedef {object} HeldViewer
 * @property {string} key
 * @property {string} author
 * @property {string} tab
 * @property {number} n
 * @property {number} seenAtMs
 * @property {string | null} label
 * @property {readonly [number, number] | null} at
 * @property {readonly [number, number] | null} caret
 * @property {string | null} typing
 * @property {string | null} cell
 * @property {'body' | 'canvas' | 'app' | null} on
 */

// What `at` is relative to: the window's body, the drawing surface (the first canvas) in it, or
// the app that posted it (the window's presence target: its frame, or an element the app marks)
const SURFACES = new Set(['body', 'canvas', 'app']);
const finite01 = (/** @type {unknown} */ value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
const shortText = (/** @type {unknown} */ value, /** @type {number} */ limit) => typeof value === 'string' && value.length <= limit ? value : undefined;
// Control and bidirectional-override characters never reach a label or a typing preview
const clean = (/** @type {string} */ text) => text.replace(/[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/gu, '');

/**
 * A stable colour for device `author`, the same on every screen.
 * @param {string | null | undefined} author
 */
export function presenceColor(author) {
  let h = 0x811c9dc5;
  for (const char of String(author ?? '')) h = Math.imul(h ^ /** @type {number} a character has one */ (char.codePointAt(0)), 0x01000193) >>> 0;
  return `hsl(${h % 360} 68% 42%)`;
}

/**
 * One or two letters for an avatar: "Calm Otter 3f" -> "CO".
 * @param {string | null | undefined} label
 */
export function presenceInitials(label) {
  const words = String(label ?? '').trim().split(/\s+/u).filter(word => /^\p{L}/u.test(word));
  const letters = (words.length ? words : [String(label ?? '?')]).slice(0, 2).map(word => [...word][0] ?? '?');
  return letters.join('').toUpperCase() || '?';
}

/**
 * Checks one peer's payload. Returns its fields, or null when the frame is malformed. A field that
 * is absent stays absent; `null` clears it.
 *
 * @param {unknown} input
 * @returns {PresencePayload | null}
 */
export function readPresencePayload(input) {
  const payload = /** @type {Record<string, unknown> | null | undefined} */ (input);
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || payload.v !== 1) return null;
  const tab = shortText(payload.tab, MAX_TAB);
  if (!tab || !/^[A-Za-z0-9_-]+$/u.test(tab) || typeof payload.n !== 'number' || !Number.isSafeInteger(payload.n) || payload.n < 0) return null;
  if (payload.gone === true) return { tab, n: payload.n, gone: true };
  const out = /** @type {PresencePayload} */ ({ tab, n: payload.n });
  const label = shortText(payload.label, MAX_LABEL);
  if (payload.label !== undefined && label === undefined) return null;
  if (label !== undefined) out.label = clean(label).trim() || null;
  if (payload.at !== undefined) {
    if (payload.at === null) out.at = null;
    else if (Array.isArray(payload.at) && payload.at.length === 2 && payload.at.every(finite01)) out.at = /** @type {readonly [number, number]} */ (Object.freeze([payload.at[0], payload.at[1]]));
    else return null;
  }
  if (payload.caret !== undefined) {
    if (payload.caret === null) out.caret = null;
    else if (Array.isArray(payload.caret) && payload.caret.length === 2 && payload.caret.every(x => Number.isSafeInteger(x) && x >= 0 && x <= 100_000)) out.caret = /** @type {readonly [number, number]} */ (Object.freeze([payload.caret[0], payload.caret[1]]));
    else return null;
  }
  if (payload.typing !== undefined) {
    if (payload.typing === null) out.typing = null;
    else if (typeof payload.typing === 'string' && payload.typing.length <= MAX_TYPING) out.typing = clean(payload.typing);
    else return null;
  }
  if (payload.on !== undefined) {
    if (payload.on === null || SURFACES.has(/** @type {string} */ (payload.on))) out.on = /** @type {PresencePayload['on']} */ (payload.on);
    else return null;
  }
  if (payload.cell !== undefined) {
    if (payload.cell === null) out.cell = null;
    else if (shortText(payload.cell, MAX_CELL) !== undefined && /^[A-Za-z0-9_.:,-]+$/u.test(/** @type {string} */ (payload.cell))) out.cell = /** @type {string} */ (payload.cell);
    else return null;
  }
  return out;
}

/**
 * The other viewers of one window, merged from their frames. `selfTab` is this tab's id (its own
 * frames are ignored). A viewer's newest frame wins by its sequence `n`; an older frame that
 * arrives late is dropped. A viewer silent for `ttlMs` leaves at the next `prune()`. At most `max`
 * viewers are kept (the most recently heard).
 * @param {{ selfTab?: string | null, ttlMs?: number, max?: number, now?: () => number }} [options]
 */
export function createPresenceRoom({ selfTab = null, ttlMs = 15_000, max = 32, now = () => Date.now() } = {}) {
  const viewers = /** @type {Map<string, HeldViewer>} */ (new Map()); // `${author}/${tab}` -> entry
  let cache = /** @type {readonly PresenceViewer[] | null} */ (null);
  const changed = () => { cache = null; return true; };
  return Object.freeze({
    /** Merge frame `{ authorId, payload }`; true when the room changed. */
    apply(/** @type {PresenceFrame | null | undefined} */ frame) {
      const author = typeof frame?.authorId === 'string' && frame.authorId ? frame.authorId : null;
      const read = author ? readPresencePayload(frame?.payload) : null;
      if (!author || !read || read.tab === selfTab) return false;
      const key = `${author}/${read.tab}`;
      const held = viewers.get(key);
      if (held && read.n <= held.n) return false;
      if (read.gone) return viewers.delete(key) ? changed() : false;
      const next = /** @type {HeldViewer} */ ({
        key, author, tab: read.tab, n: read.n, seenAtMs: now(),
        label: read.label !== undefined ? read.label : (held?.label ?? null),
        at: read.at !== undefined ? read.at : (held?.at ?? null),
        caret: read.caret !== undefined ? read.caret : (held?.caret ?? null),
        typing: read.typing !== undefined ? read.typing : (held?.typing ?? null),
        cell: read.cell !== undefined ? read.cell : (held?.cell ?? null),
        on: read.on !== undefined ? read.on : (held?.on ?? null),
      });
      viewers.delete(key);
      viewers.set(key, next);
      while (viewers.size > max) viewers.delete(/** @type {string} the room is over `max`, so it has a first */ (viewers.keys().next().value));
      return changed();
    },
    /** Drop viewers silent for `ttlMs`; true when any left. */
    prune() {
      const cutoff = now() - ttlMs;
      let any = false;
      for (const [key, entry] of viewers) if (entry.seenAtMs <= cutoff) { viewers.delete(key); any = true; }
      return any ? changed() : false;
    },
    /** The viewers, ordered by device then tab (stable across screens). */
    list() {
      cache ??= Object.freeze([...viewers.values()].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0).map(entry => Object.freeze({
        key: entry.key, author: entry.author, tab: entry.tab,
        label: entry.label ?? 'Visitor', initials: presenceInitials(entry.label ?? 'Visitor'), color: presenceColor(entry.author),
        at: entry.at, on: entry.on ?? 'body', caret: entry.caret, typing: entry.typing, cell: entry.cell, seenAtMs: entry.seenAtMs,
      })));
      return cache;
    },
    get size() { return viewers.size; },
  });
}

/**
 * What presence needs of a window group's `signals`.
 * @typedef {object} PresenceSignals
 * @property {(lane: string, payload: PresencePayload | { v: 1, tab: string, n: number }, options?: { force?: boolean, bypassAloneGate?: boolean }) => unknown} send
 * @property {(options: { topics: string[], signal: AbortSignal }) => AsyncIterable<PresenceFrame>} subscribe
 */

/**
 * This tab's presence in a window: sends its state on `lane` of the window group's `signals`
 * (`joinWindowGroup(...).signals`) and merges the other viewers' (`list()`, `onChange(list)`).
 *
 * - `set({ at, caret, typing, cell })` changes this tab's state; it goes out at most every
 *   `throttleMs`, and only while `viewers()` says someone else has the window open.
 * - The state is sent again every `heartbeatMs` while it is set, so a viewer who keeps still stays
 *   listed; a viewer silent for `ttlMs` fades out.
 * - `clear()` sends that this tab left; `close()` also stops listening.
 * @param {PresenceSignals | null | undefined} signals
 * @param {object} [options]
 * @param {string} [options.tab] this tab's id (required)
 * @param {string | (() => string | null | undefined)} [options.label]
 * @param {string} [options.lane]
 * @param {() => unknown} [options.viewers] whether someone else has the window open
 * @param {(viewers: readonly PresenceViewer[]) => unknown} [options.onChange]
 * @param {AbortSignal} [options.signal]
 * @param {number} [options.throttleMs]
 * @param {number} [options.heartbeatMs]
 * @param {number} [options.ttlMs]
 * @param {() => number} [options.now]
 * @param {(run: () => void, ms: number) => ReturnType<typeof setTimeout>} [options.setTimer]
 * @param {(timer: ReturnType<typeof setTimeout>) => void} [options.clearTimer]
 */
export function attachLivePresence(signals, {
  tab, label = () => 'Visitor', lane = PRESENCE_LANE, viewers = () => 1, onChange = () => {}, signal,
  throttleMs = 50, heartbeatMs = 3_000, ttlMs = 15_000, now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = id => clearTimeout(id),
} = {}) {
  if (typeof signals?.send !== 'function' || typeof signals.subscribe !== 'function') throw new TypeError('Live presence needs window group signals');
  if (typeof tab !== 'string' || !/^[A-Za-z0-9_-]{1,32}$/u.test(tab)) throw new TypeError('Live presence needs this tab\'s id');
  const stop = new AbortController();
  const lifetime = signal ? AbortSignal.any([stop.signal, signal]) : stop.signal;
  const link = signals, id = tab;
  const room = createPresenceRoom({ selfTab: tab, ttlMs, now });
  const labelOf = () => clean(String((typeof label === 'function' ? label() : label) ?? 'Visitor')).slice(0, MAX_LABEL);
  let state = /** @type {PresenceState} */ ({});
  let n = 0, dirty = false, forceNext = false, lastSent = -Infinity;
  let sendTimer = /** @type {ReturnType<typeof setTimeout> | null} */ (null), beatTimer = /** @type {ReturnType<typeof setTimeout> | null} */ (null), pruneTimer = /** @type {ReturnType<typeof setTimeout> | null} */ (null);
  const notify = () => { try { onChange(room.list()); } catch { /* A listener's failure is its own */ } };
  const hasState = () => Object.values(state).some(value => value !== null && value !== undefined);
  const hasViewers = () => Boolean(viewers() || room.size > 0);

  function sendNow() {
    sendTimer = null;
    if (lifetime.aborted || !dirty) return;
    if (!hasViewers()) {
      // Nobody else here right now: keep state dirty and heartbeat armed so when a viewer
      // arrives or reconnects the cursor re-announces automatically without requiring motion.
      scheduleBeat();
      return;
    }
    dirty = false;
    const force = forceNext;
    forceNext = false;
    lastSent = now();
    const sendOptions = (force || room.size > 0)
      ? { ...(force ? { force: true } : {}), ...(room.size > 0 ? { bypassAloneGate: true } : {}) }
      : undefined;
    const payload = { v: 1, tab: id, n: ++n, label: labelOf(), ...state };
    void Promise.resolve(sendOptions
      ? link.send(lane, payload, sendOptions)
      : link.send(lane, payload)).catch(() => {});
    scheduleBeat();
  }
  function schedule() {
    if (lifetime.aborted || sendTimer) return;
    const wait = Math.max(0, lastSent + throttleMs - now());
    sendTimer = setTimer(sendNow, wait);
  }
  function scheduleBeat() {
    if (beatTimer) clearTimer(beatTimer);
    beatTimer = null;
    if (lifetime.aborted || !hasState()) return;
    beatTimer = setTimer(() => { beatTimer = null; dirty = true; forceNext = true; sendNow(); }, heartbeatMs);
  }
  function schedulePrune() {
    if (lifetime.aborted) return;
    pruneTimer = setTimer(() => { pruneTimer = null; if (room.prune()) notify(); schedulePrune(); }, Math.max(250, Math.floor(ttlMs / 4)));
  }
  schedulePrune();

  const listening = (async () => {
    try {
      for await (const frame of link.subscribe({ topics: [lane], signal: lifetime })) {
        const before = room.size;
        if (!room.apply(frame)) continue;
        notify();
        // A newcomer hears where everyone is at once, not at the next heartbeat
        if (room.size > before) announce();
      }
    } catch { /* The group closed */ }
  })();

  lifetime.addEventListener('abort', () => {
    for (const timer of [sendTimer, beatTimer, pruneTimer]) if (timer) clearTimer(timer);
    sendTimer = beatTimer = pruneTimer = null;
  }, { once: true });

  function announce() { if (hasState()) { dirty = true; forceNext = true; schedule(); } }
  function clear() {
    if (lifetime.aborted) return;
    const had = hasState();
    state = {};
    dirty = false;
    forceNext = false;
    if (beatTimer) { clearTimer(beatTimer); beatTimer = null; }
    if (had && hasViewers()) {
      const sendOptions = { force: true, ...(room.size > 0 ? { bypassAloneGate: true } : {}) };
      const gone = { v: /** @type {const} */ (1), tab: id, n: ++n, gone: true };
      void Promise.resolve(link.send(lane, gone, sendOptions)).catch(() => {});
    }
  }

  return Object.freeze({
    /** Change this tab's state: any of `at` ([x, y] in 0..1), `caret` ([row, col]), `typing`, `cell`. */
    set(/** @type {Record<string, unknown> | null | undefined} */ partial) {
      if (lifetime.aborted || !partial || typeof partial !== 'object') return;
      const next = /** @type {Record<string, unknown>} */ ({ ...state });
      for (const field of ['at', 'on', 'caret', 'typing', 'cell']) if (field in partial) next[field] = partial[field] ?? null;
      if (typeof next.typing === 'string') next.typing = next.typing.slice(0, MAX_TYPING);
      // Checked as a peer would check it: a bad local value is dropped, not sent
      if (!readPresencePayload({ v: 1, tab, n: 0, ...next })) return;
      if (JSON.stringify(next) === JSON.stringify(state)) return;
      if ('at' in partial && next.at === null) forceNext = true;
      state = /** @type {PresenceState} just checked */ (next);
      dirty = true;
      schedule();
    },
    /** Tell the others this tab left the window (and forget its state). */
    clear,
    /** Send the current state again soon (someone new opened the window). */
    announce,
    list: () => room.list(),
    room,
    done: listening,
    close() { clear(); stop.abort(); },
  });
}
