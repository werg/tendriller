import { defineApplication, defineCommand, defineQuery } from '@chronolog/peer-session';

export const sampleItems = [
  { id: 'check-labels', label: 'Check labels' },
  { id: 'check-links', label: 'Check links' },
];

export const reducerSource = `
const ITEMS = ${JSON.stringify(sampleItems)};
export default {
  reduce(state, tx) {
    const done = new Set(Array.isArray(state && state.completed) ? state.completed : []);
    if (tx.payload?.command !== 'completeItem') return { ok: false, code: 'UNKNOWN_COMMAND' };
    const id = tx.payload.arguments?.id;
    if (!ITEMS.some(item => item.id === id)) return { ok: false, code: 'ITEM_UNKNOWN' };
    done.add(id);
    return { ok: true, state: { completed: [...done].sort() }, events: [{ topic: 'completed', payload: { id } }] };
  },
  query(state, request, ctx) {
    if (request != null && request.query !== 'checklist') return ctx.reject('UNKNOWN_QUERY');
    const done = new Set(Array.isArray(state && state.completed) ? state.completed : []);
    return ITEMS.map(item => ({ ...item, complete: done.has(item.id) }));
  },
  describe() {
    return {
      commands: [{ name: 'completeItem', description: 'Mark one sample checklist item complete.', input: { type: 'object', properties: { id: { type: 'string', enum: ITEMS.map(i => i.id) } }, required: ['id'], additionalProperties: false } }],
      queries: [{ name: 'checklist', description: 'Read the two sample items and their current completion status.', input: { type: 'null' } }],
    };
  },
};
`;

export const imports = { 'app/review': reducerSource };
export const topics = { checklist: { module: 'app/review' } };

/** @typedef {{ id: string, label: string, complete: boolean }} ReviewItem */
/**
 * One coherent derivation, shared by the native query and the signed browser page's live view.
 * @param {import('@chronolog/peer-session').LogReadView} view
 */
export async function deriveChecklist(view) { return /** @type {ReviewItem[]} */ (await view.query('checklist', { query: 'checklist', arguments: null })); }

export const definition = defineApplication({
  id: 'tendriller-review-checklist',
  version: '1',
  commands: {
    completeItem: defineCommand({
      description: 'Mark one sample checklist item complete.',
      input: {
        type: 'object',
        properties: { id: { type: 'string', enum: sampleItems.map(item => item.id) } },
        required: ['id'],
        additionalProperties: false,
      },
      topic: 'checklist', command: 'completeItem',
    }),
  },
  queries: {
    checklist: defineQuery({
      description: 'Read the two sample items and their current completion status.',
      input: { type: 'null' },
      topic: 'checklist', query: 'checklist',
    }),
  },
});
