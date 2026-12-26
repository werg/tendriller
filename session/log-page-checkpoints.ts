// The checkpoint cadence of a page's owner and admin devices (no imports: the bench reads it too).
/**
 * How a page's owner and admin devices publish checkpoints (Chronolog `checkpoints`): once 32
 * facts settled past the last one, at most once a minute, and without waiting once the tail
 * reaches Chronolog's bound (8 x 32 = 256 facts). A new device starts from the newest checkpoint and
 * folds only what came after it, so a page's fresh-device cost is its tail, never its age; the
 * interval bounds what publications cost the service (each uploads the whole state). Readers trust
 * a checkpoint claimed by an owner or admin of the page at a final cut, over a bundle that hashes to
 * the claimed state root; Paranoid pages (`compute: 'audit'`) publish none and replay.
 */
export const PAGE_CHECKPOINTS = Object.freeze({ publishEvery: 32, minIntervalMs: 60_000 } as const);
