export interface Rng {
  readonly seed: number;
  readonly draws: number;
  u32(): number;
  next(): number;
  int(min: number, max: number): number;
  chance(probability: number): boolean;
  pick<T>(items: readonly T[]): T;
  weighted<T extends {weight: number}>(items: readonly T[]): T;
  weighted<T>(items: readonly T[], weight: (item: T) => number): T;
  fork(label: unknown): Rng;
}
export function parseSeed(value: unknown): number | undefined;
export function randomSeed(): number;
export function createRng(seed: number): Rng;
