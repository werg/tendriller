// What a shared simulation's lobby shows: who plays (name, colour, heard live just now), how
// many watch, whether this tab plays or watches, what changed, how far the match is predicted and
// rolled back, and who did what on a shared board. Pure (no DOM, no kit imports), so every rule
// here is tested in Node (scripts/test/sim-lobby.test.mjs); simulation-view.mjs renders it.
//
// Underneath, a match has places: log facts (`setSeat`, kit simulation-runtime `seat()`), each
// free, held, or held by someone idle for IDLE sealed segments (anyone may take it). People never
// see them: opening the window sits a writer down in any free place, the log picking in its order,
// and the colour a player shows is its place's. `ready` is the holder's own flag on its place.
// Before a match has any input fact, a player's clock holds at the start until every player is
// ready or one of them starts anyway; nothing waits once the match has begun, and a watcher never
// holds anything.
import type { SimField } from '@tendriller/kit/helpers/simulation-runtime';
import { guestName } from './guest-name.ts';
import type { Sim, SimSeat } from './sim-tape.ts';

export type { SimSeat };
/** A window's places; a free one is null. */
export type Places = readonly (SimSeat | null | undefined)[];
export type MatchProgress = Pick<Sim, 'start' | 'sealed'> & { open?: readonly unknown[] };
/** Presence names by device. */
export type DeviceLabels = { get?: (author: string) => unknown } | null | undefined;
export type Tab = { author?: string; client?: string } | undefined;
export type LobbyPlayer = {
  slot: number;
  here: boolean;
  you: boolean;
  colour: string;
  colourName: string;
  name: string;
  live: boolean;
  away: boolean;
  ready: boolean;
};
/** An input vector's shape, from the catalog's `fields`. */
export type InputFields = readonly SimField[];

/** Player colours: Doom's four multiplayer colours first (the engine paints each player so), then more. */
export const SEAT_COLOURS = Object.freeze([
  ['green', '#4caf50'], ['indigo', '#7272e8'], ['brown', '#b5803f'], ['red', '#e0524f'],
  ['teal', '#27a9a1'], ['gold', '#d4a72c'], ['pink', '#d9609f'], ['grey', '#9a9a9a'],
].map(([name, hex]) => Object.freeze({ name, hex })));
/** The colour of a viewer who does not play. */
export const WATCHER_COLOUR = Object.freeze({ name: 'white', hex: '#d8dee6' });

export const seatColour = (slot: number) => SEAT_COLOURS[slot % SEAT_COLOURS.length];

const keyAlias = (key: string | undefined): string | null => {
  const hex = String(key ?? '').toLowerCase().replace(/[^0-9a-f]/g, '');
  return hex.length >= 4 ? hex.slice(0, 4) : null;
};

/** The name of the device `author`: the name it shows in presence, else its guest name. */
export function personName(author: string | undefined, labels: DeviceLabels = undefined): string {
  const label = author === undefined ? undefined : labels?.get?.(author);
  if (typeof label === 'string' && label.trim()) return label.trim().slice(0, 32);
  return guestName(keyAlias(author)) ?? 'Someone';
}

/** Whether the match has any input fact on the log: from then on nothing holds its clock. */
export function matchStarted(sim: MatchProgress | null | undefined): boolean {
  return sim ? sim.sealed > sim.start || (sim.open?.length ?? 0) > 0 : false;
}

export interface LobbyViewOptions {
  seats?: Places;
  sim?: MatchProgress | null;
  me?: Tab;
  canWrite?: boolean;
  stale?: (holder: SimSeat) => unknown;
  labels?: DeviceLabels;
  live?: ReadonlySet<number>;
  gated?: boolean;
  viewers?: readonly (string | null | undefined)[];
}

/**
 * The lobby for `seats` (the window's places) seen from tab `me` ({ author, client }).
 * `stale(holder)` says whether a holder has been idle long enough that anyone may take its place;
 * `labels` maps a device to its presence name; `live` is the set of places heard live just now;
 * `viewers` the devices that have the window open (presence), for the watcher count.
 * `gated` apps (the catalog's `lobby`) wait for ready players before their first input; others
 * count as started from the first moment.
 *
 * - `players`: who plays, in place order: `name` ("You" for this tab), `colour`, `colourName`,
 *   `live` (heard just now), `away` (idle long enough that anyone may take over). No actions.
 * - `place`: where Play sits this tab: this device's own place from another tab first, else the
 *   first free one, never an idle player's; -1 while it plays, may not write, or the game is full.
 *   `returning` says it is this device's own.
 * - `watching`: how many people watch, this tab included while it watches.
 */
export function lobbyView({
  seats = [],
  sim = null,
  me,
  canWrite = false,
  stale = () => false,
  labels = null,
  live = new Set(),
  gated = true,
  viewers = [],
}: LobbyViewOptions) {
  const mine = (holder: SimSeat | null | undefined) => holder ? holder.author === me?.author && holder.client === me?.client : false;
  const seat = seats.findIndex(mine);
  const own = seats.findIndex(h => h && h.author === me?.author);
  const started = !gated || matchStarted(sim);
  const players = Object.freeze(seats.flatMap((holder, slot) => {
    if (!holder) return [];
    const here = mine(holder);
    const you = holder.author === me?.author;
    const colour = seatColour(slot);
    return [Object.freeze({
      slot, here, you, colour: colour?.hex ?? '', colourName: colour?.name ?? '',
      name: here ? 'You' : you ? 'You, in another tab' : personName(holder.author, labels),
      live: here || live.has(slot), away: !you && Boolean(stale(holder)), ready: Boolean(holder.ready),
    })];
  }));
  const present = players.filter(p => !p.away);
  const allReady = present.length > 0 && present.every(p => p.ready);
  const free = seats.filter(h => !h || (h.author !== me?.author && stale(h))).length;
  const place = !canWrite || seat >= 0 ? -1 : own >= 0 ? own : seats.findIndex(h => !h);
  const role = seat >= 0 ? 'player' : 'spectator';
  const playing = new Set(seats.flatMap(h => h ? [h.author] : []));
  const others = new Set(viewers.filter(device => device && device !== me?.author && !playing.has(device)));
  const watching = others.size + (role === 'spectator' ? 1 : 0);
  const count = present.length;
  const headline = role === 'player' ? `You're playing in ${seatColour(seat)?.name ?? 'seat ' + (seat + 1)}`
    : 'Watching' + (count ? ` · ${count} ${count === 1 ? 'player' : 'players'}` : '') +
      (!canWrite ? ' · you can watch only' : place >= 0 ? ' · there is room to join' : ' · the game is full');
  // Before a gated match starts, a writer is asked to bring friends: as many as there is room for
  const friends = free - (seat >= 0 ? 0 : 1);
  const invite = gated && !started && canWrite && friends > 0
    ? `Invite up to ${friends} ${friends === 1 ? 'friend' : 'friends'} to play together in real time` : null;
  return Object.freeze({
    seat, role, started, allReady, free, place, returning: place >= 0 && place === own, players,
    watching, headline, invite,
  });
}

/**
 * Whether the page seats this tab by itself now, so the person presses nothing to play: when the
 * window mounts for someone who may write, and when someone gains write access while it is open
 * (`could` is whether they could write before). Never while they play or cannot write, and never
 * after they chose to stop playing: a watcher joins again only by pressing Join.
 */
export function seatsItself({ canWrite, could = false, mounting = false, playing = false, stopped = false }: {
  canWrite: boolean;
  could?: boolean;
  mounting?: boolean;
  playing?: boolean;
  stopped?: boolean;
}): boolean {
  return Boolean(canWrite) && !playing && !stopped && (mounting || !could);
}

/**
 * Whether an open canvas (Life) seats this device with no press: the device that opened the window,
 * or whoever first finds every seat free. Anyone else sits by drawing. `openedBy` is a device key:
 * the window's `owner` is an account where its opener signed in.
 */
export function openCanvasSeatsItself(win: { openedBy?: string; seats: Places }, device: string): boolean {
  return win.openedBy === device || win.seats.every(s => !s);
}

/**
 * Whether a turn-based window (Chess's White and Black) claims a side for this device now: the
 * rule of `seatsItself`, where `could` is whether it could write at the window's last look (null
 * before its first look, which is the window opening), and only while this device holds no side
 * and one is free. A writer who watched a full board is not seated later when a side frees.
 */
export function turnSeatClaim({ seats, me, canWrite, could = null, stopped = false }: {
  seats?: readonly ({ author: string } | null | undefined)[] | null;
  me?: string | null;
  canWrite: boolean;
  could?: boolean | null;
  stopped?: boolean;
}): boolean {
  if (!Array.isArray(seats) || !me) return false;
  const playing = seats.some(s => s && s.author === me);
  return seatsItself({ canWrite, could: Boolean(could), mounting: could === null, playing, stopped }) && seats.some(s => !s);
}

/**
 * Whether this tab holds the match clock at its start: only a player, only before the match has
 * any input fact, only while someone playing is not ready, and never after this player chose to
 * start anyway or once a live peer runs ahead of the start (the match has begun there).
 */
export function clockHeld({ seat, started, allReady, override = false, peerAhead = false }: {
  seat: number;
  started: boolean;
  allReady: boolean;
  override?: boolean;
  peerAhead?: boolean;
}): boolean {
  return seat >= 0 && !started && !allReady && !override && !peerAhead;
}

/** Who came, went or took over between two place tables, as plain notices. */
export function seatChanges(before: Places = [], after: Places = [], labels: DeviceLabels = null) {
  const out: { slot: number; kind: 'joined' | 'left' | 'replaced'; text: string }[] = [];
  const length = Math.max(before.length, after.length);
  for (let slot = 0; slot < length; slot++) {
    const p = before[slot] ?? null;
    const n = after[slot] ?? null;
    if (!p && n) out.push({ slot, kind: 'joined', text: `${personName(n.author, labels)} joined` });
    else if (p && !n) out.push({ slot, kind: 'left', text: `${personName(p.author, labels)} left` });
    else if (p && n && p.author !== n.author)
      out.push({ slot, kind: 'replaced', text: `${personName(n.author, labels)} took over from ${personName(p.author, labels)}` });
  }
  return out;
}

const ms = (ticks: number, hz: number) => Math.round(ticks * 1000 / hz);
const seconds = (ticks: number, hz: number) => (ticks / hz).toFixed(1) + ' s';

/**
 * The connection readout, from numbers the engine and the live link report: `tick` (this
 * replica's tick), `sealed` (the newest sealed tick), `peers` (`createLiveLink().peers()` minus
 * this player), `rollbacks` (ticks rolled back by each correction in the last `span` ms).
 */
export function netStats({ seat, tick, sealed, hz, delay, peers = [], rollbacks = [] }: {
  seat: number;
  tick: number;
  sealed: number;
  hz: number;
  delay: number;
  peers?: readonly { latest: number; now: number }[];
  rollbacks?: readonly number[];
}) {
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
  return Object.freeze({
    inputDelayMs: playing ? ms(delay, hz) : 0, predicted, behind, rollback, rollbackMs: ms(rollback, hz),
    open, level, text: parts.join(' · '),
  });
}

// Life ops (life-engine.mjs `ops`) that are worth telling everyone about; drawing is not.
const LIFE_EVENTS = Object.freeze({
  3: 'stamped a glider', 4: 'stamped a pulsar', 5: 'paused', 6: 'resumed', 7: 'stepped one generation',
  8: 'cleared the board', 9: 'stamped a soup', 11: 'stamped a glider gun',
});
/** Names by ticks per generation. */
export const LIFE_SPEEDS: Readonly<Record<number, string | undefined>> = Object.freeze({ 1: 'Fast', 2: 'Normal', 4: 'Slow', 8: 'Very slow' });

/**
 * A board's activity log: `add(facts)` takes [seat, tick, vector] input facts (live frames, this
 * seat's own inputs or sealed segments, in any order and repeated) and keeps each (seat, tick)
 * once. `entries()` lists the newest `limit`, newest first, with who did it.
 */
export function lifeActivity({ seats = () => [], labels = () => null, limit = 8 }: {
  seats?: () => Places;
  labels?: () => DeviceLabels;
  limit?: number;
} = {}) {
  const seen = new Map<string, Readonly<{ seat: number; tick: number; op: number; colour: string; text: string }>>();
  return {
    add(facts: Iterable<readonly [seat: number, tick: number, vector: readonly number[]]>) {
      let added = 0;
      for (const [seat, tick, vector] of facts) {
        const op = vector?.[0];
        if (op === undefined) continue;
        const speedTick = vector[1] ?? 1;
        const what = op === 10 ? 'set the speed to ' + (LIFE_SPEEDS[speedTick] ?? `one generation every ${speedTick} ticks`)
          : LIFE_EVENTS[op as keyof typeof LIFE_EVENTS];
        const key = seat + ':' + tick;
        if (!what || seen.has(key)) continue;
        const holder = seats()[seat];
        seen.set(key, Object.freeze({
          seat, tick, op, colour: seatColour(seat)?.hex ?? '',
          text: (holder ? personName(holder.author, labels()) : 'Someone') + ' ' + what,
        }));
        added++;
      }
      if (seen.size > limit * 4) {
        for (const [key] of [...seen].sort((a, b) => a[1].tick - b[1].tick).slice(0, seen.size - limit * 2))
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
export function touchVector(
  fields: InputFields,
  touch: { stick?: readonly string[]; dead?: number } | null | undefined,
  { stick = [0, 0], held = [] }: { stick?: readonly number[]; held?: Iterable<readonly [field: string, sign: number]> } = {},
) {
  const vector = fields.map(() => 0);
  const index = new Map(fields.map(([name], i) => [name, i]));
  const put = (name: string, amount: number) => {
    const i = index.get(name);
    if (i === undefined) return;
    const field = fields[i];
    if (!field) return;
    const [, min, max] = field;
    const value = Math.round(amount >= 0 ? amount * max : -amount * min);
    vector[i] = Math.max(min, Math.min(max, (vector[i] ?? 0) + value));
  };
  const dead = touch?.dead ?? 0.2;
  const axis = (v: number) => (Math.abs(v) < dead ? 0 : Math.max(-1, Math.min(1, v)));
  if (touch?.stick?.[0] !== undefined && touch.stick[1] !== undefined) {
    put(touch.stick[0], axis(stick[0] ?? 0));
    put(touch.stick[1], -axis(stick[1] ?? 0));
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
/** A stamp's engine op, box and live cells (`cells` null for the random soup). */
export type LifeStamp = Readonly<{ op: number; w: number; h: number; turns: boolean; cells: number[][] | null }>;
export const LIFE_STAMPS: Readonly<Record<'glider' | 'pulsar' | 'gun' | 'soup', LifeStamp> & Record<string, LifeStamp | undefined>> = Object.freeze({
  glider: Object.freeze({ op: 3, w: 3, h: 3, turns: true, cells: GLIDER }),
  pulsar: Object.freeze({ op: 4, w: 13, h: 13, turns: false, cells: PULSAR }),
  gun: Object.freeze({ op: 11, w: 36, h: 9, turns: true, cells: GUN }),
  soup: Object.freeze({ op: 9, w: 16, h: 16, turns: false, cells: null }),
});

/** The input that stamps `name` centred on cell (x, y) of a `width` x `height` torus. */
export function stampInput(name: string, x: number, y: number, facing: number, width: number, height: number) {
  const stamp = LIFE_STAMPS[name];
  if (!stamp) throw new TypeError('Unknown stamp');
  const wrap = (v: number, n: number) => ((v % n) + n) % n;
  return [stamp.op, wrap(x - (stamp.w >> 1), width), wrap(y - (stamp.h >> 1), height), stamp.turns ? facing & 3 : 0, 0];
}

/** The cells `stampInput(...)` brings to life, as [x, y] (null for the random soup). */
export function stampCells(name: string, x: number, y: number, facing: number, width: number, height: number) {
  const stamp = LIFE_STAMPS[name] as LifeStamp; // stampInput refuses an unknown one
  const [, ox = 0, oy = 0, a = 0] = stampInput(name, x, y, facing, width, height);
  if (!stamp.cells) return null;
  return stamp.cells.map(([dx = 0, dy = 0]) => [(ox + (a & 1 ? stamp.w - 1 - dx : dx)) % width, (oy + (a & 2 ? stamp.h - 1 - dy : dy)) % height]);
}

/**
 * After a place claim the page made for the person failed: how long until it tries again, or null
 * when the log refused it (a `wm:` code, the log's answer, final). Anything else (the workspace
 * still opening, the network) never reached the log: it is tried again, sooner first, so an opener
 * ends up playing, or watching because the game is full, without waiting for anything to redraw.
 */
export function seatClaimRetryMs(error: unknown, tries: number): number | null {
  if (/^wm:/u.test(String((error as { message?: unknown } | null | undefined)?.message ?? error ?? ''))) return null;
  return Math.min(250 * 2 ** tries, 8000);
}

// Keep a short press through the next sample. Releasing a key already sampled
// drops it immediately; auto-repeat never synthesizes another tap.
export function sampledKeys() {
  const held = new Set<string>();
  const pending = new Set<string>();
  return {
    down(code: string) { if (!held.has(code)) pending.add(code); held.add(code); },
    up(code: string) { return held.delete(code); },
    has(code: string) { return held.has(code) || pending.has(code); },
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
export function lifePauseEnd(
  vector: readonly number[] | null | undefined,
  { atTick, paused, segment, limit }: { atTick: number; paused: boolean; segment: number; limit: number },
): number | null {
  const op = vector?.[0];
  if (op !== 5 && !(op === 7 && paused)) return null;
  return Math.min(limit, (Math.floor(atTick / segment) + 1) * segment);
}

export function needsStep(target: number, last: number, queued: number, durable: unknown, sinceStats: number): boolean {
  return target !== last || queued > 0 || Boolean(durable) || sinceStats >= 250;
}
