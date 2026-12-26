import { defineCommand, defineQuery } from '@chronolog/peer-session/browser';
import type { ApplicationInputSchema } from '@chronolog/peer-session/browser';

// Shared team (`custody: "page"`) Tier B connection wrap-key (`K_conn`) storage inside Chronolog.
// Because every Chronolog event is encrypted under the page's epoch key, only admitted page members
// can read `K_conn`; when a member is removed (or offboarded from an org) and the epoch key rotates,
// call `rekeyPageConnections(...)` to rotate `K_conn` on the host and retain the new key in Chronolog.

function randomConnectionKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
}

export const pageConnectionTopics = Object.freeze(['connections/page-key']);

const setPageConnectionKeyInput = {
  type: 'object',
  properties: {
    connectionId: { type: 'string', minLength: 29, maxLength: 29 },
    provider: { type: 'string', minLength: 1, maxLength: 64 },
    connectionKey: { type: 'string', maxLength: 64 },
    epoch: { type: 'integer', minimum: 0 },
  },
  required: ['connectionId', 'provider'],
  additionalProperties: false,
} as const satisfies ApplicationInputSchema;

export const pageConnectionCommands = Object.freeze({
  setPageConnectionKey: defineCommand({
    description: 'Store or clear a shared team (page-custody) connection wrap key inside encrypted Chronolog state.',
    input: setPageConnectionKeyInput,
    topic: 'connections/page-key', command: 'setPageConnectionKey',
  }),
});

/** A pinned view of the page's log. */
export interface ConnectionView {
  query: (topic: string, request: { query: string; arguments: unknown }) => unknown;
}

/** A stored wrap key, as the reducer keeps it. */
export interface PageConnectionKey {
  connectionId: string;
  provider: string;
  connectionKey: string | null;
  epoch: number;
  updatedBy?: string;
}

export interface ConnectionSession {
  readView: () => Promise<ConnectionView & { release: () => unknown }>;
  command: (command: string, input: unknown) => Promise<{ materialized: () => Promise<unknown> }>;
}

export interface RekeyAllPageConnectionsOptions {
  session: ConnectionSession;
  runtime: { identity: { base: string } };
  epoch?: number;
  fetch?: typeof globalThis.fetch;
}

export interface RekeyPageConnectionsForAgentOptions {
  session: ConnectionSession;
  serviceOrigin: string;
  agentToken: string;
  epoch?: number;
  fetch?: typeof globalThis.fetch;
}

export interface PageConnectionKeysResult {
  keys: PageConnectionKey[];
}

export async function readPageConnectionKeys(view: ConnectionView): Promise<PageConnectionKeysResult> {
  return (await view.query('connections/page-key', { query: 'pageConnectionKeys', arguments: null })) as PageConnectionKeysResult;
}

const pageConnectionKeysInput = { type: 'null' } as const satisfies ApplicationInputSchema;

export const pageConnectionQueries = Object.freeze({
  pageConnectionKeys: defineQuery<typeof pageConnectionKeysInput, PageConnectionKeysResult>({
    description: 'Read materialized shared team (page-custody) connection wrap keys.',
    input: pageConnectionKeysInput,
    topic: 'connections/page-key', query: 'pageConnectionKeys',
  }),
});

/** Program bytes and bindings belong to the same module as the declarative interface. */
export const PAGE_CONNECTION_REDUCER_SOURCE = String.raw`
import { validate } from 'chronolog/schema';
const schema = ${JSON.stringify(pageConnectionCommands.setPageConnectionKey.input)};
const CONN_ID = /^oc_[a-z2-7]{26}$/u;
const KEY_RE = /^[A-Za-z0-9_-]{40,64}$/u;
export default {
  reduce(state, tx, ctx) {
    if (!ctx.can('writer')) return { ok: false, code: 'writer_required' };
    if (tx.payload?.command !== 'setPageConnectionKey') return { ok: false, code: 'unknown_command' };
    const input = tx.payload.arguments;
    const checked = validate(schema, input); if (!checked.ok) return checked;
    if (!CONN_ID.test(input.connectionId)) return { ok: false, code: 'CONNECTION_ID_INVALID' };
    const key = input.connectionKey ?? '';
    if (key !== '' && !KEY_RE.test(key)) return { ok: false, code: 'CONNECTION_KEY_INVALID' };
    const payload = { connectionId: input.connectionId, provider: input.provider, connectionKey: key || null, epoch: input.epoch ?? 0 };
    const byId = new Map((state?.keys ?? []).map(item => [item.connectionId, item]));
    if (key) byId.set(input.connectionId, { ...payload, updatedBy: tx.author }); else byId.delete(input.connectionId);
    const keys = [...byId.values()].sort((a, b) => a.connectionId < b.connectionId ? -1 : a.connectionId > b.connectionId ? 1 : 0);
    return { ok: true, state: { keys }, events: [{ topic: 'connections/page-key', payload }] };
  },
  query(state, request) {
    if (request?.query !== 'pageConnectionKeys') throw Error('unknown_query');
    return { keys: state?.keys ?? [] };
  },
};
`;
export const pageConnectionImports = Object.freeze({ 'tendriller/page-connections': PAGE_CONNECTION_REDUCER_SOURCE });
export const pageConnectionBindings = Object.freeze({ 'connections/page-key': Object.freeze({ module: 'tendriller/page-connections' }) });

/**
 * Rotate every `page`-custody Tier B `K_conn` key on the host and persist the fresh keys
 * in Chronolog under the new epoch (called automatically after device removal / org offboarding).
 * Returns the connections rotated.
 */
export async function rekeyAllPageConnections({
  session,
  runtime,
  epoch = 0,
  fetch: fetcher = globalThis.fetch,
}: RekeyAllPageConnectionsOptions): Promise<string[]> {
  const base = runtime.identity.base;
  const view = await session.readView();
  let keys: PageConnectionKey[];
  try {
    ({ keys } = await readPageConnectionKeys(view));
  } finally {
    await view.release();
  }
  const rotated: string[] = [];
  for (const entry of keys) {
    const nextKey = randomConnectionKey();
    const res = await fetcher(`${base}_tendril/connections/${encodeURIComponent(entry.connectionId)}/rekey`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ old_key: entry.connectionKey, new_key: nextKey }),
    });
    if (!res.ok) throw new Error(`Connection rekey failed (${res.status})`);
    const op = await session.command('setPageConnectionKey', {
      connectionId: entry.connectionId,
      provider: entry.provider,
      connectionKey: nextKey,
      epoch,
    });
    await op.materialized();
    rotated.push(entry.connectionId);
  }
  return rotated;
}

/**
 * Agent-side equivalent of `rekeyAllPageConnections`: rotates every `page`-custody Tier B `K_conn`
 * via `/api/agent/connections/:id/rekey` and persists fresh keys in Chronolog under the new epoch.
 * Returns the connections rotated.
 */
export async function rekeyPageConnectionsForAgent({
  session,
  serviceOrigin,
  agentToken,
  epoch = 0,
  fetch: fetcher = globalThis.fetch,
}: RekeyPageConnectionsForAgentOptions): Promise<string[]> {
  const base = serviceOrigin.replace(/\/+$/u, '');
  const view = await session.readView();
  let keys: PageConnectionKey[];
  try {
    ({ keys } = await readPageConnectionKeys(view));
  } finally {
    await view.release();
  }
  const rotated: string[] = [];
  for (const entry of keys) {
    const nextKey = randomConnectionKey();
    const res = await fetcher(`${base}/api/agent/connections/${encodeURIComponent(entry.connectionId)}/rekey`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${agentToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ old_key: entry.connectionKey, new_key: nextKey }),
    });
    if (!res.ok) throw new Error(`Agent connection rekey failed (${res.status})`);
    const op = await session.command('setPageConnectionKey', {
      connectionId: entry.connectionId,
      provider: entry.provider,
      connectionKey: nextKey,
      epoch,
    });
    await op.materialized();
    rotated.push(entry.connectionId);
  }
  return rotated;
}
