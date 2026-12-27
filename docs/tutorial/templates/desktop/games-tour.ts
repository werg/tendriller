// The tour's game steps (tour.ts). `freedoom`: open Freedoom, take a seat and play together.
// `life`: open the shared board and draw or stamp. Each completes when something this person did in
// the game counted after the step began, never by a timer.
import { registerTourStep } from './tour.ts';
import type { TourContext } from './tour.ts';

const playedMore = (game: string) => async (ctx: TourContext, signal: AbortSignal) => {
  const plays = (state = ctx.state()) => state.plays?.[game] ?? 0, before = plays();
  await ctx.waitFor(state => plays(state) > before, signal);
};

registerTourStep({
  id: 'freedoom', order: 15, title: 'Play Freedoom together, peer to peer',
  body: 'Up to 4 players, with no game server. Each browser runs the game and sends the others only its key presses. ' +
    'Late ones rewind and replay, so every screen ends up the same: eventually consistent. Choose Join Game, then Invite friends.',
  available: ctx => ctx.has('freedoom') && ctx.state().canWrite,
  run: ctx => ctx.openScene('freedoom'),
  act: { label: 'Invite a player', run: ctx => ctx.invite() },
  done: playedMore('freedoom'),
});

registerTourStep({
  id: 'life', order: 30, title: 'Draw together in the Game of Life',
  body: 'Drag to draw, or pick Glider gun and click to stamp one; R turns it. ' +
    'Everyone with the board open sees your pointer, your cells, and who paused, stamped or changed the speed.',
  available: ctx => ctx.has('life'),
  run: ctx => ctx.openScene('life'),
  done: playedMore('life'),
});
