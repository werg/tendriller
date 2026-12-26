import { appendEvents, collectEvents } from 'tendriller/retained-feed';
import type { RetainedFeedState } from 'tendriller/retained-feed';
import type { ReducerContext, ReducerTx } from 'chronolog/reducer';
import { validRetentionInput } from '../../observation/protocol.ts';
import type { RetentionInput } from '../../observation/protocol.ts';

interface CommandPayload {
  readonly command?: string;
  readonly arguments?: unknown;
}

interface QueryRequest {
  readonly query?: string;
}

export default {
  reduce(
    state: RetainedFeedState | null | undefined,
    tx: ReducerTx<CommandPayload | undefined>,
    ctx: ReducerContext,
  ) {
    if (tx.payload?.command !== 'retainObservation') return { ok: false, code: 'unknown_command' };
    const input = tx.payload.arguments;
    if (!validRetentionInput(input)) return { ok: false, code: 'INVALID_REVIEWED_OBSERVATION' };
    // Review is recorded; replay neither certifies sensor truth nor consults a clock.
    return appendEvents(state, tx, ctx, [{ topic: 'reviewed-observation', payload: input }]);
  },
  query(state: RetainedFeedState | null | undefined, request: QueryRequest | null | undefined) {
    if (request?.query !== 'observations') throw Error('unknown_query');
    return collectEvents<RetentionInput>(state).map(event => ({
      ...event.payload,
      author: event.author,
      operationId: event.operationId,
      opId: event.opId,
    }));
  },
};
