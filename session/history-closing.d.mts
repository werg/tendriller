import type { ApplicationOperation, ApplicationSession } from '@chronolog/peer-session';

export declare const HISTORY_CLOSING_DEFAULTS: Readonly<{ cadenceMs: number; lagMs: number }>;

/** The page's history-closing policy (`$admission.historyClosing`) with defaults. */
export declare function historyClosingPolicy(session: ApplicationSession): Readonly<{ cadenceMs: number; lagMs: number }>;

/** On the scheduled frontier signer, sign and submit a checkpoint when one is due; the new `closedThroughMs` or null. */
export declare function closeHistoryOnce(session: ApplicationSession, options?: { readonly now?: number; readonly cadenceMs?: number; readonly lagMs?: number }): Promise<bigint | null>;

/** Explicitly author one new intent for an excluded original; repeated calls retry the retained signed bytes. */
export declare function resubmitExcluded(session: ApplicationSession, opId: string): Promise<ApplicationOperation>;
