// Seats in a turn-based app window (Chess): White holds seat 1 (slot 0), Black seat 2 (slot 1),
// claimed and released with `setSeat` (`turnSeat`).
// Only the holder of a side makes that side's moves; anyone seated may ask the engine, change the
// settings or start a new game; a spectator writes nothing and can still Verify in its browser.
// A seat whose holder saved nothing for ten minutes is free to take (`turnSeatFreed`).
// Self-contained: the window manager's reducer embeds these functions' source (domain.ts).

/** who holds a side, and when they last joined or saved */
export type Seat = { author: string; client?: string; activeMs?: number };

/** How long a holder may save nothing before another player may take the seat. */
export const TURN_SEAT_IDLE_MS = 10 * 60 * 1000;

/**
 * The refusal for saving `point` to window `w` as `author`, or null when it may. A hand move
 * names its side (`m:<uci>:w|b`, chess-game.mjs); replaying the step checks that side is to move.
 */
export function turnSeatRule(
  w: { seats?: (Seat | null)[]; points?: unknown[] } | null | undefined,
  point: { action?: { command?: unknown } | null } | null | undefined,
  author: string,
): string | null {
  if (!Array.isArray(w?.seats)) return null;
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
 * than ten minutes before), so a join may take it; else `w` itself.
 */
export function turnSeatFreed<W extends { seats?: (Seat | null)[] } | null | undefined>(w: W, slot: number, at: number): W {
  const idleMs = 10 * 60 * 1000;
  if (!Array.isArray(w?.seats) || !Number.isSafeInteger(slot)) return w;
  const holder = w.seats[slot];
  if (!holder || (holder.activeMs ?? 0) + idleMs >= at) return w;
  const seats = w.seats.slice();
  seats[slot] = null;
  return { ...w, seats };
}

/** What `setSeat` asks. */
export interface SeatClaim { join?: boolean; client?: string; slot?: number; epoch?: number }

/**
 * Take a seat (`join`) or free one, in the log's order: the window after it and the seat, the very
 * window where nothing changes (already seated there, none free: slot -1), or the refusal. A join
 * without a slot takes the player's own seat, else the first free one. Freeing somebody else's
 * takes `mayRelease` and the epoch they saw.
 */
export function turnSeat<W extends { seats?: (Seat | null)[]; epoch: number }>(
  w: W | null | undefined,
  claim: SeatClaim,
  author: string,
  mayRelease: boolean,
): { ok: false; code: string } | { ok: true; w: W; slot: number } {
  const fail = (code: string) => ({ ok: false as const, code });
  const { join, client, epoch } = claim;
  let { slot } = claim;
  if (!w?.seats || typeof join !== 'boolean' || typeof client !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(client)) return fail('wm:invalid_seat');
  if (join && slot === undefined) {
    const own = w.seats.findIndex(s => s?.author === author);
    if (own >= 0 && w.seats[own]?.client === client) return { ok: true, w, slot: own };
    slot = own >= 0 ? own : w.seats.findIndex(s => !s);
    if (slot < 0) return { ok: true, w, slot };
  }
  if (typeof slot !== 'number' || !Number.isSafeInteger(slot) || slot < 0 || slot >= w.seats.length) return fail('wm:invalid_seat');
  const seats = w.seats.slice(), holder = seats[slot];
  if (join) {
    if (holder && holder.author !== author) return fail('wm:seat_taken');
    if (seats.some((s, i) => i !== slot && s?.author === author)) return fail('wm:already_seated');
    seats[slot] = { author, client };
  } else {
    if (!holder) return { ok: true, w, slot };
    if (holder.author !== author && !mayRelease) return fail('wm:seat_owner');
    if (holder.author !== author && w.epoch !== epoch) return fail('wm:seat_changed');
    seats[slot] = null;
  }
  return { ok: true, w: { ...w, seats, epoch: w.epoch + 1 }, slot };
}

/** `seats` with `author`'s seat marked active at `at` (it joined, or saved a step). */
export function turnSeatActive<S extends (Seat | null)[] | null | undefined>(seats: S, author: string, at: number): S | (Seat | null)[] {
  return Array.isArray(seats) ? seats.map(s => s && s.author === author ? { ...s, activeMs: at } : s) : seats;
}

/**
 * What a window's app hears about its seats: per slot whether it is held, whether by this
 * browser, the holder's name from its device key (never the key or an account id), and for
 * another browser's seat `idleAt`, the time from which a join may take it (`turnSeatFreed`).
 * `name(key)` is trust-ui.ts keyName.
 */
export function frameSeats(seats: readonly (Seat | null)[] | null | undefined, me: string | null | undefined, name: (author: string) => unknown) {
  if (!Array.isArray(seats)) return null;
  return seats.map(s => s ? {
    held: true,
    mine: s.author === me,
    by: String(name(s.author)).slice(0, 40),
    ...(s.author !== me && { idleAt: (s.activeMs ?? 0) + TURN_SEAT_IDLE_MS }),
  } : { held: false, mine: false, by: null });
}
