/**
 * The windows of a page log its host votes on (docs/TIME_AND_FINALITY.md). The host votes
 * at most every 5 s while the log has new entries (nothing while it is idle), and within `quietMs`
 * after the last entry arrives.
 */
export const PAGE_HOST_SETTLEMENT = Object.freeze({ quietMs: 500, intervalMs: 5_000 });
