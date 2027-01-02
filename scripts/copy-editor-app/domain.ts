import { pinApplicationInterface } from '@tendriller/kit/helpers/pinned-interface';
import { defineApplication, defineCommand, defineQuery } from '@chronolog/peer-session';
import type { ApplicationInputSchema } from '@chronolog/peer-session';

export interface CopyEditItem {
  key: string;
  before: string;
  after: string;
}

export interface CopyEditRecord extends CopyEditItem {
  author: string;
  opId: string;
  operationId: string;
  authorTimestampMs: string;
}

export interface SubmittedCopyEdit extends CopyEditItem {
  batchId: string;
}

export interface CopyBatch {
  batchId: string;
  page: string;
  note: string;
  edits: CopyEditItem[];
  author: string;
  opId: string;
  operationId: string;
  authorTimestampMs: string;
}

export interface CopyEditorState {
  edits: CopyEditRecord[];
  submitted: SubmittedCopyEdit[];
  batches: CopyBatch[];
}

interface CopyQueryView {
  query(topic: 'copy', request: null): Promise<CopyEditorState>;
}

/**
 * Pure deterministic Chronolog ES Module reducer for the Tendriller Copy Editor.
 * Pinned by content hash as this domain's `imports['app/copy-editor']`, bound to its topic, and executed identically
 * inside QuickJS-NG on every replica (browser, native agent, and opt-in hosted MCP).
 */
const copyEditorProgramSource = `
function isWriter(ctx, tx) {
  return tx.guest === undefined && ctx.can('write');
}

const applicationProgram = {
  reduce(state, tx, ctx) {
    if (!isWriter(ctx, tx)) return { ok: false, code: 'writer_required' };
    if (!tx.payload || typeof tx.payload.command !== 'string' || !Object.hasOwn(tx.payload, 'arguments')) return { ok: false, code: 'invalid_command' };
    const input = { ...tx.payload.arguments, action: tx.payload.command };
    if (!input || typeof input !== 'object') return { ok: false, code: 'invalid_input' };

    const edits = state && state.edits ? { ...state.edits } : {};
    const submitted = state && state.submitted ? { ...state.submitted } : {};
    const batches = state && Array.isArray(state.batches) ? [...state.batches] : [];

    if (input.action === 'putEdit') {
      if (typeof input.key !== 'string' || !input.key || typeof input.after !== 'string' || typeof input.before !== 'string') {
        return { ok: false, code: 'invalid_edit' };
      }
      delete submitted[input.key];
      edits[input.key] = {
        key: input.key,
        before: input.before,
        after: input.after,
        author: tx.author,
        opId: tx.opId,
        operationId: tx.operationId,
        authorTimestampMs: String(tx.authorTimestampMs),
      };
      return {
        ok: true,
        state: { edits, submitted, batches },
        events: [{ topic: 'copy.edit', payload: { key: input.key, before: input.before, after: input.after } }],
      };
    }

    if (input.action === 'undoEdit') {
      if (typeof input.key !== 'string' || !input.key) return { ok: false, code: 'invalid_key' };
      delete edits[input.key];
      delete submitted[input.key];
      return {
        ok: true,
        state: { edits, submitted, batches },
        events: [{ topic: 'copy.undo', payload: { key: input.key } }],
      };
    }

    if (input.action === 'submitBatch') {
      if (typeof input.batchId !== 'string' || !input.batchId || typeof input.page !== 'string' || !Array.isArray(input.edits)) {
        return { ok: false, code: 'invalid_batch' };
      }
      const batch = {
        batchId: input.batchId,
        page: input.page,
        note: typeof input.note === 'string' ? input.note : '',
        edits: input.edits,
        author: tx.author,
        opId: tx.opId,
        operationId: tx.operationId,
        authorTimestampMs: String(tx.authorTimestampMs),
      };
      batches.push(batch);
      for (const item of input.edits) {
        if (!item || typeof item.key !== 'string') continue;
        delete edits[item.key];
        submitted[item.key] = {
          key: item.key,
          before: item.before,
          after: item.after,
          batchId: input.batchId,
        };
      }
      return {
        ok: true,
        state: { edits, submitted, batches },
        events: [{ topic: 'copy.submit', payload: { batchId: input.batchId, page: input.page, note: batch.note, edits: input.edits } }],
      };
    }

    if (input.action === 'markApplied') {
      if (typeof input.batchId !== 'string' || !input.batchId || !Array.isArray(input.keys)) {
        return { ok: false, code: 'invalid_apply' };
      }
      for (const key of input.keys) {
        if (typeof key !== 'string') continue;
        delete edits[key];
        delete submitted[key];
      }
      return {
        ok: true,
        state: { edits, submitted, batches },
        events: [{ topic: 'copy.applied', payload: { batchId: input.batchId, keys: input.keys } }],
      };
    }

    return { ok: false, code: 'unknown_action' };
  },

  query(state, request, ctx) {
    if (request != null && request.query !== 'state') return ctx.reject('UNKNOWN_QUERY');
    const edits = state && state.edits
      ? Object.values(state.edits).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      : [];
    const submitted = state && state.submitted
      ? Object.values(state.submitted).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      : [];
    const batches = state && Array.isArray(state.batches) ? state.batches : [];
    return { edits, submitted, batches };
  },

  describe() {
    return {
      id: 'tendriller-copy-editor',
      version: '4',
      commands: [
        { name: 'putEdit', description: 'Store a revisable inline copy edit in the shared Chronolog session.' },
        { name: 'undoEdit', description: 'Revert a pending inline copy edit.' },
        { name: 'submitBatch', description: 'Submit pending copy edits and an optional note to the repo agent.' },
        { name: 'markApplied', description: 'Record that the agent applied submitted keys into server/src/site-copy.json.' },
      ],
      queries: [
        { name: 'state', description: 'Read current pending copy edits, submitted edits, and sent batches.' },
      ],
    };
  },
};
`.trimStart();

export const topics = Object.freeze({
  copy: Object.freeze({
    module: 'app/copy-editor',
    initialState: Object.freeze({ edits: {}, submitted: {}, batches: [] }),
  }),
});

const copyKey = { type: 'string', minLength: 1, maxLength: 160 } as const satisfies ApplicationInputSchema;
const copyText = { type: 'string', maxLength: 4000 } as const satisfies ApplicationInputSchema;
const editItem = {
  type: 'object',
  properties: { key: copyKey, before: copyText, after: copyText },
  required: ['key', 'before', 'after'],
  additionalProperties: false,
} as const satisfies ApplicationInputSchema;

const undoEditInput = {
  type: 'object',
  properties: { key: copyKey },
  required: ['key'],
  additionalProperties: false,
} as const satisfies ApplicationInputSchema;

const submitBatchInput = {
  type: 'object',
  properties: {
    batchId: { type: 'string', minLength: 1, maxLength: 128 },
    page: { type: 'string', minLength: 1, maxLength: 128 },
    note: { type: 'string', maxLength: 2000 },
    edits: { type: 'array', maxItems: 200, items: editItem },
  },
  required: ['batchId', 'page', 'note', 'edits'],
  additionalProperties: false,
} as const satisfies ApplicationInputSchema;

const markAppliedInput = {
  type: 'object',
  properties: {
    batchId: { type: 'string', minLength: 1, maxLength: 128 },
    keys: { type: 'array', maxItems: 200, items: copyKey },
  },
  required: ['batchId', 'keys'],
  additionalProperties: false,
} as const satisfies ApplicationInputSchema;

const stateQueryInput = { type: 'null' } as const satisfies ApplicationInputSchema;

/** Derives current pending copy edits, submitted-but-unapplied edits, and batches from one coherent Chronolog snapshot. */
export async function deriveCopyState(view: CopyQueryView): Promise<CopyEditorState> {
  return view.query('copy', null);
}

export const definition = defineApplication({
  id: 'tendriller-copy-editor',
  version: '4',
  commands: {
    putEdit: defineCommand({
      description: 'Store a revisable inline copy edit in the shared Chronolog session.',
      input: editItem,
      topic: 'copy', command: 'putEdit',
    }),
    undoEdit: defineCommand({
      description: 'Revert a pending inline copy edit.',
      input: undoEditInput,
      topic: 'copy', command: 'undoEdit',
    }),
    submitBatch: defineCommand({
      description: 'Submit pending copy edits and an optional note to the repo agent.',
      input: submitBatchInput,
      topic: 'copy', command: 'submitBatch',
    }),
    markApplied: defineCommand({
      description: 'Record that the agent applied submitted keys into server/src/site-copy.json.',
      input: markAppliedInput,
      topic: 'copy', command: 'markApplied',
    }),
  },
  queries: {
    state: defineQuery<typeof stateQueryInput, CopyEditorState>({
      description: 'Derive pending inline copy edits and submitted batches from one coherent snapshot.',
      input: stateQueryInput,
      topic: 'copy', query: 'state',
    }),
  },
});

export const COPY_EDITOR_REDUCER_SOURCE = pinApplicationInterface(copyEditorProgramSource, { topic: 'copy', ...definition, diagnosticQuery: true });
export const imports = Object.freeze({ 'app/copy-editor': COPY_EDITOR_REDUCER_SOURCE });
