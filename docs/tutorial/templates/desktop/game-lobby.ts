// What a game's lobby shows (live-games.ts): who plays (name, colour), how many watch, whether this
// tab plays or watches, what changed, and how far the run is ahead of the others and corrected.
// Pure (no DOM, no kit imports), so every rule here is tested in Node (game-lobby.test.ts);
// live-view.ts shows it. Chess uses the rules about claiming a side.
//
// Underneath a game has seats in its process tree: each free, held by a device, or held by one that
// was away so long that anyone may take it. People never see them: Play sits a writer down on any
// free one, the log picking in its order, and the colour a player shows is its seat's.
import { guestName } from './guest-name.ts';
import type { InputField } from './live-games.ts';

/** Who holds a seat: the id of the device's key, and when it last played (log time). */
export interface SeatHolder { readonly key: string; readonly atMs?: number }
export type Seats = readonly (SeatHolder | null | undefined)[];
/** Presence names by device. */
export type DeviceLabels = { get?: (author: string) => unknown } | null | undefined;
export interface LobbyPlayer {
  readonly slot: number;
  readonly here: boolean;
  readonly you: boolean;
  readonly colour: string;
  readonly colourName: string;
  readonly name: string;
  readonly away: boolean;
}

/** After so long without a stretch of theirs in the log somebody's seat is free (the OS's LIVE_IDLE_MS). */
export const AWAY_MS = 10 * 60_000;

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

export interface LobbyViewOptions {
  readonly seats?: Seats;
  /** This device, and the seat this very tab plays on (-1: it watches). */
  readonly me?: string | undefined;
  readonly seat?: number;
  /** Whether anything was played yet, as far as the log says. */
  readonly started?: boolean;
  readonly canWrite?: boolean;
  readonly labels?: DeviceLabels;
  /** The devices that have the window open (presence), for the watcher count. */
  readonly viewers?: readonly (string | null | undefined)[];
  readonly now?: number;
}

/**
 * The lobby for `seats` seen from this tab.
 * - `players`: who plays, in seat order. `away`: idle so long that anyone may take over.
 * - `place`: where Play sits this tab: its device's own seat first, else the first free one; -1
 *   while it plays, may not write, or the game is full. `returning` says it is the device's own.
 * - `watching`: how many people watch, this tab included while it watches.
 * - `started`: whether there is a game to join: something was played, or somebody else sits there. The
 *   log's tick stays 0 while they do nothing, as nothing is put there then.
 */
export function lobbyView({ seats = [], me, seat = -1, started = false, canWrite = false, labels = null, viewers = [], now = Date.now() }: LobbyViewOptions) {
  const own = seats.findIndex(s => s && s.key === me);
  const away = (s: SeatHolder) => s.key !== me && s.atMs !== undefined && s.atMs + AWAY_MS < now;
  const players: readonly LobbyPlayer[] = Object.freeze(seats.flatMap((holder, slot) => {
    if (!holder) return [];
    const you = holder.key === me, here = you && slot === seat, colour = seatColour(slot);
    return [Object.freeze({
      slot, here, you, colour: colour?.hex ?? '', colourName: colour?.name ?? '',
      name: you ? 'You' : personName(holder.key, labels), away: away(holder),
    })];
  }));
  const free = seats.filter(s => !s || away(s)).length;
  const place = !canWrite || seat >= 0 ? -1 : own >= 0 ? own : seats.findIndex(s => !s || away(s));
  const role = seat >= 0 ? 'player' as const : 'spectator' as const;
  const playing = new Set(seats.flatMap(s => (s ? [s.key] : [])));
  const watching = new Set(viewers.filter(device => device && device !== me && !playing.has(device))).size + (role === 'spectator' ? 1 : 0);
  const count = players.filter(p => !p.away).length;
  const headline = role === 'player' ? `You're playing in ${seatColour(seat)?.name ?? 'seat ' + (seat + 1)}`
    : 'Watching' + (count ? ` · ${count} ${count === 1 ? 'player' : 'players'}` : '') +
      (!canWrite ? ' · you can watch only' : place >= 0 ? ' · there is room to join' : ' · the game is full');
  const friends = free - (seat >= 0 ? 0 : 1);
  const invite = !started && canWrite && friends > 0
    ? `Invite up to ${friends} ${friends === 1 ? 'friend' : 'friends'} to play together in real time` : null;
  return Object.freeze({ seat, role, started: started || seats.some(s => s && s.key !== me), free, place, returning: place >= 0 && place === own, players, watching, headline, invite });
}
export type LobbyView = ReturnType<typeof lobbyView>;

/**
 * Whether the page seats this person by itself now, so they press nothing to play: when the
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
 * Whether an open board (Life) seats this device with no press: the device that asked for it, even if
 * another one's start came first in the log, or whoever first finds every seat free. Anyone else sits
 * by drawing.
 */
export function openBoardSeatsItself(seats: Seats, askedHere: boolean): boolean {
  return askedHere || seats.every(s => !s);
}

/**
 * Whether an open board seats the device `me` now, over all that the log says of its start. `start`: this
 * page's own start, `taken` as far as is known here, or another one came first; `wanted`: somebody here
 * asked for the board, and doesn't merely watch. The log may put another start before one that was
 * taken here, and the seat that came with it is gone then: whoever wanted the board sits down beside the
 * other, though the game runs here already. One who lost their seat in another way doesn't.
 */
export function boardSeating(me: string) {
  let wanted = false, began = false, takenBack = false;
  return {
    /** Whether this page started the board or somebody here asked for it. */
    get here() { return began || wanted; },
    start({ taken, wanted: asked }: { taken: boolean; wanted: boolean }): void { began = taken; wanted = asked; takenBack = false; },
    /** What the log says now: who holds the `seats` and who started it (`owner`). `seat`: the one the run here plays on; null: none runs. */
    sits({ seats, owner, seat }: { seats: Seats; owner: string | undefined; seat: number | null }): boolean {
      if (began && owner !== undefined && owner !== me) { began = false; takenBack = wanted; }
      if (seats.some(s => s?.key === me)) { takenBack = false; return false; }
      if (seat !== null) {
        // A run that hasn't heard yet that its seat is gone would refuse to sit: this is asked again when it has
        if (!takenBack || seat >= 0) return false;
        takenBack = false;
        return true;
      }
      return openBoardSeatsItself(seats, began || wanted);
    },
  };
}

/**
 * Whether a board stands still here: it is paused, its player does nothing, and nobody else has it
 * open. Whoever only watches counts as well: they get what was done last from the player's run, also
 * when their own opens after it. What was done last counts a few ticks later (`acted`: up to that one),
 * and the board goes on (`tick`) until it shows.
 */
export function boardRests({ paused, idle, tick, acted, me, seat, viewers }: {
  paused: boolean; idle: boolean; tick: number; acted: number; me: string; seat: number; viewers: readonly string[];
}): boolean {
  return paused && idle && tick >= acted && seat >= 0 && viewers.every(device => device === me);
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

/** Who came, went or took over between two seat tables, as plain notices. */
export function seatChanges(before: Seats = [], after: Seats = [], labels: DeviceLabels = null) {
  const out: { slot: number; kind: 'joined' | 'left' | 'replaced'; text: string }[] = [];
  for (let slot = 0; slot < Math.max(before.length, after.length); slot++) {
    const p = before[slot] ?? null, n = after[slot] ?? null;
    if (!p && n) out.push({ slot, kind: 'joined', text: `${personName(n.key, labels)} joined` });
    else if (p && !n) out.push({ slot, kind: 'left', text: `${personName(p.key, labels)} left` });
    else if (p && n && p.key !== n.key) out.push({ slot, kind: 'replaced', text: `${personName(n.key, labels)} took over from ${personName(p.key, labels)}` });
  }
  return out;
}

const seconds = (ticks: number, hz: number) => (ticks / hz).toFixed(1) + ' s';
const ticksIn = (ticks: number, hz: number) => `${ticks} ${ticks === 1 ? 'tick' : 'ticks'} (${Math.round(ticks * 1000 / hz)} ms)`;

/**
 * The connection in numbers of the run itself: its `tick`, up to where every input is known
 * (`closed`) and in the log (`sealed`), and the ticks it ran again in each step of the last while.
 */
export function netStats({ seat, tick, closed, sealed, hz, delay, others, corrected = [] }: {
  readonly seat: number;
  readonly tick: number;
  readonly closed: number;
  readonly sealed: number;
  readonly hz: number;
  readonly delay: number;
  /** Players elsewhere. */
  readonly others: number;
  readonly corrected?: readonly number[];
}) {
  const rollback = corrected.length ? Math.max(...corrected) : 0, open = Math.max(0, tick - sealed);
  const predicted = others ? Math.max(0, tick - closed) : 0;
  const parts = [];
  if (seat >= 0) parts.push(`input delay ${Math.round(delay * 1000 / hz)} ms`);
  if (others) parts.push(`predicting ${ticksIn(predicted, hz)}`);
  parts.push(rollback ? `corrected ${ticksIn(rollback, hz)}` : 'no corrections');
  parts.push(`last ${seconds(open, hz)} not yet in the log`);
  const level = !others ? 'solo' as const : rollback > hz / 2 || predicted > hz ? 'poor' as const
    : rollback > hz / 7 || predicted > hz / 2 ? 'fair' as const : 'good' as const;
  return Object.freeze({ predicted, rollback, open, level, text: parts.join(' · ') });
}

/**
 * A touch stick and buttons as an input vector: `stick` [dx, dy] in -1..1 (screen axes, up is
 * negative) drives the fields `touch.stick` names ([x field, y field], up is positive on the y
 * field); `held` names the touch buttons held, each [field, sign]. Values are scaled to each
 * field's bound and clamped, so a vector from touch is always one the profile accepts.
 */
export function touchVector(
  fields: readonly InputField[],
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

/**
 * After a place claim the page made for the person failed: how long until it tries again, or null
 * when the log refused it (a `wm:` or `proc:` code, the log's answer, final). Anything else (the workspace
 * still opening, the network) never reached the log: it is tried again, sooner first, so an opener
 * ends up playing, or watching because the game is full, without waiting for anything to redraw.
 */
export function seatClaimRetryMs(error: unknown, tries: number): number | null {
  if (/^(?:wm|proc):/u.test(String((error as { message?: unknown } | null | undefined)?.message ?? error ?? ''))) return null;
  return Math.min(250 * 2 ** tries, 8000);
}

// Held keys. A short press stays until a tick took it: `read()` before the keys are sent, `taken()`
// once a tick had them. Auto-repeat never makes another press.
export function sampledKeys() {
  const held = new Set<string>(), pending = new Set<string>();
  let read = new Set<string>();
  return {
    down(code: string) { if (!held.has(code)) pending.add(code); held.add(code); },
    up(code: string) { return held.delete(code); },
    has(code: string) { return held.has(code) || pending.has(code); },
    read() { read = new Set(pending); },
    taken() { for (const code of read) pending.delete(code); read.clear(); },
    clear() { held.clear(); pending.clear(); read.clear(); },
  };
}
