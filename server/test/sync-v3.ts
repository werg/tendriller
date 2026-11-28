/** Sync-v3 request helpers for host tests (the one fact path to the host). */
import { httpSyncFactId } from '@chronolog/peer-session';
import { decodeHttpSyncPayload, encodeHttpSyncPayload, type HttpSyncPayload, type MirrorCasNode } from '@chronolog/peer-session/mirror';

/** CBOR maps decode as `Map`s; tests compare plain objects. */
const plain = (value: unknown): unknown => value instanceof Map ? Object.fromEntries([...value].map(([k, v]) => [k, plain(v)]))
  : Array.isArray(value) ? value.map(plain)
  : value && typeof value === 'object' && !(value instanceof Uint8Array) ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, plain(v)])) : value;

export type SyncScope = 'control' | 'mailbox';
export type SyncSend = (scope: SyncScope, body: Uint8Array) => Promise<Response>;

export interface SyncExchange {
  readonly status: number;
  readonly reply: HttpSyncPayload | null;
  readonly meta: Record<string, any>;
  /** Pushed facts / CAS nodes the host refused (`{id|hash, code, retryable?}`). */
  readonly rejected: Array<Record<string, any>>;
  readonly casRejected: Array<Record<string, any>>;
  readonly error: { code?: string; message?: string } | null;
}

/** POST one sync-v3 request: pushed facts (ids computed like a session's), optional CAS and wants. */
export async function syncRequest(send: SyncSend, scope: SyncScope, push: readonly Uint8Array[] = [], options: {
  casPush?: readonly MirrorCasNode[]; casWant?: readonly string[]; want?: readonly string[]; ranges?: HttpSyncPayload['ranges'];
} = {}): Promise<SyncExchange> {
  const items = await Promise.all(push.map(async bytes => ({ id: await httpSyncFactId(scope, bytes), bytes })));
  const body = encodeHttpSyncPayload({
    format: 'chronolog-http-sync/v3',
    ranges: options.ranges ?? [],
    push: items,
    want: [...(options.want ?? [])],
    ...(options.casPush?.length ? { casPush: options.casPush } : {}),
    ...(options.casWant?.length ? { casWant: options.casWant } : {}),
  });
  const response = await send(scope, body.slice());
  if (!response.ok) {
    const error = await response.json<{ error?: { code?: string; message?: string } }>().catch(() => ({ error: undefined }));
    return { status: response.status, reply: null, meta: {}, rejected: [], casRejected: [], error: error.error ?? {} };
  }
  const reply = decodeHttpSyncPayload(new Uint8Array(await response.arrayBuffer()));
  return { status: response.status, reply, meta: plain(reply.meta ?? {}) as Record<string, any>,
    rejected: plain(reply.rejected ?? []) as Array<Record<string, any>>, casRejected: plain(reply.casRejected ?? []) as Array<Record<string, any>>, error: null };
}

/** Every fact the host serves in `scope` to a replica holding nothing (whole-range want). */
export async function syncPullAll(send: SyncSend, scope: SyncScope): Promise<Array<{ id: string; bytes: Uint8Array }>> {
  const { createHttpSyncClient, FactIdSet } = await import('@chronolog/peer-session/mirror');
  const out: Array<{ id: string; bytes: Uint8Array }> = [];
  const client = createHttpSyncClient('https://sync.invalid', {
    fetch: (async (url: string, init: RequestInit) => send(/\/sync\/mailbox$/.test(String(url)) ? 'mailbox' : 'control', init.body as Uint8Array)) as typeof fetch,
  });
  await client.reconcile(scope, {
    ids: new FactIdSet(),
    getFacts: async () => [],
    onReceive: async items => { out.push(...items); return items.map(item => item.id); },
  });
  return out;
}
