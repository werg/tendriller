// Life's board in the page (live-games.ts): its stamps as the program places them (Chronolog OS
// scripts/desktop-apps/life-proc.c), so a preview shows the cells that will come, and its feed.
import { personName, seatColour, type DeviceLabels, type Seats } from './game-lobby.ts';

export const LIFE_OPS = { draw: 1, erase: 2, glider: 3, pulsar: 4, pause: 5, resume: 6, step: 7, clear: 8, soup: 9, speed: 10, gun: 11 } as const;

/** Names by ticks per generation. */
export const LIFE_SPEEDS: Readonly<Record<number, string | undefined>> = Object.freeze({ 1: 'Fast', 2: 'Normal', 4: 'Slow', 8: 'Very slow' });

// Ops worth telling everyone about; drawing is not
const DEEDS: Readonly<Record<number, string | undefined>> = Object.freeze({
  3: 'stamped a glider', 4: 'stamped a pulsar', 5: 'paused', 6: 'resumed', 7: 'stepped one generation',
  8: 'cleared the board', 9: 'stamped a soup', 11: 'stamped a glider gun',
});

/** Who did what, of an event of the program: `{ seat, op, x }`. Null for what is nothing to tell. */
export function lifeDeed(event: unknown, seats: Seats, labels: DeviceLabels): { text: string; colour: string } | null {
  const { seat, op, x } = (event ?? {}) as { seat?: unknown; op?: unknown; x?: unknown };
  if (typeof seat !== 'number' || typeof op !== 'number') return null;
  const speed = Number(x) || 1;
  const what = op === LIFE_OPS.speed ? 'set the speed to ' + (LIFE_SPEEDS[speed] ?? `one generation every ${speed} ticks`) : DEEDS[op];
  if (what === undefined) return null;
  const holder = seats[seat];
  return { text: (holder ? personName(holder.key, labels) : 'Someone') + ' ' + what, colour: seatColour(seat)?.hex ?? '' };
}

// op, box and cells as [dx, dy].
// `facing` mirrors left-right (bit 1) and upside down (bit 2) for the glider and the gun.
const GLIDER = [[1, 0], [2, 1], [0, 2], [1, 2], [2, 2]];
const PULSAR = [[2, 0], [3, 0], [4, 0], [8, 0], [9, 0], [10, 0], [0, 2], [5, 2], [7, 2], [12, 2], [0, 3], [5, 3], [7, 3],
  [12, 3], [0, 4], [5, 4], [7, 4], [12, 4], [2, 5], [3, 5], [4, 5], [8, 5], [9, 5], [10, 5], [2, 7], [3, 7], [4, 7], [8, 7],
  [9, 7], [10, 7], [0, 8], [5, 8], [7, 8], [12, 8], [0, 9], [5, 9], [7, 9], [12, 9], [0, 10], [5, 10], [7, 10], [12, 10],
  [2, 12], [3, 12], [4, 12], [8, 12], [9, 12], [10, 12]];
const GUN = [[24, 0], [22, 1], [24, 1], [12, 2], [13, 2], [20, 2], [21, 2], [34, 2], [35, 2], [11, 3], [15, 3], [20, 3],
  [21, 3], [34, 3], [35, 3], [0, 4], [1, 4], [10, 4], [16, 4], [20, 4], [21, 4], [0, 5], [1, 5], [10, 5], [14, 5], [16, 5],
  [17, 5], [22, 5], [24, 5], [10, 6], [16, 6], [24, 6], [11, 7], [15, 7], [12, 8], [13, 8]];
/** A stamp's engine op, box and live cells (`cells` null for the random soup). */
export type LifeStamp = Readonly<{ op: number; w: number; h: number; turns: boolean; cells: number[][] | null }>;
export const LIFE_STAMPS: Readonly<Record<'glider' | 'pulsar' | 'gun' | 'soup', LifeStamp> & Record<string, LifeStamp | undefined>> = Object.freeze({
  glider: Object.freeze({ op: 3, w: 3, h: 3, turns: true, cells: GLIDER }),
  pulsar: Object.freeze({ op: 4, w: 13, h: 13, turns: false, cells: PULSAR }),
  gun: Object.freeze({ op: 11, w: 36, h: 9, turns: true, cells: GUN }),
  soup: Object.freeze({ op: 9, w: 16, h: 16, turns: false, cells: null }),
});

/** The input that stamps `name` centred on cell (x, y) of a `width` x `height` torus. */
export function stampInput(name: string, x: number, y: number, facing: number, width: number, height: number) {
  const stamp = LIFE_STAMPS[name];
  if (!stamp) throw new TypeError('Unknown stamp');
  const wrap = (v: number, n: number) => ((v % n) + n) % n;
  return [stamp.op, wrap(x - (stamp.w >> 1), width), wrap(y - (stamp.h >> 1), height), stamp.turns ? facing & 3 : 0, 0];
}

/** The cells `stampInput(...)` brings to life, as [x, y] (null for the random soup). */
export function stampCells(name: string, x: number, y: number, facing: number, width: number, height: number) {
  const stamp = LIFE_STAMPS[name] as LifeStamp; // stampInput refuses an unknown one
  const [, ox = 0, oy = 0, a = 0] = stampInput(name, x, y, facing, width, height);
  if (!stamp.cells) return null;
  return stamp.cells.map(([dx = 0, dy = 0]) => [(ox + (a & 1 ? stamp.w - 1 - dx : dx)) % width, (oy + (a & 2 ? stamp.h - 1 - dy : dy)) % height]);
}
