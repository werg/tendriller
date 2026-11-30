import type { ApplicationOperation, ApplicationSession } from '@chronolog/peer-session';

export declare const HISTORY_CLOSING_DEFAULTS: Readonly<{ cadenceMs: number; lagMs: number }>;

/** The page's history-closing policy (`$admission.historyClosing`) with defaults. */
export declare function historyClosingPolicy(session: ApplicationSession): Readonly<{ cadenceMs: number; lagMs: number; evictMembers: boolean }>;

/** On the scheduled frontier signer, sign and submit a checkpoint when one is due; the new `closedThroughMs` or null. */
export declare function closeHistoryOnce(session: ApplicationSession, options?: { readonly now?: number; readonly cadenceMs?: number; readonly lagMs?: number }): Promise<bigint | null>;

/** Submit again, after the closed frontier, each op of this device the frontier excluded. */
export declare function restampExcluded(session: ApplicationSession): Promise<ApplicationOperation[]>;

/** Drop held anonymous ops behind the closed frontier that the settled adopted frontier covers; how many. */
export declare function evictClosedHistory(session: ApplicationSession): Promise<number>;
