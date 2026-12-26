// Portable client SDK for Issue #136 outbound OAuth connections:
// - Tier A (`agent-held`): ML-KEM-768 HPKE unsealing using the agent's private wrapKey.
// - Tier B (`host-brokered`): client-side `K_conn` generation + `_tendril/connections` client.
import { openKeyEnvelope } from './key-envelope.ts';
import type { KeyEnvelope } from './key-envelope.ts';
import type { RequestOptions } from './client-types.d.mts';

export { sealKeyEnvelope, openKeyEnvelope } from './key-envelope.ts';
export type { KeyEnvelope } from './key-envelope.ts';
export type SealedAgentTokenEnvelope = KeyEnvelope;

/** What a sealed handoff holds: the OAuth tokens of an agent-held connection, or the `connection_key` (K_conn) of a host-brokered one. */
export interface UnsealedOutboundTokens {
  readonly access_token: string;
  readonly connection_key?: string;
  readonly mcp_grant?: string;
  readonly refresh_token?: string | null;
  readonly token_type?: string;
  readonly scope?: string;
  readonly expires_at?: number | null;
}

export interface PageConnectionSummary {
  readonly id: string;
  readonly provider: string;
  readonly label: string;
  readonly tier: 'agent-held' | 'host-brokered';
  readonly custody: 'personal' | 'page';
  readonly actions: readonly string[];
  readonly scopes: readonly string[];
  readonly external_label: string | null;
  readonly granted_at: number;
}

export interface ConnectionInvocation {
  readonly action: string;
  readonly params?: Record<string, string>;
  readonly query?: Record<string, string>;
  readonly body?: unknown;
  readonly method?: string;
  readonly url?: string;
  readonly headers?: Record<string, string>;
}

type ConnectionRequestOptions = Readonly<Pick<RequestOptions, 'signal'>>;

export interface PageConnectionsClient {
  list(options?: ConnectionRequestOptions): Promise<{ can_manage: boolean; connections: PageConnectionSummary[] }>;
  grant(
    input: { readonly connectionId: string; readonly actions?: readonly string[]; readonly custody?: 'personal' | 'page' },
    options?: ConnectionRequestOptions,
  ): Promise<{ granted: true; connection_id: string }>;
  revoke(connectionId: string, options?: ConnectionRequestOptions): Promise<null>;
  invoke(
    connectionId: string,
    connectionKey: string,
    payload: ConnectionInvocation,
    options?: ConnectionRequestOptions,
  ): Promise<{ status: number; headers: Record<string, string>; body: unknown }>;
  rekey(
    connectionId: string,
    oldKey: string,
    newKey: string,
    options?: ConnectionRequestOptions,
  ): Promise<{ rekeyed: true; id: string }>;
}

export interface ConnectionHandoffPayload {
  readonly connection: {
    readonly id: string;
    readonly provider: string;
    readonly label: string;
    readonly tier: 'agent-held' | 'host-brokered';
    readonly custody: 'personal' | 'page';
    readonly page_id: string | null;
    readonly agent_id: string | null;
    readonly scopes: readonly string[];
    readonly actions: readonly string[];
    readonly external_subject: string | null;
    readonly external_label: string | null;
  };
  readonly connection_key?: string | null;
}

const decoder = new TextDecoder();

function bytesToBase64url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i] ?? 0);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
}

function base64urlToBytes(text: string): Uint8Array {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(padded);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** Generate a fresh 32-byte connection wrap key (`K_conn`) encoded as base64url. */
export function generateConnectionKey(): string {
  return bytesToBase64url(crypto.getRandomValues(new Uint8Array(32)));
}

/** Unseal a purpose-bound ML-KEM-768 handoff using the agent's compact private seed. */
export async function unsealAgentTokens(
  wrapPrivateKey: Uint8Array,
  wrapPublicKeyHex: string,
  envelope: string | SealedAgentTokenEnvelope,
  aadContext: string,
): Promise<UnsealedOutboundTokens> {
  return (await openKeyEnvelope(wrapPrivateKey, wrapPublicKeyHex, envelope, 'tendriller-agent-oauth/v1', aadContext)) as UnsealedOutboundTokens;
}

/**
 * Thin page-origin client for `_tendril/connections*`.
 * Never stores or receives raw third-party OAuth tokens; supplies `K_conn` only in the TLS header on invoke/rekey.
 */
export function createPageConnectionsClient(
  runtime: { readonly identity: { readonly base: string } },
  { fetch: fetcher = globalThis.fetch }: { readonly fetch?: typeof globalThis.fetch } = {},
): PageConnectionsClient {
  const base = runtime.identity.base;

  async function request<T>(
    path: string,
    {
      method = 'GET',
      body,
      headers = {},
      signal,
    }: { readonly method?: string; readonly body?: object; readonly headers?: Record<string, string>; readonly signal?: AbortSignal } = {},
  ): Promise<T> {
    const res = await fetcher(`${base}_tendril/${path}`, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal,
    });
    if (res.status === 204) return null as T;
    const data = (await res.json().catch(() => null)) as { error?: { message?: string; code?: string } } | null;
    if (!res.ok) {
      const err = new Error(data?.error?.message || `Connection request failed (${res.status})`) as Error & { status?: number; code?: string };
      err.status = res.status;
      err.code = data?.error?.code || 'connection_error';
      throw err;
    }
    return data as T;
  }

  return Object.freeze({
    list: ({ signal } = {}) => request('connections', { signal }),
    grant: ({ connectionId, actions, custody }, { signal } = {}) => request('connections/grant', {
      method: 'POST',
      body: { connection_id: connectionId, ...(actions ? { actions } : {}), ...(custody ? { custody } : {}) },
      signal,
    }),
    revoke: (connectionId, { signal } = {}) => request(`connections/${encodeURIComponent(connectionId)}`, {
      method: 'DELETE',
      signal,
    }),
    invoke: (connectionId, connectionKey, payload, { signal } = {}) => request(`connections/${encodeURIComponent(connectionId)}/invoke`, {
      method: 'POST',
      headers: { 'X-Connection-Key': connectionKey },
      body: payload,
      signal,
    }),
    rekey: (connectionId, oldKey, newKey, { signal } = {}) => request(`connections/${encodeURIComponent(connectionId)}/rekey`, {
      method: 'POST',
      body: { old_key: oldKey, new_key: newKey },
      signal,
    }),
  } satisfies PageConnectionsClient);
}

/**
 * Consume a zero-copy-paste `#tendril-connection=<base64url>` handoff fragment after a Tier B OAuth redirect.
 * Fragments are never sent to the host. Clears the fragment from `history` when `replaceState` is available.
 */
export function consumeConnectionCallbackFragment(
  loc: { readonly hash?: string; readonly pathname?: string; readonly search?: string } = globalThis.location,
  hist: { replaceState?(data: unknown, unused: string, url?: string | URL | null): void } = globalThis.history,
): ConnectionHandoffPayload | null {
  const hash = typeof loc?.hash === 'string' ? loc.hash : '';
  const match = /(?:^#|&)tendril-connection=([A-Za-z0-9_-]+)/u.exec(hash);
  if (!match || match[1] === undefined) return null;
  try {
    const parsed = JSON.parse(decoder.decode(base64urlToBytes(match[1]))) as ConnectionHandoffPayload | null;
    if (!parsed || typeof parsed !== 'object' || !parsed.connection) return null;
    if (hist && typeof hist.replaceState === 'function' && typeof loc?.pathname === 'string') {
      const cleaned = hash.replace(/(?:^#|&)tendril-connection=[A-Za-z0-9_-]+/u, '').replace(/^&/u, '#');
      hist.replaceState(null, '', `${loc.pathname}${loc.search ?? ''}${cleaned === '#' ? '' : cleaned}`);
    }
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Listen for a Tier B OAuth completion `postMessage` from an authorization popup opened on `serviceOrigin`.
 * Strictly validates `event.origin === new URL(serviceOrigin).origin`. Returns an unsubscribe function.
 */
export function listenForConnectionPopup(
  serviceOrigin: string,
  onResult: (payload: ConnectionHandoffPayload) => void,
  target: EventTarget = globalThis,
): () => void {
  const expectedOrigin = new URL(serviceOrigin).origin;
  const handler = (message: Event): void => {
    const event = message as MessageEvent;
    if (event.origin !== expectedOrigin) return;
    const data = event.data as { type?: unknown; connection?: ConnectionHandoffPayload['connection']; connection_key?: string | null } | null;
    if (!data || data.type !== 'tendriller:oauth-connection' || !data.connection) return;
    onResult({ connection: data.connection, connection_key: data.connection_key ?? null });
  };
  target.addEventListener('message', handler);
  return () => target.removeEventListener('message', handler);
}
