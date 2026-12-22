// Seats in a turn-based app window (Chess): White holds seat 1 (slot 0), Black seat 2 (slot 1),
// claimed and released with the same `setSeat` as a simulation (kit simulation-runtime `seat()`).
// Only the holder of a side makes that side's moves; anyone seated may ask the engine, change the
// settings or start a new game; a spectator writes nothing and can still Verify in its browser.
// A seat whose holder saved nothing for ten minutes is free to take (`turnSeatFreed`).
// Self-contained: the window manager's reducer embeds these functions' source (domain.mjs).

/** @typedef {{ author: string, activeMs?: number }} Seat who holds a side, and when they last joined or saved */

/** How long a holder may save nothing before another player may take the seat. */
export const TURN_SEAT_IDLE_MS = 10 * 60 * 1000;

/**
 * The refusal for saving `point` to window `w` as `author`, or null when it may. A hand move
 * names its side (`m:<uci>:w|b`, chess-game.mjs); replaying the step checks that side is to move.
 * @param {{ seats?: (Seat | null)[], sim?: unknown, points?: unknown[] } | null | undefined} w
 * @param {{ action?: { command?: unknown } | null } | null | undefined} point
 * @param {string} author
 */
export function turnSeatRule(w, point, author) {
  if (!Array.isArray(w?.seats) || w.sim) return null;
  // The window's first save sets up the game; nobody can sit before the window exists
  if (!w.points?.length) return null;
  const seated = w.seats.some(s => s && s.author === author);
  const command = point?.action?.command;
  const steps = Array.isArray(command) && command[0] === 'chess' ? command.slice(2) : null;
  if (!steps) return seated ? null : 'wm:not_seated';
  for (const step of steps) {
    if (typeof step === 'string' && step.startsWith('m:')) {
      const side = /^m:[a-h][1-8][a-h][1-8][qrbn]?:([wb])$/.exec(step)?.[1];
      const slot = side === 'w' ? 0 : side === 'b' ? 1 : -1;
      if (slot < 0 || w.seats[slot]?.author !== author) return 'wm:not_your_seat';
    } else if (!seated) return 'wm:not_seated';
  }
  return null;
}

/**
 * `w` with seat `slot` freed when its holder is idle at time `at` (it last joined or saved more
 * than ten minutes before), so a join may take it; else `w` itself. Not for a simulation, whose
 * seats go stale by sealed ticks instead.
 * @template {{ seats?: (Seat | null)[], sim?: unknown } | null | undefined} W
 * @param {W} w
 * @param {number} slot
 * @param {number} at
 * @returns {W}
 */
export function turnSeatFreed(w, slot, at) {
  const idleMs = 10 * 60 * 1000;
  if (!Array.isArray(w?.seats) || w.sim || !Number.isSafeInteger(slot)) return w;
  const holder = w.seats[slot];
  if (!holder || (holder.activeMs ?? 0) + idleMs >= at) return w;
  const seats = w.seats.slice();
  seats[slot] = null;
  return { ...w, seats };
}

/**
 * `seats` with `author`'s seat marked active at `at` (it joined, or saved a step).
 * @template {(Seat | null)[] | null | undefined} S
 * @param {S} seats
 * @param {string} author
 * @param {number} at
 * @returns {S | (Seat | null)[]}
 */
export function turnSeatActive(seats, author, at) {
  return Array.isArray(seats) ? seats.map(s => s && s.author === author ? { ...s, activeMs: at } : s) : seats;
}

/**
 * What a window's app hears about its seats: per slot whether it is held, whether by this
 * browser, the holder's name from its device key (never the key or an account id), and for
 * another browser's seat `idleAt`, the time from which a join may take it (`turnSeatFreed`).
 * `name(key)` is trust-ui.mjs keyName.
 * @param {readonly (Seat | null)[] | null | undefined} seats
 * @param {string | null | undefined} me
 * @param {(author: string) => unknown} name
 */
export function frameSeats(seats, me, name) {
  if (!Array.isArray(seats)) return null;
  return seats.map(s => s ? { held: true, mine: s.author === me, by: String(name(s.author)).slice(0, 40),
    ...(s.author !== me && { idleAt: (s.activeMs ?? 0) + TURN_SEAT_IDLE_MS }) } : { held: false, mine: false, by: null });
}
