/**
 * Implementer-layer helpers for Tendriller live publication updates.
 *
 * Pair Tendriller's top-level DOM guards (`window.tendril.publication`) with explicit
 * application awareness of debounced saves, custom/non-DOM editors, and in-flight
 * Chronolog writes so live updates never discard unsaved work.
 */

/**
 * The reload guards of a page's publication (`window.tendril.publication`).
 * @typedef {{ hold?: (reason: string) => () => void, onBeforeReload?: (listener: (update: unknown) => Promise<false | void>) => () => void }} ReloadGuards
 */

/** @param {ReloadGuards | null | undefined} publication */
function resolvePublication(publication) {
  return publication ?? /** @type {{ tendril?: { publication?: ReloadGuards } }} */ (/** @type {unknown} */ (globalThis)).tendril?.publication ?? null;
}

/**
 * Coordinates `publication.hold(reason)` and `publication.onBeforeReload(...)` for
 * any custom editor, debounced auto-save, `createViewStore` draft, or canvas state.
 *
 * - Call `sync()` whenever local dirty/focus state changes.
 * - Wrap async saves/submits with `holdWhile(() => ...)` so reloads never cut them short.
 * - Registers `onBeforeReload` to flush pending debounced work before an automatic reload
 *   and vetoes the reload if unsaved state still remains.
 * @param {{ publication?: ReloadGuards | null, isDirty?: () => unknown, flush?: ((update: unknown) => unknown) | null, reason?: string }} [options]
 */
export function createDraftGuard({
  publication,
  isDirty = () => false,
  flush,
  reason = 'Unsaved local draft',
} = {}) {
  const pub = resolvePublication(publication);
  let releaseDirtyHold = /** @type {(() => void) | null} */ (null);
  let closed = false;
  let activeAsyncCount = 0;
  let releaseAsyncHold = /** @type {(() => void) | null} */ (null);

  const updateAsyncHold = () => {
    if (closed || !pub || typeof pub.hold !== 'function') return;
    if (activeAsyncCount > 0 && !releaseAsyncHold) {
      releaseAsyncHold = pub.hold(reason);
    } else if (activeAsyncCount === 0 && releaseAsyncHold) {
      const fn = releaseAsyncHold;
      releaseAsyncHold = null;
      fn();
    }
  };

  const sync = () => {
    if (closed || !pub || typeof pub.hold !== 'function') return false;
    const dirty = Boolean(isDirty());
    if (dirty && !releaseDirtyHold) {
      releaseDirtyHold = pub.hold(reason);
    } else if (!dirty && releaseDirtyHold) {
      const fn = releaseDirtyHold;
      releaseDirtyHold = null;
      fn();
    }
    return dirty;
  };

  const offBeforeReload = pub && typeof pub.onBeforeReload === 'function'
    ? pub.onBeforeReload(async (/** @type {unknown} */ update) => {
        if (closed) return;
        if (typeof flush === 'function') {
          await flush(update);
        }
        const stillDirty = Boolean(isDirty()) || activeAsyncCount > 0;
        if (stillDirty) {
          sync();
          return false;
        }
      })
    : () => {};

  const holdWhile = /** @type {<T>(fn: () => T | Promise<T>) => Promise<T>} */ (async (fn) => {
    if (closed) return fn();
    activeAsyncCount += 1;
    updateAsyncHold();
    try {
      return await fn();
    } finally {
      activeAsyncCount = Math.max(0, activeAsyncCount - 1);
      updateAsyncHold();
      sync();
    }
  });

  const close = () => {
    if (closed) return;
    closed = true;
    offBeforeReload();
    if (releaseDirtyHold) { const fn = releaseDirtyHold; releaseDirtyHold = null; fn(); }
    if (releaseAsyncHold) { const fn = releaseAsyncHold; releaseAsyncHold = null; fn(); }
  };

  sync();
  return Object.freeze({
    sync,
    holdWhile,
    get held() { return Boolean(releaseDirtyHold || releaseAsyncHold); },
    close,
  });
}

/**
 * Holds automatic live reloads while any local Chronolog command/submit is still
 * materializing or storing locally.
 *
 * Use `runCommand(name, input, options)` or `track(operationPromise)` around writes;
 * live reloads resume the instant all tracked writes settle.
 * @param {{ command?: (name: string, input: unknown, options?: object) => unknown, submit?: (payload: unknown, options?: object) => unknown } | null | undefined} session
 *   a session or a page's attachment; only its writes are called
 * @param {{ publication?: ReloadGuards | null, reason?: string }} [options]
 */
export function holdWhilePendingOperations(session, {
  publication,
  reason = 'Saving local Chronolog operations',
} = {}) {
  const pub = resolvePublication(publication);
  let pending = 0;
  let release = /** @type {(() => void) | null} */ (null);
  let closed = false;

  const updateHold = () => {
    if (closed || !pub || typeof pub.hold !== 'function') return;
    if (pending > 0 && !release) {
      release = pub.hold(reason);
    } else if (pending === 0 && release) {
      const fn = release;
      release = null;
      fn();
    }
  };

  const track = /** @type {<T>(work: T) => Promise<Awaited<T>>} */ (async (work) => {
    pending += 1;
    updateHold();
    try {
      const op = await work;
      const written = /** @type {{ materialized?: unknown } | null | undefined} a write's answer, or other work */ (op);
      if (written && typeof written.materialized === 'function') {
        await written.materialized().catch(() => {});
      }
      return op;
    } finally {
      pending = Math.max(0, pending - 1);
      updateHold();
    }
  });

  const runCommand = (/** @type {string} */ name, /** @type {unknown} */ input, /** @type {object | undefined} */ options = undefined) => {
    if (!session || typeof session.command !== 'function') {
      return Promise.reject(new TypeError('Session does not expose command()'));
    }
    return track(session.command(name, input, options));
  };

  const runSubmit = (/** @type {unknown} */ payload, /** @type {object | undefined} */ options = undefined) => {
    if (!session || typeof session.submit !== 'function') {
      return Promise.reject(new TypeError('Session does not expose submit()'));
    }
    return track(session.submit(payload, options));
  };

  const close = () => {
    if (closed) return;
    closed = true;
    pending = 0;
    if (release) { const fn = release; release = null; fn(); }
  };

  return Object.freeze({
    track,
    runCommand,
    runSubmit,
    get pendingCount() { return pending; },
    close,
  });
}
