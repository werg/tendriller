// SPDX-License-Identifier: MIT
/**
 * Reusable `chronolog/vfs` bridge reducer for shared Tendriller workspaces.
 *
 * Admits authenticated writers (and optionally signed-in guests) to read/write the shared VFS
 * without duplicating frozen-context wrapper boilerplate across every template's `domain.mjs`.
 */

import type { ReducerContext, ReducerTx } from '@chronolog/peer-session/reducer-types';

const CTX_METHODS = ['can', 'topic', 'effectId', 'now', 'random'] as const;

function admittedContext(ctx: ReducerContext, { allowGuestWrite = true }: { allowGuestWrite?: boolean } = {}): ReducerContext {
  const wrap = Object.create(null) as Record<string, unknown>;
  const record = ctx as unknown as Record<string, unknown>;
  for (const key of Object.keys(ctx)) wrap[key] = record[key];
  for (const method of CTX_METHODS) {
    const fn = record[method];
    if (typeof fn === 'function') wrap[method] = (fn as (...args: unknown[]) => unknown).bind(ctx);
  }
  wrap.can = (role: Parameters<ReducerContext['can']>[0], key?: string) => {
    if (ctx.can(role, key)) return true;
    return allowGuestWrite && role === 'writer' && typeof key === 'string' && key.length > 0;
  };
  return Object.freeze(wrap) as unknown as ReducerContext;
}

/**
 * The reducer and query of `chronolog/vfs`.
 */
export interface VfsReducer {
  reduce: (state: unknown, tx: ReducerTx, ctx: ReducerContext) => unknown;
  query: (state: unknown, input: unknown, ctx: ReducerContext) => unknown;
}

/**
 * Wrap `chronolog/vfs`'s default export with workspace writer admission policy.
 */
export function createVfsBridge(vfsBase: VfsReducer, { allowGuestWrite = true }: { allowGuestWrite?: boolean } = {}): VfsReducer {
  return {
    reduce(state: unknown, tx: ReducerTx, ctx: ReducerContext) {
      return vfsBase.reduce(state, tx, admittedContext(ctx, { allowGuestWrite }));
    },
    query(state: unknown, input: unknown, ctx: ReducerContext) {
      return vfsBase.query(state, input, ctx);
    },
  };
}
