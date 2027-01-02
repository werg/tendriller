import { validate } from 'chronolog/schema';
import type { InputSchema, ReducerContext, ReducerTx } from 'chronolog/reducer';

export interface SetPageConnectionKeyInput {
  readonly connectionId: string;
  readonly provider: string;
  readonly connectionKey?: string;
  readonly epoch?: number;
}

export interface StoredPageConnectionKey {
  readonly connectionId: string;
  readonly provider: string;
  readonly connectionKey: string | null;
  readonly epoch: number;
  readonly updatedBy: string;
}

export interface PageConnectionsState {
  readonly keys?: readonly StoredPageConnectionKey[];
}

interface CommandPayload {
  readonly command?: string;
  readonly arguments?: SetPageConnectionKeyInput;
}

interface QueryRequest {
  readonly query?: string;
}

const schema: InputSchema = {
  type: 'object',
  properties: {
    connectionId: { type: 'string', minLength: 29, maxLength: 29 },
    provider: { type: 'string', minLength: 1, maxLength: 64 },
    connectionKey: { type: 'string', maxLength: 64 },
    epoch: { type: 'integer', minimum: 0 },
  },
  required: ['connectionId', 'provider'],
  additionalProperties: false,
};

const CONN_ID = /^oc_[a-z2-7]{26}$/u;
const KEY_RE = /^[A-Za-z0-9_-]{40,64}$/u;

export default {
  reduce(
    state: PageConnectionsState | null | undefined,
    tx: ReducerTx<CommandPayload | undefined> & { readonly guest?: unknown },
    ctx: ReducerContext,
  ) {
    if (tx.guest !== undefined || !ctx.can('write')) return { ok: false, code: 'writer_required' };
    if (tx.payload?.command !== 'setPageConnectionKey') return { ok: false, code: 'unknown_command' };
    const input = tx.payload.arguments;
    const checked = validate(schema, input);
    if (!checked.ok) return checked;
    if (!input) return { ok: false, code: 'CONNECTION_ID_INVALID' };
    if (!CONN_ID.test(input.connectionId)) return { ok: false, code: 'CONNECTION_ID_INVALID' };
    const key = input.connectionKey ?? '';
    if (key !== '' && !KEY_RE.test(key)) return { ok: false, code: 'CONNECTION_KEY_INVALID' };
    const payload = {
      connectionId: input.connectionId,
      provider: input.provider,
      connectionKey: key || null,
      epoch: input.epoch ?? 0,
    };
    const byId = new Map<string, StoredPageConnectionKey>(
      (state?.keys ?? []).map((item): [string, StoredPageConnectionKey] => [item.connectionId, item]),
    );
    if (key) byId.set(input.connectionId, { ...payload, updatedBy: tx.author });
    else byId.delete(input.connectionId);
    const keys = [...byId.values()].sort((a, b) =>
      a.connectionId < b.connectionId ? -1 : a.connectionId > b.connectionId ? 1 : 0,
    );
    return { ok: true, state: { keys }, events: [{ topic: 'connections/page-key', payload }] };
  },
  query(state: PageConnectionsState | null | undefined, request: QueryRequest | null | undefined) {
    if (request?.query !== 'pageConnectionKeys') throw Error('unknown_query');
    return { keys: state?.keys ?? [] };
  },
};
