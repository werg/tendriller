// The tour's game steps (tour.mjs). `freedoom`: open Freedoom, take a seat and play together; it
// completes when a Freedoom match gains an input on the log. `life` (the built-in id, replaced
// here): open the shared board, take a seat and draw or stamp; it completes when a Life match gains
// an input on the log. Each waits for a real change after the step began, never a timer.
import { registerTourStep } from './tour.mjs';

/** How much input app `app`'s matches on this desktop hold: sealed segments plus open ones. */
export function simInputs(/** @type {readonly Partial<import('./desktop-store.mjs').DesktopWindow>[]} */ windows = [], app = 'life') {
  let total = 0;
  for (const w of windows) if (w?.appName === app && w.sim) total += w.sim.sealed - w.sim.start + (w.sim.open?.length ?? 0);
  return total;
}
export const lifeInputs = (/** @type {readonly Partial<import('./desktop-store.mjs').DesktopWindow>[]} */ windows) => simInputs(windows, 'life');

registerTourStep({
  id: 'freedoom', order: 15, title: 'Play a Doom clone',
  body: 'Doom Clone runs in real time for up to 4 players. There is no server: every browser runs the game. ' +
    'Join a seat, choose Invite friends, and play together in real time.',
  available: ctx => ctx.has('freedoom') && ctx.state().canWrite,
  run: ctx => ctx.openScene('freedoom'),
  done: async (ctx, signal) => {
    const before = simInputs(ctx.state().windows, 'freedoom');
    await ctx.waitFor(state => simInputs(state.windows, 'freedoom') > before, signal);
  },
});

registerTourStep({
  id: 'life', order: 30, title: 'Draw together in the Game of Life',
  body: 'Drag to draw, or pick Glider gun and click to stamp one; R turns it. ' +
    'Everyone with the board open sees your pointer, your cells, and who paused, stamped or changed the speed.',
  available: ctx => ctx.has('life'),
  run: ctx => ctx.openScene('life'),
  done: async (ctx, signal) => {
    const before = lifeInputs(ctx.state().windows);
    await ctx.waitFor(state => lifeInputs(state.windows) > before, signal);
  },
});
