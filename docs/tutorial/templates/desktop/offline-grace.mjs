// Calm reconnects: the session reconnects on its own, so a short drop (a train tunnel, a laptop
// waking, Wi-Fi switching) changes nothing on screen. The network pill keeps what it showed, with
// "Reconnecting…" as its tooltip, and turns to Offline only once the page has been offline for
// OFFLINE_GRACE_MS. The pill's popover always says the true state. A short drop also ends without
// a "Synced N changes" toast. A pause (Go offline) is the person's own choice and shows at once.
//
//   const grace = createOfflineGrace();
//   const shown = grace.pill(summary, rerender)   // what the pill shows now; rerender at the end of the grace
//   grace.quiet()                                 // the last drop was short: no toast for it

export const OFFLINE_GRACE_MS = 8000;

/**
 * @param {{ graceMs?: number, now?: () => number, schedule?: (run: () => void, ms: number) => number | ReturnType<typeof setTimeout>, cancel?: (timer: number | ReturnType<typeof setTimeout>) => void }} [options]
 */
export function createOfflineGrace({ graceMs = OFFLINE_GRACE_MS, now = () => Date.now(),
  schedule = (fn, ms) => setTimeout(fn, ms), cancel = id => clearTimeout(id) } = {}) {
  /** @type {number | null} */
  let since = null; // when the page went offline
  /** @type {{ state?: string } | null | undefined} */
  let shown = null; // the last summary shown while online
  /** @type {number | ReturnType<typeof setTimeout> | null} */
  let timer = null;
  let lastDrop = Infinity;
  const stopTimer = () => { if (timer !== null) cancel(timer); timer = null; };
  return {
    /** The summary the pill shows for `summary` (networkSummary's result). */
    /**
     * @template {{ state?: string }} S
     * @param {S} summary
     * @param {() => void} [rerender]
     * @returns {S & { reconnecting?: boolean }}
     */
    pill(summary, rerender) {
      if (summary?.state !== 'offline') {
        if (since !== null) lastDrop = now() - since;
        since = null;
        stopTimer();
        shown = summary;
        return summary;
      }
      since ??= now();
      const left = graceMs - (now() - since);
      // Offline from the start, or for longer than the grace: say so.
      if (!shown || left <= 0) { stopTimer(); return summary; }
      if (timer === null && rerender) timer = schedule(() => { timer = null; rerender(); }, left);
      return { .../** @type {S} */ (shown), reconnecting: true };
    },
    /** Whether the last drop ended within the grace (so its reconnect stays silent). */
    quiet: () => lastDrop < graceMs,
    destroy: stopTimer,
  };
}
