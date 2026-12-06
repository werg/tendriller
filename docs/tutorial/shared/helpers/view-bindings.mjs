import { defineCommand, defineQuery } from '@chronolog/peer-session/browser';

// Tier-2 per-participant / per-device view bindings stored as normal Chronolog events.
// Lets one Chronolog stateful pipe render dedicated UIs for different people or devices
// with live hot-swapping via `window.tendril.publication.mountFacets(..., { bindings })`.

export const viewBindingTopics = Object.freeze(['ui/view-binding']);

export const viewBindingCommands = Object.freeze({
  setViewBinding: defineCommand({
    description: 'Assign or clear a dedicated UI facet for a specific device, participant, or role.',
    input: {
      type: 'object',
      properties: {
        targetKind: { type: 'string', enum: ['device', 'participant', 'role'] },
        targetId: { type: 'string', minLength: 1, maxLength: 128 },
        facetId: { type: 'string', maxLength: 64 },
        label: { type: 'string', maxLength: 80 },
      },
      required: ['targetKind', 'targetId'],
      additionalProperties: false,
    },
    topic: 'ui/view-binding', command: 'setViewBinding',
  }),
});

/** Deterministically materialize the current view binding per (targetKind, targetId). */
export async function readViewBindings(view) {
  return view.query('ui/view-binding', { query: 'viewBindings', arguments: null });
}

export const viewBindingQueries = Object.freeze({
  viewBindings: defineQuery({
    description: 'Read materialized per-device, per-participant, and per-role UI view bindings.',
    input: { type: 'null' },
    topic: 'ui/view-binding', query: 'viewBindings',
  }),
});

export const VIEW_BINDING_REDUCER_SOURCE = String.raw`
import { validate } from 'chronolog/schema';
const schema = ${JSON.stringify(viewBindingCommands.setViewBinding.input)};
const FACET_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const TARGET_ID = /^[A-Za-z0-9_.:@-]{1,128}$/u;
const KINDS = new Set(['device', 'participant', 'role']);
export default {
  reduce(state, tx, ctx) {
    if (!ctx.can('writer')) return { ok: false, code: 'writer_required' };
    if (tx.payload?.command !== 'setViewBinding') return { ok: false, code: 'unknown_command' };
    const input = tx.payload.arguments;
    const checked = validate(schema, input); if (!checked.ok) return checked;
    if (!KINDS.has(input.targetKind) || !TARGET_ID.test(input.targetId)) return { ok: false, code: 'VIEW_BINDING_TARGET_INVALID' };
    const facetId = input.facetId ?? '';
    if (facetId !== '' && !FACET_ID.test(facetId)) return { ok: false, code: 'VIEW_BINDING_FACET_INVALID' };
    const payload = { targetKind: input.targetKind, targetId: input.targetId, facetId: facetId || null,
      ...(typeof input.label === 'string' && input.label.trim() ? { label: input.label.trim() } : {}) };
    const key = input.targetKind + ':' + input.targetId;
    const byKey = new Map((state?.bindings ?? []).map(item => [item.key, item]));
    const atMs = Number(tx.authorTimestampMs);
    if (facetId) byKey.set(key, { key, ...payload, updatedBy: tx.author, atMs: Number.isSafeInteger(atMs) ? atMs : null }); else byKey.delete(key);
    const bindings = [...byKey.values()].sort((a, b) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0);
    return { ok: true, state: { bindings }, events: [{ topic: 'ui/view-binding', payload }] };
  },
  query(state, request) {
    if (request?.query !== 'viewBindings') throw Error('unknown_query');
    return { bindings: state?.bindings ?? [] };
  },
};
`;
export const viewBindingImports = Object.freeze({ 'tendriller/view-bindings': VIEW_BINDING_REDUCER_SOURCE });
export const viewBindingBindings = Object.freeze({ 'ui/view-binding': Object.freeze({ module: 'tendriller/view-bindings' }) });

/** Resolve the highest-precedence bound facet for a viewer: device -> participant -> role. */
export function resolveViewBinding(bindings, { deviceId, participantId, role } = {}) {
  const list = Array.isArray(bindings) ? bindings : (bindings?.bindings ?? []);
  const lookup = new Map(list.map(b => [`${b.targetKind}:${b.targetId}`, b.facetId]));
  if (deviceId && lookup.has(`device:${deviceId}`)) return lookup.get(`device:${deviceId}`);
  if (participantId && lookup.has(`participant:${participantId}`)) return lookup.get(`participant:${participantId}`);
  if (role && lookup.has(`role:${role}`)) return lookup.get(`role:${role}`);
  return null;
}

/**
 * Create a live `FacetBindingSource` plugged directly into `tendril.publication.mountFacets(el, { bindings })`.
 * Re-derives bindings automatically on every Chronolog session change so remote updates hot-swap views live.
 */
export function createViewBindingSource(session, { deviceId, participantId, role, signal } = {}) {
  const stop = new AbortController();
  const lifetime = AbortSignal.any([stop.signal, signal, session.signal].filter(Boolean));
  let currentBindings = [];
  let currentFacet = null;
  const listeners = new Set();

  const notify = () => {
    for (const fn of listeners) { try { fn(); } catch { /* ignore */ } }
  };

  const refresh = async () => {
    if (lifetime.aborted) return;
    try {
      const view = await session.readView();
      try {
        const res = await readViewBindings(view);
        currentBindings = res.bindings;
        const nextFacet = resolveViewBinding(currentBindings, { deviceId, participantId, role });
        if (nextFacet !== currentFacet) {
          currentFacet = nextFacet;
          notify();
        }
      } finally {
        await view.release();
      }
    } catch { /* ignore transient view closure */ }
  };

  const ready = refresh();
  void (async () => {
    try {
      for await (const _change of session.changes({ signal: lifetime })) {
        if (lifetime.aborted) break;
        await refresh();
      }
    } catch { /* closed */ }
  })();

  return Object.freeze({
    ready,
    resolve: () => currentFacet,
    snapshot: () => [...currentBindings],
    onChange(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async setBinding({ targetKind, targetId, facetId, label }, operationId) {
      const payload = {
        targetKind,
        targetId,
        ...(facetId ? { facetId } : {}),
        ...(label ? { label } : {}),
      };
      const op = await session.command('setViewBinding', payload, operationId ? { operationId } : undefined);
      const result = await op.materialized({ signal: lifetime });
      if (result.outcome === 'rejected') throw Object.assign(new Error(result.rejectionCode ?? 'VIEW_BINDING_REJECTED'), { code: result.rejectionCode });
      await refresh();
      return op;
    },
    close() {
      stop.abort();
      listeners.clear();
    },
  });
}
