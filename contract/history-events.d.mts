/** A command as `history()` lists it, with how this event relates to an earlier delivery. */
export interface HistoryEvent {
  readonly domain: string;
  readonly factId: string;
  readonly authorHex?: string;
  readonly authorTimeMs?: number | null;
  readonly withdrawn?: true;
  readonly parts: readonly {
    readonly kind?: string;
    readonly topic: string;
    readonly command?: string;
    readonly input?: unknown;
    readonly outcome?: 'accepted' | 'rejected' | 'fuel_exhausted';
    readonly reason?: string;
  }[];
  /** Settled: its place and outcome never change. */
  readonly final: boolean;
  /** Delivered before with another outcome. */
  readonly revised?: true;
  /** Delivered before, then left the fold without settling (refused or withdrawn); `parts` is empty. */
  readonly refused?: true;
}
export interface HistoryEventsPage {
  readonly commands: readonly HistoryEvent[];
  readonly next: string;
  readonly more: boolean;
}
export interface HistorySource {
  history(params: { readonly topics?: readonly string[]; readonly cursor?: string; readonly limit?: number; readonly final?: boolean }):
    { readonly commands: readonly unknown[]; readonly next: string; readonly more: boolean }
    | Promise<{ readonly commands: readonly unknown[]; readonly next: string; readonly more: boolean }>;
}
export const HISTORY_EVENTS_MAX_PENDING: number;
export function decodeHistoryEventsCursor(cursor: string | null | undefined): {
  readonly final: string | null;
  readonly pending: Map<string, { readonly digest: string; readonly domain: string }>;
};
export function encodeHistoryEventsCursor(state: {
  readonly final: string | null;
  readonly pending: ReadonlyMap<string, { readonly digest: string; readonly domain: string }>;
}): string;
/** Commands as they happen (final ones, then provisional ones as folded), after `cursor`. Never waits for finality. */
export function readHistoryEvents(session: HistorySource, options?: {
  readonly cursor?: string;
  readonly topics?: readonly string[];
  readonly limit?: number;
  readonly signal?: AbortSignal;
}): Promise<HistoryEventsPage>;
