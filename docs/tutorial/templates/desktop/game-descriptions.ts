// Game canvases in words, from each game's own state, for screen readers: a description the
// canvas points to (read when the reader asks or focuses the canvas), and a few events worth
// saying without being asked. Updated at a calm rate, never per frame. Joins and leaves are
// already spoken by the lobby feed (live-view.ts), so they are not repeated here.
import { announce } from './desktop-design.ts';
import { seatColour } from './game-lobby.ts';

const SPEED: Readonly<Record<number, string>> = { 1: 'fast', 2: 'normal', 4: 'slow', 8: 'very slow' };
const count = (n: unknown) => Number(n ?? 0).toLocaleString('en-US');
const plural = (n: number, one: string, many: string) => `${count(n)} ${n === 1 ? one : many}`;

export interface Player {
  here?: boolean;
  name?: string;
  colourName?: string;
}

/** A game's heads-up display, by field. */
export interface GameValues {
  generation?: number;
  alive?: number;
  paused?: unknown;
  speed?: number;
  health?: number;
  armor?: number;
  ammo?: number;
}

/** One reading of a game, for describing it. */
export interface GameState {
  values?: GameValues;
  cursor?: { x: number; y: number; alive?: boolean } | null;
  players?: readonly Player[];
  seat?: number;
  title?: string;
}

/** "Playing: you (green), Ada (indigo)." from the lobby's players (game-lobby.ts lobbyView().players). */
export function whoText(players: readonly Player[] = []): string {
  return players.length ? 'Playing: ' + players.map(p => `${p.here ? 'you' : p.name} (${p.colourName})`).join(', ') + '.' : 'No one is playing.';
}

/**
 * Game of Life: `values` is the seat's heads-up display (generation, alive, paused, speed);
 * `cursor` the board cell under the pointer or keyboard cursor, `{ x, y, alive }`.
 */
export function describeLife({ values = {}, cursor = null, players = [] }: { values?: GameValues; cursor?: { x: number; y: number; alive?: boolean } | null; players?: readonly Player[] } = {}): string {
  const parts = [`Game of Life, generation ${count(values.generation)}, ${plural(values.alive ?? 0, 'live cell', 'live cells')}`];
  if (values.paused) parts.push('paused');
  else if (values.speed !== undefined && SPEED[values.speed]) parts.push(`running ${SPEED[values.speed]}`);
  let text = parts.join(', ') + '.';
  if (cursor) text += ` Cell column ${cursor.x + 1}, row ${cursor.y + 1}${cursor.alive === undefined ? '' : cursor.alive ? ', alive' : ', empty'}.`;
  return text + ' ' + whoText(players);
}

/** Freedoom: your health, armor and ammo, or those of the first player, whom a watcher follows. */
export function describeFreedoom({ values = {}, seat = -1, players = [], title = 'Freedoom' }: { values?: GameValues; seat?: number; players?: readonly Player[]; title?: string } = {}): string {
  const who = seat >= 0 ? 'You' : `Watching the ${seatColour(0)?.name ?? 'first'} player`;
  const health = values.health ?? 0;
  const state = health <= 0 ? 'down' : `health ${count(health)}, armor ${count(values.armor)}, ammo ${count(values.ammo)}`;
  return `${title}. ${who}: ${state}. ${whoText(players)}`;
}

/** What to say without being asked, between two readings of the same game. */
export function gameEvents(kind: string | undefined, before: GameState | null | undefined, after: GameState): string[] {
  if (!before) return [];
  const a = before.values ?? {}, b = after.values ?? {};
  const said: string[] = [];
  if (kind === 'life') {
    if (!a.paused && b.paused) said.push('Paused');
    if (a.paused && !b.paused) said.push('Running');
    if ((a.alive ?? 0) > 0 && (b.alive ?? 0) === 0) said.push('The board is empty');
  } else if (kind === 'freedoom' && (after.seat ?? -1) >= 0 && before.seat === after.seat) {
    const was = a.health ?? NaN, now = b.health ?? NaN;
    if (was > 0 && now <= 0) said.push('You are down');
    else if (was > 25 && now > 0 && now <= 25) said.push(`Health low: ${now}`);
    if ((a.ammo ?? 0) > 0 && b.ammo === 0) said.push('Out of ammo');
  }
  return said;
}

export interface CanvasDescriptionOptions {
  kind?: string;
  read?: () => GameState | null | undefined;
  every?: number;
  describe?: (state: GameState) => string;
  say?: (text: string) => unknown;
  doc?: Document;
}

/**
 * Describe `canvas` from `read()` (the game's current state for describe and gameEvents) every
 * `every` ms while it is on screen. The canvas keeps its short name; the description is a
 * hidden paragraph it points to with aria-describedby. Events are announced politely.
 * Returns `{ refresh(), destroy() }`.
 */
export function mountCanvasDescription(
  canvas: HTMLCanvasElement,
  { kind, read, every = 2000, describe = kind === 'life' ? describeLife : describeFreedoom, say = text => announce(text), doc = canvas.ownerDocument }: CanvasDescriptionOptions = {},
) {
  const text = doc.createElement('p');
  text.className = 'os-sr-only';
  text.id = `os-game-${Math.random().toString(36).slice(2, 9)}`;
  canvas.after(text);
  canvas.setAttribute('aria-describedby', text.id);
  let last: GameState | null = null;
  const refresh = () => {
    if (!canvas.isConnected || canvas.hidden || doc.hidden) return;
    let state: GameState | null | undefined;
    try { state = read?.(); } catch { return; }
    if (!state) return;
    const description = describe(state);
    if (text.textContent !== description) text.textContent = description;
    const events = gameEvents(kind, last, state);
    if (events.length) say(events.join('. ') + '.');
    last = state;
  };
  const timer = setInterval(refresh, every);
  refresh();
  return { refresh, destroy() { clearInterval(timer); text.remove(); canvas.removeAttribute('aria-describedby'); } };
}
