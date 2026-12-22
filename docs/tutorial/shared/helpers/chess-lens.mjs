// Chess games as a format lens. PGN tag pairs merge per tag; moves are keyed
// by ply, so two different moves at one ply conflict and the later edit is kept
// for review or a fork. Each move carries the SHA-256 chain id of the line it
// ends, so a move added on a line that changed underneath it never reopens.
// Legality is checked by the app when the merged game reopens.
import { defineLens } from './format-lens.mjs';

export const chessLens = defineLens({
  type: 'chess',
  version: 1,
  title: 'Game',
  scope: 'Chess game',
  collections: {
    headers: { key: 'name', sorted: true },
    moves: { key: 'ply', sorted: true },
  },
  persist: ({ headers = [], moves = [] }) => ({ headers, moves }),
  labels: {
    headers: { silent: true },
    moves: {
      noun: (/** @type {{ engine?: unknown } | null | undefined} */ move) => move?.engine ? 'engine move' : 'move',
      many: 'moves',
      name: (/** @type {{ san?: string } | null | undefined} */ move) => move?.san ?? '',
    },
  },
});
