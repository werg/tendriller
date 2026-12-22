// SPDX-License-Identifier: MIT
/**
 * Reusable `chronolog/vfs` bridge reducer for shared Tendriller workspaces.
 *
 * Admits authenticated writers (and optionally signed-in guests) to read/write the shared VFS
 * without duplicating frozen-context wrapper boilerplate across every template's `domain.mjs`.
 */

const CTX_METHODS = ['can', 'topic', 'effectId', 'now', 'random'];

/**
 * @param {ReducerContext} ctx
 * @param {{ allowGuestWrite?: boolean }} [options]
 * @returns {ReducerContext}
 */
function admittedContext(ctx, { allowGuestWrite = true } = {}) {
  const wrap = Object.create(null);
  for (const key of /** @type {(keyof ReducerContext)[]} */ (Object.keys(ctx))) wrap[key] = ctx[key];
  const methods = /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (ctx));
  for (const method of CTX_METHODS) {
    const fn = methods[method];
    if (typeof fn === 'function') wrap[method] = fn.bind(ctx);
  }
  wrap.can = (/** @type {Parameters<ReducerContext['can']>[0]} */ role, /** @type {string} */ key) => {
    if (ctx.can(role, key)) return true;
    return allowGuestWrite && role === 'writer' && typeof key === 'string' && key.length > 0;
  };
  return Object.freeze(wrap);
}

/** @typedef {import('@chronolog/peer-session/reducer-types').ReducerContext} ReducerContext */
/** @typedef {import('@chronolog/peer-session/reducer-types').ReducerTx} ReducerTx */
/**
 * The reducer and query of `chronolog/vfs`.
 * @typedef {{ reduce: (state: unknown, tx: ReducerTx, ctx: ReducerContext) => unknown, query: (state: unknown, input: unknown, ctx: ReducerContext) => unknown }} VfsReducer
 */

/**
 * Wrap `chronolog/vfs`'s default export with workspace writer admission policy.
 * @param {VfsReducer} vfsBase
 * @param {{ allowGuestWrite?: boolean }} [options]
 * @returns {VfsReducer}
 */
export function createVfsBridge(vfsBase, { allowGuestWrite = true } = {}) {
  return {
    reduce(/** @type {unknown} */ state, /** @type {ReducerTx} */ tx, /** @type {ReducerContext} */ ctx) {
      return vfsBase.reduce(state, tx, admittedContext(ctx, { allowGuestWrite }));
    },
    query(/** @type {unknown} */ state, /** @type {unknown} */ input, /** @type {ReducerContext} */ ctx) {
      return vfsBase.query(state, input, ctx);
    },
  };
}
