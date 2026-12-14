// The tour's Game of Life step (tour.mjs, built-in id `life`, replaced here): open the shared
// board, take a seat and draw or stamp. It completes when a Life match on this desktop gains an
// input on the log after the step began: a real change, never a timer.
import { registerTourStep } from './tour.mjs';

/** How much input the Life matches on this desktop hold: sealed segments plus open ones. */
export function lifeInputs(windows = []) {
  let total = 0;
  for (const w of windows) if (w?.appName === 'life' && w.sim) total += w.sim.sealed - w.sim.start + (w.sim.open?.length ?? 0);
  return total;
}

registerTourStep({
  id: 'life', order: 30, title: 'Draw together in the Game of Life',
  body: 'Take a free seat (Join P1 to P4), then drag to draw, or pick Glider gun and click to stamp one; R turns it. ' +
    'Everyone with the board open sees your pointer, your cells, and who paused, stamped or changed the speed.',
  available: ctx => ctx.has('life'),
  run: ctx => ctx.openScene('life'),
  done: async (ctx, signal) => {
    const before = lifeInputs(ctx.state().windows);
    await ctx.waitFor(state => lifeInputs(state.windows) > before, signal);
  },
});
