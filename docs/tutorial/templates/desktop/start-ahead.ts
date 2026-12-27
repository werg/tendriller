// A program the person is likely to start next is started ahead (`@chronolog/wasm-os/start-ahead`):
// nothing is written, and the launch that follows with the same arguments finds what it computed. A
// launch never waits for a trial: it goes out at once, and Chronolog computes the same step only once.
// Pure: no DOM.

/** Runs a trial once for each key, which says all that the trial depends on. A refused one is kept; a failed one is tried again. */
export function createAheadTrials(onError: (error: unknown, operation: string) => unknown = (error, operation) => console.warn(operation, error)) {
  const trials = new Map<string, Promise<void>>();
  return (key: string, trial: () => Promise<unknown>): Promise<void> => {
    let running = trials.get(key);
    if (!running) {
      running = trial().then(() => {}, error => {
        trials.delete(key);
        onError(error, 'Starting ahead');
      });
      trials.set(key, running);
    }
    return running;
  };
}
