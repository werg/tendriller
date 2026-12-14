// Seats in a turn-based app window (Chess): White holds seat 1 (slot 0), Black seat 2 (slot 1),
// claimed and released with the same `setSeat` as a simulation (kit simulation-runtime `seat()`).
// Only the holder of a side makes that side's moves; anyone seated may ask the engine, change the
// settings or start a new game; a spectator writes nothing and can still Verify in its browser.
// Self-contained: the window manager's reducer embeds `turnSeatRule.toString()` (domain.mjs).

/**
 * The refusal for saving `point` to window `w` as `author`, or null when it may. A hand move
 * names its side (`m:<uci>:w|b`, chess-game.mjs); replaying the step checks that side is to move.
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
 * What a window's app hears about its seats: per slot whether it is held, whether by this
 * browser, and the holder's name from its device key (never the key or an account id).
 * `name(key)` is trust-ui.mjs keyName.
 */
export function frameSeats(seats, me, name) {
  if (!Array.isArray(seats)) return null;
  return seats.map(s => s ? { held: true, mine: s.author === me, by: String(name(s.author)).slice(0, 40) } : { held: false, mine: false, by: null });
}
