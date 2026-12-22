// A phase of a CLI invocation, for the bench's trace (scripts/bench/trace-preload.mjs): `run()`
// as it is when no tracer is installed (every normal run), else timed and nested by the tracer.
/** @type {unique symbol} */
const TRACER = /** @type {typeof TRACER} a registry symbol, keyed as a unique one */ (Symbol.for('tendriller.trace'));

/** Run `run` as the phase `name` (a plain call of `run` without a tracer). */
/**
 * @template T
 * @param {string} name @param {() => T} run @returns {T}
 */
export function traceSpan(name, run) {
  const tracer = /** @type {{ [TRACER]?: { span(name: string, run: () => T): T } }} */ (globalThis)[TRACER];
  return tracer ? tracer.span(name, run) : run();
}
