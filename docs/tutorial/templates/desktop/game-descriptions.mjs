// Game canvases in words, from each game's own state, for screen readers: a description the
// canvas points to (read when the reader asks or focuses the canvas), and a few events worth
// saying without being asked. Updated at a calm rate, never per frame. Joins and leaves are
// already spoken by the lobby feed (simulation-view.mjs), so they are not repeated here.
import { announce } from './desktop-design.mjs';
import { seatColour } from './sim-lobby.mjs';

const SPEED = { 1: 'fast', 2: 'normal', 4: 'slow', 8: 'very slow' };
const count = (/** @type {unknown} */ n) => Number(n ?? 0).toLocaleString('en-US');
const plural = (/** @type {number} */ n, /** @type {string} */ one, /** @type {string} */ many) => `${count(n)} ${n === 1 ? one : many}`;

/** @typedef {{ here?: boolean, name?: string, colourName?: string }} Player */

/** "Playing: you (green), Ada (indigo)." from the lobby's players (sim-lobby.mjs lobbyView().players). */
export function whoText(/** @type {readonly Player[]} */ players = []) {
  return players.length ? 'Playing: ' + players.map(p => `${p.here ? 'you' : p.name} (${p.colourName})`).join(', ') + '.' : 'No one is playing.';
}

/**
 * Game of Life: `values` is the seat's heads-up display (generation, alive, paused, speed);
 * `cursor` the board cell under the pointer or keyboard cursor, `{ x, y, alive }`.
 * @param {{ values?: GameValues, cursor?: { x: number, y: number, alive?: boolean } | null, players?: readonly Player[] }} [options]
 */
export function describeLife({ values = {}, cursor = null, players = [] } = {}) {
  const parts = [`Game of Life, generation ${count(values.generation)}, ${plural(values.alive ?? 0, 'live cell', 'live cells')}`];
  if (values.paused) parts.push('paused');
  else if (SPEED[/** @type {keyof typeof SPEED} */ (values.speed)]) parts.push(`running ${SPEED[/** @type {keyof typeof SPEED} */ (values.speed)]}`);
  let text = parts.join(', ') + '.';
  if (cursor) text += ` Cell column ${cursor.x + 1}, row ${cursor.y + 1}${cursor.alive === undefined ? '' : cursor.alive ? ', alive' : ', empty'}.`;
  return text + ' ' + whoText(players);
}

/**
 * Doom Clone: your health, armor and ammo, or those of the first player, whom a watcher follows.
 * @param {{ values?: GameValues, seat?: number, players?: readonly Player[], title?: string }} [options]
 */
export function describeDoom({ values = {}, seat = -1, players = [], title = 'Doom Clone' } = {}) {
  const who = seat >= 0 ? 'You' : `Watching the ${seatColour(0).name} player`;
  const health = values.health ?? 0;
  const state = health <= 0 ? 'down' : `health ${count(health)}, armor ${count(values.armor)}, ammo ${count(values.ammo)}`;
  return `${title}. ${who}: ${state}. ${whoText(players)}`;
}

/** A game's heads-up display, by field. @typedef {{ generation?: number, alive?: number, paused?: unknown, speed?: number, health?: number, armor?: number, ammo?: number }} GameValues */
/** One reading of a game, for describing it. @typedef {{ values?: GameValues, cursor?: { x: number, y: number, alive?: boolean } | null, players?: readonly Player[], seat?: number, title?: string }} GameState */

/**
 * What to say without being asked, between two readings of the same game.
 * @param {string | undefined} kind
 * @param {GameState | null | undefined} before
 * @param {GameState} after
 */
export function gameEvents(kind, before, after) {
  if (!before) return [];
  const a = before.values ?? {}, b = after.values ?? {};
  const said = [];
  if (kind === 'life') {
    if (!a.paused && b.paused) said.push('Paused');
    if (a.paused && !b.paused) said.push('Running');
    if ((a.alive ?? 0) > 0 && (b.alive ?? 0) === 0) said.push('The board is empty');
  } else if (kind === 'doom' && (after.seat ?? -1) >= 0 && before.seat === after.seat) {
    const was = a.health ?? NaN, now = b.health ?? NaN;
    if (was > 0 && now <= 0) said.push('You are down');
    else if (was > 25 && now > 0 && now <= 25) said.push(`Health low: ${now}`);
    if ((a.ammo ?? 0) > 0 && b.ammo === 0) said.push('Out of ammo');
  }
  return said;
}

/**
 * Describe `canvas` from `read()` (the game's current state for describe and gameEvents) every
 * `every` ms while it is on screen. The canvas keeps its short name; the description is a
 * hidden paragraph it points to with aria-describedby. Events are announced politely.
 * Returns `{ refresh(), destroy() }`.
 * @param {HTMLCanvasElement} canvas
 * @param {{ kind?: string, read?: () => GameState | null | undefined, every?: number, describe?: (state: GameState) => string, say?: (text: string) => unknown, doc?: Document }} [options] `read` answers the game's current state
 */
export function mountCanvasDescription(canvas, { kind, read, every = 2000, describe = kind === 'life' ? describeLife : describeDoom,
  say = text => announce(text), doc = canvas.ownerDocument } = {}) {
  const text = doc.createElement('p');
  text.className = 'os-sr-only';
  text.id = `os-game-${Math.random().toString(36).slice(2, 9)}`;
  canvas.after(text);
  canvas.setAttribute('aria-describedby', text.id);
  /** @type {GameState | null} */
  let last = null;
  const refresh = () => {
    if (!canvas.isConnected || canvas.hidden || doc.hidden) return;
    let state;
    try { state = /** @type {() => GameState | null | undefined} */ (read)(); } catch { return; }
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
