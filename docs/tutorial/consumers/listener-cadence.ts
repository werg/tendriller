import { pathToFileURL } from 'node:url';

export interface CadenceOptions {
  base?: number;
  ceiling?: number;
  emptyRuns?: number;
}

/** Suggest a supported cadence to the host. The host owns state and scheduling. */
export function suggestCadence({ base = 300, ceiling = 1800, emptyRuns = 0 }: CadenceOptions = {}): number {
  if (![base, ceiling, emptyRuns].every(Number.isSafeInteger) || base < 1 || ceiling < base || emptyRuns < 0)
    throw new RangeError('Expected positive integer base, ceiling at least base, and nonnegative empty runs.');
  return Math.min(ceiling, base * 2 ** Math.floor(emptyRuns / 3));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const values = process.argv.slice(2);
  try {
    if (values.length !== 3 || !values.every(value => /^\d+$/.test(value)))
      throw new Error('Usage: node consumers/listener-cadence.ts BASE_SECONDS CEILING_SECONDS EMPTY_RUNS');
    const [base, ceiling, emptyRuns] = values.map(Number);
    console.log(suggestCadence({ base, ceiling, emptyRuns }));
  } catch (error: unknown) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 64;
  }
}
