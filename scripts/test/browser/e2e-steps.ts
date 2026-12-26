// Named, bounded steps for the long browser e2e tests (commons-template, desktop-wm-e2e): each step
// prints when it starts and ends and a line every 30 s while it runs, and fails by name past its
// bound or the scenario's deadline, so a stall ends with diagnostics instead of node:test's silent
// timeout. Also: a bound for diagnostics and cleanup, and the host's OS images, provided once before
// a test's clock.

import type { startPackedHost } from '../../first-app-fixture.ts';

// The fill's bound: the bench's desktop-create filled the release's images into a local host in 819 s
export const FILL_BOUND_MS = 1_800_000;
// Left after a scenario's deadline for its diagnostics and cleanup, inside the test's timeout
export const DIAGNOSTICS_MS = 60_000;

export interface StepsRunner {
  say: (message: string) => void;
  current: () => string | null;
  limit: (ms: number) => void;
  mark: (name: string) => void;
  step: <T>(name: string, boundMs: number, run: () => Promise<T>) => Promise<T>;
}

export type ImageHost = Pick<Awaited<ReturnType<typeof startPackedHost>>, 'provideImages'>;
export type HostImagesResult = Awaited<ReturnType<ImageHost['provideImages']>>;

/** `promise`'s value, or a line saying why there is none within `ms`: diagnostics and cleanup never hang. */
export function within<T>(promise: Promise<T> | T, ms: number, label: string): Promise<T | string> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    Promise.resolve(promise).catch((error: unknown) => `${label}: ${error instanceof Error ? error.message : String(error)}`),
    new Promise<string>(resolve => {
      timer = setTimeout(() => resolve(`${label}: no answer within ${ms} ms`), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * A test's steps, logged as `[<label> +N s]`. `step(name, boundMs, run)` runs one; `mark(name)`
 * names where a long step has got to (the heartbeat and a failure say it); `limit(ms)` sets the
 * scenario's deadline, which caps every later step; `current()` is the last step or mark named.
 */
export function steps(label: string): StepsRunner {
  const started = Date.now();
  let deadline = Infinity;
  let current: string | null = null;
  const say = (message: string): void => console.error(`[${label} +${((Date.now() - started) / 1000).toFixed(1)} s] ${message}`);
  return {
    say,
    current: () => current,
    limit(ms: number): void { deadline = Date.now() + ms; },
    mark(name: string): void { current = name; say(name); },
    async step<T>(name: string, boundMs: number, run: () => Promise<T>): Promise<T> {
      const bound = Math.max(1_000, Math.min(boundMs, deadline - Date.now()));
      const began = Date.now();
      current = name;
      say(`${name}…`);
      const beat = setInterval(
        () => say(`… still ${current === name ? name : `${name}, at ${current}`} (${Math.round((Date.now() - began) / 1000)} s of at most ${Math.round(bound / 1000)} s)`),
        30_000,
      );
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const value = await Promise.race([
          run(),
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`STEP_TIMEOUT: "${name}" did not finish within ${Math.round(bound / 1000)} s${current === name ? '' : ` (last at ${current})`}`)),
              bound,
            );
          }),
        ]);
        say(`${name}: done in ${((Date.now() - began) / 1000).toFixed(1)} s`);
        return value;
      } finally {
        clearInterval(beat);
        clearTimeout(timer);
      }
    },
  };
}

/** The host's shared OS image roots and their states (`filling`, `complete`). */
export async function hostImages(service: string): Promise<Record<string, unknown>> {
  const listed = await fetch(`${service}/_tendril/shared/roots`, { signal: AbortSignal.timeout(10_000) });
  if (!listed.ok) return { listing: `HTTP ${listed.status}` };
  const { images = [] } = await listed.json() as { images?: string[] };
  const states: Record<string, unknown> = {};
  for (const root of images) {
    const response = await fetch(`${service}/_tendril/shared/roots/${root}`, { signal: AbortSignal.timeout(10_000) });
    const data = await response.json() as { state?: unknown };
    states[root] = data.state;
  }
  return states;
}

/**
 * As a deploy does: the host holds the release's OS images before any page, which names the host's
 * copy (docs/design/SHARED_OS_IMAGE.md). From the copy an earlier host with the same roots left,
 * else filled from this checkout (`provideImages`, scripts/lib/fixture-host-images.mjs); either
 * way the host then answers that it holds every root it admits whole. Call it right after the host
 * starts, before anything writes to it. Its lines stream; it is bounded by FILL_BOUND_MS.
 */
export async function provideHostImages(
  { step, say }: Pick<StepsRunner, 'step' | 'say'>,
  host: ImageHost,
): Promise<HostImagesResult> {
  const images = await step('the host\'s OS images', FILL_BOUND_MS + 60_000,
    () => host.provideImages({ log: line => say(`images: ${line}`), timeoutMs: FILL_BOUND_MS }));
  say(`host OS images: all ${images.roots} roots whole (${images.source === 'copy' ? 'copied' : images.source === 'fill' ? 'filled' : 'held'})`);
  return images;
}
