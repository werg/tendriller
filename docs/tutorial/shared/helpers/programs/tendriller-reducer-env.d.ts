// Ambient reducer module declarations for Tendriller's pinned helper modules (`tendriller/*`)
// imported by standalone `.reducer.ts` programs compiled by scripts/compile-program-sources.ts.
// A script file (no top-level import or export), so this declares modules rather than augmenting them.

declare module 'tendriller/retained-feed' {
  import type { ReducerContext, ReducerTx } from 'chronolog/reducer';

  export interface RetainedFeedState {
    readonly dbRoot?: string | null;
  }

  export interface RetainedFeedEventInput<TPayload = unknown> {
    readonly topic: string;
    readonly payload: TPayload;
    readonly slot?: string;
    readonly generation?: number;
  }

  export interface RetainedFeedEvent<TPayload = unknown> {
    readonly id: string;
    readonly opId: string;
    readonly author: string;
    readonly operationId: string;
    readonly authorTimestampMs: string;
    readonly topic: string;
    readonly payload: TPayload;
  }

  export interface RetainedFeedReadInput {
    readonly cursor?: string | number;
    readonly limit?: number;
  }

  export interface RetainedFeedReadResult<TPayload = unknown> {
    readonly events: RetainedFeedEvent<TPayload>[];
    readonly cursor: string;
    readonly hasMore: boolean;
  }

  export type RetainedFeedAppendOutcome =
    | { readonly ok: true; readonly state: { readonly dbRoot: string }; readonly events: readonly RetainedFeedEventInput[] }
    | { readonly ok: false; readonly code: string };

  export function appendEvents(
    state: RetainedFeedState | null | undefined,
    tx: ReducerTx,
    ctx: ReducerContext,
    events: readonly RetainedFeedEventInput[],
  ): RetainedFeedAppendOutcome;

  export function readFeed<TPayload = unknown>(
    state: RetainedFeedState | null | undefined,
    input?: RetainedFeedReadInput,
  ): RetainedFeedReadResult<TPayload>;

  export function collectEvents<TPayload = unknown>(
    state: RetainedFeedState | null | undefined,
    topics?: readonly string[],
  ): RetainedFeedEvent<TPayload>[];

  export function contentResourceRoots(values: Iterable<unknown>): string[];
}
