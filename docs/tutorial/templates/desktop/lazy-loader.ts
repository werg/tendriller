/**
 * Cached dynamic module loader that clears its cache on rejection so transient
 * network failures can be retried cleanly without sticky rejected promises.
 */
export function lazyModule<T>(load: () => T | PromiseLike<T>): () => Promise<T> {
  let pending: Promise<T> | null = null;
  return () => {
    if (!pending) {
      pending = Promise.resolve().then(load).catch(err => {
        pending = null;
        throw err;
      });
    }
    return pending;
  };
}
