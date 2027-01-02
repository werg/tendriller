// SPDX-License-Identifier: MIT
/**
 * Reusable `chronolog/vfs` bridge reducer for shared Tendriller workspaces.
 *
 * Whoever may write on the page writes the shared VFS, and guests the log lets write unless the
 * template keeps them out.
 */

import type { ReducerContext, ReducerTx } from '@chronolog/peer-session/reducer-types';

/**
 * The reducer and query of `chronolog/vfs`.
 */
export interface VfsReducer {
  reduce: (state: unknown, tx: ReducerTx, ctx: ReducerContext) => unknown;
  query: (state: unknown, input: unknown, ctx: ReducerContext) => unknown;
}

/**
 * Wrap `chronolog/vfs`'s default export; `allowGuestWrite: false` refuses what guests write.
 */
export function createVfsBridge(vfsBase: VfsReducer, { allowGuestWrite = true }: { allowGuestWrite?: boolean } = {}): VfsReducer {
  return {
    reduce(state: unknown, tx: ReducerTx, ctx: ReducerContext) {
      if (!allowGuestWrite && tx.guest !== undefined) return { ok: false, code: 'vfs:guests_refused' };
      return vfsBase.reduce(state, tx, ctx);
    },
    query(state: unknown, input: unknown, ctx: ReducerContext) {
      return vfsBase.query(state, input, ctx);
    },
  };
}
