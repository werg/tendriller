// A phase of a CLI invocation, for the bench's trace (scripts/bench/trace-preload.mjs): `run()`
// as it is when no tracer is installed (every normal run), else timed and nested by the tracer.
const TRACER = Symbol.for('tendriller.trace');

/** Run `run` as the phase `name` (a plain call of `run` without a tracer). */
export function traceSpan(name, run) {
  const tracer = globalThis[TRACER];
  return tracer ? tracer.span(name, run) : run();
}
