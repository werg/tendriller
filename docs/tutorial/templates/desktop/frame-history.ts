// What an app frame hears about its own history: each saved step's command, who signed it (a name,
// never a key or an account id) and when. The Desktop posts it as { type: 'history', entries } so
// an app can show who made each move (Chess's move list). Names, not proof: the app shows them
// as the Desktop's signed history says, and the Desktop's journal stays the place to check them.

export interface FrameHistoryInput {
  action?: { command?: unknown } | null;
  author?: unknown;
  time?: number;
}

export interface FrameHistoryEntry {
  command: unknown;
  by: string | null;
  at: number | null;
}

/** The newest saved steps up to `limit` that carry an app command, as `{ command, by, at }`. */
export function frameHistory(
  entries: readonly FrameHistoryInput[] | null | undefined,
  name: (author: string) => unknown,
  { limit = 64 }: { limit?: number } = {},
): FrameHistoryEntry[] {
  if (!Array.isArray(entries)) return [];
  return entries.filter(e => Array.isArray(e?.action?.command)).slice(-limit).map(e => ({
    command: e.action?.command,
    by: typeof e.author === 'string' && e.author ? String(name(e.author)).slice(0, 40) : null,
    at: Number.isFinite(e.time) ? (e.time ?? null) : null,
  }));
}
