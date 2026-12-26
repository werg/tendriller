// Two bench runs on one machine taking turns (scripts/bench/paired.ts): visit i of a scenario on one
// side runs next to visit i of the other, one at a time, with the side that goes first alternating
// (A B B A), so a machine that drifts favours neither. The sides talk through marker files in one
// directory. A side that cannot run a scenario says so (`leave`), and the other goes on alone.
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export type TurnSide = 'a' | 'b';

export interface TakeTurnsOptions {
  directory: string;
  side: TurnSide;
  start?: number;
  pollMs?: number;
}

export interface TurnCoordinator {
  turn<T>(scenario: string, index: number, work: () => Promise<T>): Promise<T>;
  leave(scenario?: string): Promise<void>;
}

const SIDES: readonly TurnSide[] = ['a', 'b'];
const WAIT_LIMIT_MS = 20 * 60_000;
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** The side that measures first in visit `index`: a, b, b, a, ... (`start` 1 begins with b). */
export const firstSide = (index: number, start = 0): TurnSide => SIDES[(Math.floor((index + 1) / 2) + start) % 2];

export async function takeTurns({ directory, side, start = 0, pollMs = 50 }: TakeTurnsOptions): Promise<TurnCoordinator> {
  const other: TurnSide = side === 'a' ? 'b' : 'a';
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, `pid.${side}`), String(process.pid));
  const post = (name: string): Promise<void> => writeFile(join(directory, `${name}.${side}`), '');
  /** Whether the other side posted `name`; false once it has left `scenario` or its process ended. */
  const awaitOther = async (name: string, scenario: string): Promise<boolean> => {
    const posted = join(directory, `${name}.${other}`);
    for (const started = Date.now(); Date.now() - started < WAIT_LIMIT_MS;) {
      if (existsSync(posted)) return true;
      if (existsSync(join(directory, `left-${scenario}.${other}`)) || existsSync(join(directory, `left.${other}`))) {
        return existsSync(posted);
      }
      const pid = Number(await readFile(join(directory, `pid.${other}`), 'utf8').catch(() => ''));
      if (pid && !alive(pid)) return existsSync(posted);
      await sleep(pollMs);
    }
    throw Error(`no turn from side ${other} within ${WAIT_LIMIT_MS / 60_000} minutes (${name})`);
  };
  return {
    /**
     * Run one measured visit in its turn. Both sides have finished preparing before either
     * measures, and neither goes on to prepare the next until both have measured.
     */
    async turn<T>(scenario: string, index: number, work: () => Promise<T>): Promise<T> {
      const key = `${scenario}-${index}`;
      await post(`ready-${key}`);
      const together = await awaitOther(`ready-${key}`, scenario);
      if (together && firstSide(index, start) !== side) await awaitOther(`done-${key}`, scenario);
      try {
        return await work();
      } finally {
        await post(`done-${key}`);
        if (together) await awaitOther(`done-${key}`, scenario);
      }
    },
    /** This side takes no more turns, in `scenario` or (without one) at all. */
    leave: (scenario = '') => post(scenario ? `left-${scenario}` : 'left'),
  };
}
