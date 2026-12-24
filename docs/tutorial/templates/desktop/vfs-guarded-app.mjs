// The app as the background template prewarm submits through it: a Desktop-domain write with no
// `assumes` of its own assumes `vfs` as it stands, so a concurrent `/shared` write cleanly refuses a
// stale prewarm (`ASSUMPTION_FAILED`) before any passive visitor would have to re-execute CPython.
//
// Everything else is the app itself. A method is bound to the app, not to this wrapper: the app's
// methods read its private fields (`sync()` reads `#syncing`), which a Proxy receiver does not have.

/**
 * @template {{ submit(request: import('@chronolog/wasm-os/shapes').OsSubmission, ...rest: unknown[]): Promise<unknown>, readView?(): Promise<Pick<import('@chronolog/peer-session').LogReadView, 'topics' | 'topicLastOpId' | 'release'>> }} App
 * @param {App} app
 * @param {string} desktopDomain
 * @returns {App}
 */
export function vfsGuardedApp(app, desktopDomain) {
  const guardedSubmit = async (/** @type {import('@chronolog/wasm-os/shapes').OsSubmission} */ request, /** @type {unknown[]} */ ...rest) => {
    if (request && !request.expects && !request.assumes && request.domain === desktopDomain && typeof app.readView === 'function') {
      const view = await app.readView().catch(() => null);
      try {
        if (view && typeof view.topicLastOpId === 'function' && view.topics?.includes?.('vfs')) {
          return app.submit({ ...request, expects: [{ topic: 'vfs', entry: view.topicLastOpId('vfs') ?? null }] }, ...rest);
        }
      } finally { view?.release?.(); }
    }
    return app.submit(request, ...rest);
  };
  return new Proxy(app, {
    get(target, prop) {
      if (prop === 'submit') return guardedSubmit;
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
