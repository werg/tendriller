// SPDX-License-Identifier: MIT
/**
 * Reusable `chronolog/vfs` bridge reducer for shared Tendriller workspaces.
 *
 * Admits authenticated writers (and optionally signed-in guests) to read/write the shared VFS
 * without duplicating frozen-context wrapper boilerplate across every template's `domain.mjs`.
 */

const CTX_METHODS = ['can', 'topic', 'effectId', 'now', 'random'];

function admittedContext(ctx, { allowGuestWrite = true } = {}) {
  const wrap = Object.create(null);
  for (const key of Object.keys(ctx)) wrap[key] = ctx[key];
  for (const method of CTX_METHODS) {
    if (typeof ctx[method] === 'function') wrap[method] = ctx[method].bind(ctx);
  }
  wrap.can = (role, key) => {
    if (ctx.can(role, key)) return true;
    return allowGuestWrite && role === 'writer' && typeof key === 'string' && key.length > 0;
  };
  return Object.freeze(wrap);
}

/** Wrap `chronolog/vfs`'s default export with workspace writer admission policy. */
export function createVfsBridge(vfsBase, { allowGuestWrite = true } = {}) {
  return {
    reduce(state, tx, ctx) {
      return vfsBase.reduce(state, tx, admittedContext(ctx, { allowGuestWrite }));
    },
    query(state, input, ctx) {
      return vfsBase.query(state, input, ctx);
    },
  };
}
