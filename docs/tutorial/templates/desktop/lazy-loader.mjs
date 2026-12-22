/**
 * Cached dynamic module loader that clears its cache on rejection so transient
 * network failures can be retried cleanly without sticky rejected promises.
 *
 * @template T
 * @param {() => T | PromiseLike<T>} load
 * @returns {() => Promise<T>}
 */
export function lazyModule(load) {
  /** @type {Promise<T> | null} */
  let pending = null;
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
