// A phase of a CLI invocation, for the bench's trace (scripts/bench/trace-preload.ts): `run()`
// as it is when no tracer is installed (every normal run), else timed and nested by the tracer.
const TRACER = Symbol.for('tendriller.trace');

interface Tracer {
  span<T>(name: string, run: () => T): T;
}

/** Run `run` as the phase `name` (a plain call of `run` without a tracer). */
export function traceSpan<T>(name: string, run: () => T): T {
  const tracer = (globalThis as Record<symbol, Tracer | undefined>)[TRACER];
  return tracer ? tracer.span(name, run) : run();
}
