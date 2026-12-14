export interface PublicationSelectionNotice { readonly type: 'publication'; readonly version: 1; readonly current: number }
export interface PageAgentEntry {
  readonly id: string;
  readonly handle: string;
  readonly bio: string;
  readonly public_key: string;
  readonly kind: 'workspace' | 'hosted-mcp';
  readonly is_primary: boolean;
  readonly granted_at: number;
  /** Who granted it: `creator`, `owner`, or `member:<account>` for a member's own agent. */
  readonly granted_by?: string;
  /** The member whose own agent this is (by account), shown under that person. */
  readonly sponsor?: string;
}
export interface AgentsRosterNotice {
  readonly type: 'agents';
  readonly version: 1;
  readonly primary_agent_id: string | null;
  readonly agents: readonly PageAgentEntry[];
}
export interface McpSyncNotice {
  readonly type: 'mcp-sync';
  readonly version: 1;
}
/** How long a socket must stay open before reconnect backoff resets. */
export declare const PUBLICATION_WATCH_STABLE_MS: number;
/** A Retry-After header (delta-seconds or HTTP-date) in milliseconds, capped; null when absent or invalid. */
export function retryAfterMs(value: string | null | undefined, now?: number): number | null;
/** Equal-jitter exponential reconnect delay (1 s doubling to 60 s), never below `retryAfter`. */
export function reconnectDelayMs(failures: number, options?: { retryAfter?: number | null; random?: () => number }): number;
/** Persistent receive-only page-origin subscription, independent of application enrollment. */
export function watchPublicationUpdates(options: { base: string; branch?: string; signal?: AbortSignal;
  onCurrent(notice: PublicationSelectionNotice): void;
  onAgents?(notice: AgentsRosterNotice): void;
  onMcpSync?(notice: McpSyncNotice): void;
  onStatus?(status: { state: 'connected' | 'reconnecting' | 'session_expired' | 'access_ended' | 'protocol_error'; retryInMs?: number }): void;
}): { close(): void };
