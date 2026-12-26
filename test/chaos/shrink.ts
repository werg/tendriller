// Delta debugging (Zeller's ddmin) over an action log. `test(subset)` resolves
// true when the subset still reproduces the original failure signature. Real
// chaos trials are expensive, so results are cached and a trial budget applies.

function split<T>(items: readonly T[], n: number): T[][] {
  const chunks: T[][] = [];
  let start = 0;
  for (let i = 0; i < n; i++) {
    const end = start + Math.floor((items.length - start) / (n - i));
    chunks.push(items.slice(start, end));
    start = end;
  }
  return chunks.filter(chunk => chunk.length);
}

export interface DdminOptions<T> {
  budget?: number;
  key?: (item: T) => string;
  normalize?: (subset: T[]) => T[];
  onTrial?: (info: { trial: number; size: number; failed: boolean; subset: T[] }) => unknown;
}

export interface DdminResult<T> {
  minimal: T[];
  trials: number;
  exhausted: boolean;
  history: Array<{ trial: number; size: number; failed: boolean }>;
}

/**
 * `normalize` maps a candidate to what would actually run (for chaos: drop entries whose
 * preconditions fail in a dry model run), so equivalent candidates share one trial.
 */
export async function ddmin<T>(
  items: readonly T[],
  test: (subset: T[]) => unknown,
  { budget = Infinity, key = item => JSON.stringify(item), normalize = subset => subset, onTrial }: DdminOptions<T> = {},
): Promise<DdminResult<T>> {
  const cache = new Map<string, boolean>();
  const history: DdminResult<T>['history'] = [];
  let trials = 0, exhausted = false;
  const fails = async (candidate: T[]): Promise<boolean> => {
    const subset = normalize(candidate);
    const id = subset.map(key).join('\u0000');
    if (cache.has(id)) return cache.get(id)!;
    if (trials >= budget) { exhausted = true; return false; }
    trials++;
    const failed = Boolean(await test(subset));
    cache.set(id, failed);
    history.push({ trial: trials, size: subset.length, failed });
    await onTrial?.({ trial: trials, size: subset.length, failed, subset });
    return failed;
  };
  let current = [...items], n = 2;
  while (current.length >= 2 && !exhausted) {
    const chunks = split(current, Math.min(n, current.length));
    let reduced = false;
    for (const chunk of chunks) {
      if (await fails(chunk)) { current = chunk; n = 2; reduced = true; break; }
      if (exhausted) break;
    }
    if (!reduced && !exhausted && chunks.length > 2) {
      for (let i = 0; i < chunks.length; i++) {
        const complement = chunks.filter((_, j) => j !== i).flat();
        if (await fails(complement)) { current = complement; n = Math.max(n - 1, 2); reduced = true; break; }
        if (exhausted) break;
      }
    }
    if (!reduced) {
      if (n >= current.length) break;
      n = Math.min(n * 2, current.length);
    }
  }
  // Final one-at-a-time pass: ddmin guarantees 1-minimality only when it
  // reached single-item granularity; make that explicit and cheap to read.
  for (let i = 0; i < current.length && current.length > 1 && !exhausted; ) {
    const without = current.filter((_, j) => j !== i);
    if (await fails(without)) current = without; else i++;
  }
  return { minimal: current, trials, exhausted, history };
}
