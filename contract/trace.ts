// Phases of this work for the bench's trace (scripts/bench/trace-preload.ts), which installs a tracer on the global object.
import type { Tracer } from './index-types.d.mts';

const TRACER = Symbol.for('tendriller.trace');

/** Run `run` as the phase `name`: as it is when no tracer is installed (every normal run, browsers included), else timed and nested by it. */
export function traceSpan<T>(name: string, run: () => T): T {
  const tracer = (globalThis as unknown as Record<symbol, Tracer | undefined>)[TRACER];
  return tracer ? tracer.span(name, run) : run();
}
