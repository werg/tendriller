// A followed seat invite (`#/window/<id>/seat/<n>`, desktop-links.mjs): page.mjs records it when
// it focuses the window, and the window's simulation view offers that seat once it mounts. An
// offer is only a highlight with one button: taking the seat is still the visitor's own click.
const offers = new Map();
const listeners = new Set();

/** Offer seat `seat` (0-based) of shared window `id` to this tab. */
export function offerSeat(id, seat) {
  if (typeof id !== 'string' || !Number.isSafeInteger(seat) || seat < 0 || seat > 15) return;
  offers.set(id, seat);
  for (const listener of [...listeners]) listener(id, seat);
}

/** The seat offered for window `id`, once: reading it clears it. */
export function takeSeatOffer(id) {
  const seat = offers.get(id);
  offers.delete(id);
  return seat ?? null;
}

/** Call `listener(id, seat)` for every later offer; returns the unsubscribe function. */
export function onSeatOffer(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
