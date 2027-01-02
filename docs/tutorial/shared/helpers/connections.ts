import { defineCommand, defineQuery } from '@chronolog/peer-session/browser';
import type { ApplicationInputSchema } from '@chronolog/peer-session/browser';
import { generateConnectionKey } from '@tendriller/core/connections';
import pageConnectionsReducerSource from './programs/page-connections.reducer.source.ts';

// Shared team (`custody: "page"`) Tier B connection wrap keys (`K_conn`), kept in the page's log. Every fact is
// encrypted under the page's epoch key, so only admitted members can read them. Removing a member rotates the epoch
// key and not these: call `rekeyAllPageConnections` (page) or `rekeyPageConnectionsForAgent` (agent) after it.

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

/** A stored wrap key, as the reducer keeps it: a cleared one is gone. */
export interface PageConnectionKey {
  connectionId: string;
  provider: string;
  connectionKey: string;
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

/** The reducer and the binding of its topic: a page that takes the commands and queries takes these into its `imports` and `topics`. */
export const PAGE_CONNECTION_REDUCER_SOURCE: string = pageConnectionsReducerSource;
export const pageConnectionImports = Object.freeze({ 'tendriller/page-connections': PAGE_CONNECTION_REDUCER_SOURCE });
export const pageConnectionBindings = Object.freeze({ 'connections/page-key': Object.freeze({ module: 'tendriller/page-connections' }) });

/** Give every stored connection a new key, on the host (`rekey`) and then in the log. Answers the connections rotated. */
async function rotateKeys(
  session: ConnectionSession,
  epoch: number,
  rekey: (connectionPath: string, body: string) => Promise<Response>,
): Promise<string[]> {
  const view = await session.readView();
  let keys: PageConnectionKey[];
  try { ({ keys } = await readPageConnectionKeys(view)); }
  finally { await view.release(); }
  const rotated: string[] = [];
  for (const { connectionId, provider, connectionKey } of keys) {
    const nextKey = generateConnectionKey();
    const res = await rekey(`connections/${encodeURIComponent(connectionId)}/rekey`, JSON.stringify({ old_key: connectionKey, new_key: nextKey }));
    if (!res.ok) throw new Error(`Connection rekey failed (${res.status})`);
    const op = await session.command('setPageConnectionKey', { connectionId, provider, connectionKey: nextKey, epoch });
    await op.materialized();
    rotated.push(connectionId);
  }
  return rotated;
}

/** Rotate every `page`-custody Tier B `K_conn` from the page, as its signed-in owner. Answers the connections rotated. */
export function rekeyAllPageConnections({
  session,
  runtime,
  epoch = 0,
  fetch: fetcher = globalThis.fetch,
}: RekeyAllPageConnectionsOptions): Promise<string[]> {
  return rotateKeys(session, epoch, (path, body) => fetcher(`${runtime.identity.base}_tendril/${path}`, {
    method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body,
  }));
}

/** The same with an agent's credential (`/api/agent/connections/:id/rekey`). */
export function rekeyPageConnectionsForAgent({
  session,
  serviceOrigin,
  agentToken,
  epoch = 0,
  fetch: fetcher = globalThis.fetch,
}: RekeyPageConnectionsForAgentOptions): Promise<string[]> {
  const base = serviceOrigin.replace(/\/+$/u, '');
  return rotateKeys(session, epoch, (path, body) => fetcher(`${base}/api/agent/${path}`, {
    method: 'POST', headers: { Authorization: `Bearer ${agentToken}`, 'Content-Type': 'application/json' }, body,
  }));
}
