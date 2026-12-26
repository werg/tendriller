// Where a shared window goes when it arrives on this desktop. The stage shows at most two windows
// (one on a phone). A window this person opens, or a link they follow, takes the stage as before.
// A window someone else opens (a new app, a fork, a take-over) takes a stage place only if one is
// free, or held by someone else's window that this person is not using: what they opened themselves
// stays where it is until they move it. A window they are using is the focused
// one, one they play in, one focused in the last two minutes, or one typed or clicked into in the
// last 30 seconds. Otherwise the new window waits in the taskbar, and one calm notice says who
// opened what, with Show. Windows that were already in the room when this person got in (catching
// up on admission, like a cold load) are not news: they fill free places, and the rest sit in the
// taskbar without a notice. Pure: page.mjs keeps the clocks and the toast.

/** A window focused this recently is still in use. */
export const RECENT_FOCUS_MS = 2 * 60_000;
/** A window typed or clicked into this recently is still in use. */
export const RECENT_INPUT_MS = 30_000;

/** Whether this person is using a window: playing in it, or focused or typed into it lately. */
export function windowInUse({ now, playing = false, focusedAt = -Infinity, inputAt = -Infinity }: {
  now: number;
  playing?: boolean;
  focusedAt?: number;
  inputAt?: number;
}): boolean {
  return Boolean(playing) || now - focusedAt < RECENT_FOCUS_MS || now - inputAt < RECENT_INPUT_MS;
}

export interface ArrivalPlaceOptions {
  id: string;
  own?: boolean;
  followed?: boolean;
  caughtUp?: boolean;
  stage?: (string | null | undefined)[];
  places?: number;
  focused?: string | null;
  inUse?: (id: string) => unknown;
  mine?: (id: string) => unknown;
}

/**
 * Where window `id`, just arrived, goes: `{ stage: true, replaces }` (`replaces` is the stage
 * window it takes the place of, or null for a free place) or `{ stage: false, notice }` (the
 * taskbar; `notice`: say who opened it). `own`: this person opened it. `followed`: they followed a
 * link to it. `caughtUp`: it was in the room before this person got in (admission). `stage`:
 * the windows on stage before it came, `places` how many fit (2, or 1 on a phone). `focused`: the
 * window in use now. `inUse(id)`: `windowInUse` for a window on stage. `mine(id)`: this person opened it.
 */
export function arrivalPlace({ id, own = false, followed = false, caughtUp = false, stage = [], places = 2, focused = null, inUse = () => false, mine = () => false }: ArrivalPlaceOptions) {
  const shown = ([...new Set(stage)].filter(x => x && x !== id) as string[]).slice(0, places);
  if (shown.length < places) return { stage: true, replaces: null };
  if (caughtUp && !own && !followed) return { stage: false, notice: false };
  if (own || followed || id === focused) return { stage: true, replaces: shown.find(x => x !== focused) ?? shown.at(-1) };
  const idle = shown.find(x => x !== focused && !mine(x) && !inUse(x));
  return idle ? { stage: true, replaces: idle } : { stage: false, notice: true };
}

/** The notice for windows that wait in the taskbar: "Ada opened Doom Clone" (and "and 2 more"). */
export function arrivalNotice(who: string | null | undefined, title: string | null | undefined, count = 1): string {
  const name = who ? (who[0] ?? '').toUpperCase() + who.slice(1) : 'Someone';
  return `${name} opened ${title || 'a window'}` + (count > 1 ? ` and ${count - 1} more` : '');
}
