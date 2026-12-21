// What a shared simulation's lobby shows: seats, who holds them, who is ready, whether this tab
// plays or watches, what changed, how far the match is predicted and rolled back, and who did
// what on a shared board. Pure (no DOM, no kit imports), so every rule here is tested in Node
// (scripts/test/sim-lobby.test.mjs); simulation-view.mjs renders it.
//
// The seats themselves are log facts (`setSeat`, kit simulation-runtime `seat()`): a seat is
// free, held, or held by someone idle for IDLE sealed segments (anyone may take it). `ready` is
// the holder's own flag on its seat. Before a match has any input fact, a seated player's clock
// holds at the start until every seated player is ready or one of them starts anyway; nothing
// waits once the match has begun, and a spectator never holds anything.
import { guestName } from './guest-name.mjs';

/** Seat colours: Doom's four multiplayer colours first (the engine paints each player so), then more. */
export const SEAT_COLOURS = Object.freeze([
  ['green', '#4caf50'], ['indigo', '#7272e8'], ['brown', '#b5803f'], ['red', '#e0524f'],
  ['teal', '#27a9a1'], ['gold', '#d4a72c'], ['pink', '#d9609f'], ['grey', '#9a9a9a'],
].map(([name, hex]) => Object.freeze({ name, hex })));
/** The colour of a viewer who holds no seat. */
export const WATCHER_COLOUR = Object.freeze({ name: 'white', hex: '#d8dee6' });

export const seatColour = slot => SEAT_COLOURS[slot % SEAT_COLOURS.length];
export const seatLabel = slot => 'P' + (slot + 1);

const keyAlias = key => {
  const hex = String(key ?? '').toLowerCase().replace(/[^0-9a-f]/g, '');
  return hex.length >= 4 ? hex.slice(0, 4) : null;
};

/** The name of the device `author`: the name it shows in presence, else its guest name. */
export function personName(author, labels) {
  const label = labels?.get?.(author);
  if (typeof label === 'string' && label.trim()) return label.trim().slice(0, 32);
  return guestName(keyAlias(author)) ?? 'Someone';
}

/** Whether the match has any input fact on the log: from then on nothing holds its clock. */
export function matchStarted(sim) {
  return Boolean(sim) && (sim.sealed > sim.start || (sim.open?.length ?? 0) > 0);
}

/**
 * The lobby for `seats` (the window's seat records) seen from tab `me` ({ author, client }).
 * `stale(holder)` says whether a holder has been idle long enough that anyone may take its seat;
 * `labels` maps a device to its presence name; `live` is the set of seats heard live just now.
 * `gated` apps (the catalog's `lobby`) wait for ready players before their first input; others
 * count as started from the first moment.
 */
export function lobbyView({ seats = [], sim = null, me, canWrite = false, stale = () => false, labels = null, live = new Set(),
  gated = true }) {
  const mine = holder => Boolean(holder) && holder.author === me?.author && holder.client === me?.client;
  const seat = seats.findIndex(mine);
  const held = seats.findIndex(h => h && h.author === me?.author);
  const started = !gated || matchStarted(sim);
  const cards = seats.map((holder, slot) => {
    const colour = seatColour(slot), label = seatLabel(slot);
    const here = mine(holder);
    const idle = Boolean(holder) && !here && stale(holder);
    const reclaim = Boolean(holder) && !here && holder.author === me?.author;
    const state = !holder ? 'free' : here ? 'mine' : reclaim ? 'reclaim' : idle ? 'idle' : 'taken';
    const action = { free: 'join', mine: 'leave', reclaim: 'reclaim', idle: 'take', taken: null }[state];
    const verb = { join: 'Join', leave: 'Leave', reclaim: 'Reclaim', take: 'Take' }[action];
    const disabled = !canWrite || !action || (held >= 0 && held !== slot);
    const name = holder ? personName(holder.author, labels) : null;
    const title = state === 'idle' ? `${name} has been idle; anyone may take ${label}`
      : state === 'reclaim' ? `You hold ${label} in another tab; take it here`
      : state === 'free' && !canWrite ? 'Only people who may change this page can play'
      : held >= 0 && held !== slot && seat < 0 ? 'Resume ' + seatLabel(held) + ' first'
      : state === 'free' && seat >= 0 ? `Leave ${seatLabel(seat)} first` : '';
    return Object.freeze({
      slot, label, colour: colour.hex, colourName: colour.name, state, action, disabled, title, name,
      button: verb ? verb + ' ' + label : '● ' + label,
      ready: Boolean(holder?.ready), live: Boolean(holder) && (here || live.has(slot)),
    });
  });
  const seated = cards.filter(c => c.state !== 'free' && c.state !== 'idle');
  const allReady = seated.length > 0 && seated.every(c => c.ready);
  const waitingFor = seated.filter(c => !c.ready);
  const free = cards.filter(c => c.state === 'free' || c.state === 'idle').length;
  const role = seat >= 0 ? 'player' : 'spectator';
  let headline;
  if (role === 'spectator') {
    headline = 'Watching' + (seated.length ? ` · ${seated.length} ${seated.length === 1 ? 'player' : 'players'}` : '') +
      (!canWrite ? ' · you can watch only' : free ? ' · take a free seat to play' : ' · every seat is taken');
  } else if (started) headline = `Playing as ${seatLabel(seat)} (${seatColour(seat).name})`;
  else if (allReady) headline = 'Everyone is ready';
  else headline = 'Waiting for ' + waitingFor.map(c => (c.slot === seat ? 'you' : `${c.name} (${c.label})`)).join(', ') +
    ' to be ready';
  // Before a gated match starts, a writer is asked to bring friends: every free seat but its own
  const friends = free - (seat >= 0 ? 0 : 1);
  const invite = gated && !started && canWrite && friends > 0
    ? `Invite up to ${friends} ${friends === 1 ? 'friend' : 'friends'} to play together in real time` : null;
  return Object.freeze({ seat, role, started, allReady, free, headline, invite, cards: Object.freeze(cards),
    waitingFor: Object.freeze(waitingFor.map(c => c.slot)) });
}

/**
 * Whether this tab holds the match clock at its start: only a seated player, only before the
 * match has any input fact, only while someone seated is not ready, and never after this player
 * chose to start anyway or once a live peer runs ahead of the start (the match has begun there).
 */
export function clockHeld({ seat, started, allReady, override = false, peerAhead = false }) {
  return seat >= 0 && !started && !allReady && !override && !peerAhead;
}

/** What changed between two seat tables: joins, departures, take-overs and ready flips. */
export function seatChanges(before = [], after = [], labels = null) {
  const out = [];
  const length = Math.max(before.length, after.length);
  for (let slot = 0; slot < length; slot++) {
    const p = before[slot] ?? null, n = after[slot] ?? null, label = seatLabel(slot);
    if (!p && n) out.push({ slot, kind: 'joined', text: `${personName(n.author, labels)} took ${label}` });
    else if (p && !n) out.push({ slot, kind: 'left', text: `${personName(p.author, labels)} left ${label}` });
    else if (p && n && p.author !== n.author)
      out.push({ slot, kind: 'replaced', text: `${personName(n.author, labels)} took ${label} from ${personName(p.author, labels)}` });
    else if (p && n && Boolean(p.ready) !== Boolean(n.ready))
      out.push({ slot, kind: n.ready ? 'ready' : 'unready', text: `${personName(n.author, labels)} (${label}) is ${n.ready ? 'ready' : 'not ready'}` });
  }
  return out;
}

const ms = (ticks, hz) => Math.round(ticks * 1000 / hz);
const seconds = (ticks, hz) => (ticks / hz).toFixed(1) + ' s';

/**
 * The connection readout, from numbers the engine and the live link report: `tick` (this
 * replica's tick), `sealed` (the newest sealed tick), `peers` (`createLiveLink().peers()` minus
 * this seat), `rollbacks` (ticks rolled back by each correction in the last `span` ms).
 */
export function netStats({ seat, tick, sealed, hz, delay, peers = [], rollbacks = [] }) {
  const rollback = rollbacks.length ? Math.max(...rollbacks) : 0;
  const playing = seat >= 0;
  // A player predicts every peer past the newest input it holds of that peer
  const predicted = playing && peers.length ? Math.max(0, tick - Math.min(...peers.map(p => p.latest))) : 0;
  // A spectator follows the furthest player
  const behind = !playing && peers.length ? Math.max(0, Math.max(...peers.map(p => p.now)) - tick) : 0;
  const open = Math.max(0, tick - sealed);
  const parts = [];
  if (playing) parts.push(`input delay ${ms(delay, hz)} ms`);
  if (playing && peers.length) parts.push(`predicting ${predicted} ${predicted === 1 ? 'tick' : 'ticks'} (${ms(predicted, hz)} ms)`);
  if (!playing && peers.length) parts.push(`${behind} ${behind === 1 ? 'tick' : 'ticks'} behind the players`);
  parts.push(rollback ? `rolled back ${rollback} ${rollback === 1 ? 'tick' : 'ticks'} (${ms(rollback, hz)} ms)` : 'no rollbacks');
  parts.push(`last ${seconds(open, hz)} not yet sealed`);
  const level = !peers.length ? 'solo' : rollback > hz / 2 || predicted > hz / 2 || behind > hz ? 'poor'
    : rollback > hz / 7 || predicted > hz / 5 ? 'fair' : 'good';
  return Object.freeze({ inputDelayMs: playing ? ms(delay, hz) : 0, predicted, behind, rollback, rollbackMs: ms(rollback, hz),
    open, level, text: parts.join(' · ') });
}

// Life ops (life-engine.mjs `ops`) that are worth telling everyone about; drawing is not.
const LIFE_EVENTS = Object.freeze({
  3: 'stamped a glider', 4: 'stamped a pulsar', 5: 'paused', 6: 'resumed', 7: 'stepped one generation',
  8: 'cleared the board', 9: 'stamped a soup', 11: 'stamped a glider gun',
});
export const LIFE_SPEEDS = Object.freeze({ 1: 'Fast', 2: 'Normal', 4: 'Slow', 8: 'Very slow' });

/**
 * A board's activity log: `add(facts)` takes [seat, tick, vector] input facts (live frames, this
 * seat's own inputs or sealed segments, in any order and repeated) and keeps each (seat, tick)
 * once. `entries()` lists the newest `limit`, newest first, with who did it.
 */
export function lifeActivity({ seats = () => [], labels = () => null, limit = 8 } = {}) {
  const seen = new Map();
  return {
    add(facts) {
      let added = 0;
      for (const [seat, tick, vector] of facts) {
        const op = vector?.[0];
        const what = op === 10 ? 'set the speed to ' + (LIFE_SPEEDS[vector[1]] ?? `one generation every ${vector[1]} ticks`)
          : LIFE_EVENTS[op];
        const key = seat + ':' + tick;
        if (!what || seen.has(key)) continue;
        const holder = seats()[seat];
        seen.set(key, Object.freeze({ seat, tick, op, label: seatLabel(seat), colour: seatColour(seat).hex,
          text: (holder ? personName(holder.author, labels()) : seatLabel(seat)) + ' ' + what }));
        added++;
      }
      if (seen.size > limit * 4) {
        for (const key of [...seen.keys()].sort((a, b) => seen.get(a).tick - seen.get(b).tick).slice(0, seen.size - limit * 2))
          seen.delete(key);
      }
      return added;
    },
    entries: () => [...seen.values()].sort((a, b) => b.tick - a.tick || a.seat - b.seat).slice(0, limit),
  };
}

/**
 * A touch stick and buttons as an input vector: `stick` [dx, dy] in -1..1 (screen axes, up is
 * negative) drives the fields `touch.stick` names ([x field, y field], up is positive on the y
 * field); `held` names the touch buttons held, each [field, sign]. Values are scaled to each
 * field's bound and clamped, so a vector from touch is always one the profile accepts.
 */
export function touchVector(fields, touch, { stick = [0, 0], held = [] } = {}) {
  const vector = fields.map(() => 0);
  const index = new Map(fields.map(([name], i) => [name, i]));
  const put = (name, amount) => {
    const i = index.get(name);
    if (i === undefined) return;
    const [, min, max] = fields[i];
    const value = Math.round(amount >= 0 ? amount * max : -amount * min);
    vector[i] = Math.max(min, Math.min(max, vector[i] + value));
  };
  const dead = touch?.dead ?? 0.2;
  const axis = v => (Math.abs(v) < dead ? 0 : Math.max(-1, Math.min(1, v)));
  if (touch?.stick) {
    put(touch.stick[0], axis(stick[0]));
    put(touch.stick[1], -axis(stick[1]));
  }
  for (const [field, sign] of held) put(field, sign);
  return vector;
}

// Life's stamps as the engine places them (life-engine.wat): op, box and cells as [dx, dy].
// `facing` mirrors left-right (bit 1) and upside down (bit 2) for the glider and the gun.
const GLIDER = [[1, 0], [2, 1], [0, 2], [1, 2], [2, 2]];
const PULSAR = [[2, 0], [3, 0], [4, 0], [8, 0], [9, 0], [10, 0], [0, 2], [5, 2], [7, 2], [12, 2], [0, 3], [5, 3], [7, 3],
  [12, 3], [0, 4], [5, 4], [7, 4], [12, 4], [2, 5], [3, 5], [4, 5], [8, 5], [9, 5], [10, 5], [2, 7], [3, 7], [4, 7], [8, 7],
  [9, 7], [10, 7], [0, 8], [5, 8], [7, 8], [12, 8], [0, 9], [5, 9], [7, 9], [12, 9], [0, 10], [5, 10], [7, 10], [12, 10],
  [2, 12], [3, 12], [4, 12], [8, 12], [9, 12], [10, 12]];
const GUN = [[24, 0], [22, 1], [24, 1], [12, 2], [13, 2], [20, 2], [21, 2], [34, 2], [35, 2], [11, 3], [15, 3], [20, 3],
  [21, 3], [34, 3], [35, 3], [0, 4], [1, 4], [10, 4], [16, 4], [20, 4], [21, 4], [0, 5], [1, 5], [10, 5], [14, 5], [16, 5],
  [17, 5], [22, 5], [24, 5], [10, 6], [16, 6], [24, 6], [11, 7], [15, 7], [12, 8], [13, 8]];
export const LIFE_STAMPS = Object.freeze({
  glider: Object.freeze({ op: 3, w: 3, h: 3, turns: true, cells: GLIDER }),
  pulsar: Object.freeze({ op: 4, w: 13, h: 13, turns: false, cells: PULSAR }),
  gun: Object.freeze({ op: 11, w: 36, h: 9, turns: true, cells: GUN }),
  soup: Object.freeze({ op: 9, w: 16, h: 16, turns: false, cells: null }),
});

/** The input that stamps `name` centred on cell (x, y) of a `width` x `height` torus. */
export function stampInput(name, x, y, facing, width, height) {
  const stamp = LIFE_STAMPS[name];
  if (!stamp) throw new TypeError('Unknown stamp');
  const wrap = (v, n) => ((v % n) + n) % n;
  return [stamp.op, wrap(x - (stamp.w >> 1), width), wrap(y - (stamp.h >> 1), height), stamp.turns ? facing & 3 : 0, 0];
}

/** The cells `stampInput(...)` brings to life, as [x, y] (null for the random soup). */
export function stampCells(name, x, y, facing, width, height) {
  const stamp = LIFE_STAMPS[name];
  const [, ox, oy, a] = stampInput(name, x, y, facing, width, height);
  if (!stamp.cells) return null;
  return stamp.cells.map(([dx, dy]) => [(ox + (a & 1 ? stamp.w - 1 - dx : dx)) % width, (oy + (a & 2 ? stamp.h - 1 - dy : dy)) % height]);
}

/**
 * After a seat claim the page made for the person failed: how long until it tries again, or null
 * when the log refused it (a `wm:` code, the log's answer, final). Anything else (the workspace
 * still opening, the network) never reached the log: it is tried again, sooner first, so an opener
 * ends up seated, or watching because every seat is taken, without waiting for anything to redraw.
 */
export function seatClaimRetryMs(error, tries) {
  if (/^wm:/u.test(String(error?.message ?? error ?? ''))) return null;
  return Math.min(250 * 2 ** tries, 8000);
}

// Quick play never takes over another player's seat, even an idle one.
export function quickPlaySeat(view, offered = null) {
  const previous = view.cards.find(card => card.action === 'reclaim' && !card.disabled);
  if (previous) return previous.slot;
  const available = card => card?.action === 'join' && !card.disabled;
  if (offered !== null) return available(view.cards[offered]) ? offered : -1;
  return view.cards.findIndex(available);
}

// Keep a short press through the next sample. Releasing a key already sampled
// drops it immediately; auto-repeat never synthesizes another tap.
export function sampledKeys() {
  const held = new Set(), pending = new Set();
  return {
    down(code) { if (!held.has(code)) pending.add(code); held.add(code); },
    up(code) { return held.delete(code); },
    has(code) { return held.has(code) || pending.has(code); },
    sampled() { pending.clear(); },
    clear() { held.clear(); pending.clear(); },
  };
}

/**
 * Where an own Life input moves its seat's clock: pausing, or stepping a paused board, ends the
 * segment holding it (never past `limit`). The seat then commits that segment at once, the others
 * follow its clock there and commit theirs, and the paused moment is sealed as soon as every
 * holder's fact folds (kit simulation-runtime, the freeze rule). The ticks skipped are idle on a
 * paused board. Null for any other input: a running board never skips ahead.
 */
export function lifePauseEnd(vector, { atTick, paused, segment, limit }) {
  const op = vector?.[0];
  if (op !== 5 && !(op === 7 && paused)) return null;
  return Math.min(limit, (Math.floor(atTick / segment) + 1) * segment);
}

export function needsStep(target, last, queued, durable, sinceStats) {
  return target !== last || queued > 0 || Boolean(durable) || sinceStats >= 250;
}
