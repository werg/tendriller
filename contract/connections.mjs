import { openKeyEnvelope } from './key-envelope.mjs';
export { sealKeyEnvelope, openKeyEnvelope } from './key-envelope.mjs';
// Portable client SDK for Issue #136 outbound OAuth connections:
// - Tier A (`agent-held`): ML-KEM-768 HPKE unsealing using the agent's private wrapKey.
// - Tier B (`host-brokered`): client-side `K_conn` generation + `_tendril/connections` client.

/** @typedef {import('./key-envelope.mjs').KeyEnvelope} KeyEnvelope */
/** @typedef {KeyEnvelope} SealedAgentTokenEnvelope */
/**
 * What a sealed handoff holds: the OAuth tokens of an agent-held connection, or the `connection_key` (K_conn) of a host-brokered one.
 * @typedef {{
 *   readonly access_token: string,
 *   readonly connection_key?: string,
 *   readonly mcp_grant?: string,
 *   readonly refresh_token?: string | null,
 *   readonly token_type?: string,
 *   readonly scope?: string,
 *   readonly expires_at?: number | null,
 * }} UnsealedOutboundTokens
 */
/**
 * @typedef {{
 *   readonly id: string,
 *   readonly provider: string,
 *   readonly label: string,
 *   readonly tier: 'agent-held' | 'host-brokered',
 *   readonly custody: 'personal' | 'page',
 *   readonly actions: readonly string[],
 *   readonly scopes: readonly string[],
 *   readonly external_label: string | null,
 *   readonly granted_at: number,
 * }} PageConnectionSummary
 */
/** @typedef {{ readonly action: string, readonly params?: Record<string, string>, readonly query?: Record<string, string>, readonly body?: unknown, readonly method?: string, readonly url?: string, readonly headers?: Record<string, string> }} ConnectionInvocation */
/** @typedef {{ readonly signal?: AbortSignal }} RequestOptions */
/**
 * @typedef {{
 *   list(options?: RequestOptions): Promise<{ can_manage: boolean, connections: PageConnectionSummary[] }>,
 *   grant(input: { readonly connectionId: string, readonly actions?: readonly string[], readonly custody?: 'personal' | 'page' }, options?: RequestOptions): Promise<{ granted: true, connection_id: string }>,
 *   revoke(connectionId: string, options?: RequestOptions): Promise<null>,
 *   invoke(connectionId: string, connectionKey: string, payload: ConnectionInvocation, options?: RequestOptions): Promise<{ status: number, headers: Record<string, string>, body: unknown }>,
 *   rekey(connectionId: string, oldKey: string, newKey: string, options?: RequestOptions): Promise<{ rekeyed: true, id: string }>,
 * }} PageConnectionsClient
 */
/**
 * @typedef {{
 *   readonly connection: {
 *     readonly id: string,
 *     readonly provider: string,
 *     readonly label: string,
 *     readonly tier: 'agent-held' | 'host-brokered',
 *     readonly custody: 'personal' | 'page',
 *     readonly page_id: string | null,
 *     readonly agent_id: string | null,
 *     readonly scopes: readonly string[],
 *     readonly actions: readonly string[],
 *     readonly external_subject: string | null,
 *     readonly external_label: string | null,
 *   },
 *   readonly connection_key?: string | null,
 * }} ConnectionHandoffPayload
 */

const decoder = new TextDecoder();

/** @param {Uint8Array} bytes */
function bytesToBase64url(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
}

/** @param {string} text */
function base64urlToBytes(text) {
  const padded = text.replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(padded);
  const out = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** Generate a fresh 32-byte connection wrap key (`K_conn`) encoded as base64url. */
export function generateConnectionKey() {
  return bytesToBase64url(crypto.getRandomValues(new Uint8Array(32)));
}

/**
 * Unseal a purpose-bound ML-KEM-768 handoff using the agent's compact private seed.
 * @param {Uint8Array} wrapPrivateKey @param {string} wrapPublicKeyHex @param {string | SealedAgentTokenEnvelope} envelope @param {string} aadContext
 */
export async function unsealAgentTokens(wrapPrivateKey, wrapPublicKeyHex, envelope, aadContext) {
  return /** @type {Promise<UnsealedOutboundTokens>} */ (openKeyEnvelope(wrapPrivateKey, wrapPublicKeyHex, envelope, 'tendriller-agent-oauth/v1', aadContext));
}

/**
 * Thin page-origin client for `_tendril/connections*`.
 * Never stores or receives raw third-party OAuth tokens; supplies `K_conn` only in the TLS header on invoke/rekey.
 * @param {{ readonly identity: { readonly base: string } }} runtime
 * @param {{ readonly fetch?: typeof globalThis.fetch }} [options]
 * @returns {PageConnectionsClient}
 */
export function createPageConnectionsClient(runtime, { fetch: fetcher = globalThis.fetch } = {}) {
  const base = runtime.identity.base;
  /**
   * The host's JSON answer, as the called route declares it (null for a 204).
   * @template T
   * @param {string} path
   * @param {{ readonly method?: string, readonly body?: object, readonly headers?: Record<string, string>, readonly signal?: AbortSignal }} [options]
   * @returns {Promise<T>}
   */
  async function request(path, { method = 'GET', body, headers = {}, signal } = {}) {
    const res = await fetcher(`${base}_tendril/${path}`, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal,
    });
    if (res.status === 204) return /** @type {T} */ (null);
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      const err = /** @type {Error & { status?: number, code?: string }} */ (new Error(data?.error?.message || `Connection request failed (${res.status})`));
      err.status = res.status;
      err.code = data?.error?.code || 'connection_error';
      throw err;
    }
    return data;
  }

  return Object.freeze(/** @satisfies {PageConnectionsClient} */ ({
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
  }));
}

/**
 * Consume a zero-copy-paste `#tendril-connection=<base64url>` handoff fragment after a Tier B OAuth redirect.
 * Fragments are never sent to the host. Clears the fragment from `history` when `replaceState` is available.
 * @param {{ readonly hash?: string, readonly pathname?: string, readonly search?: string }} [loc]
 * @param {{ replaceState?(data: unknown, unused: string, url?: string | URL | null): void }} [hist]
 * @returns {ConnectionHandoffPayload | null}
 */
export function consumeConnectionCallbackFragment(loc = globalThis.location, hist = globalThis.history) {
  const hash = typeof loc?.hash === 'string' ? loc.hash : '';
  const match = /(?:^#|&)tendril-connection=([A-Za-z0-9_-]+)/u.exec(hash);
  if (!match) return null;
  try {
    const parsed = JSON.parse(decoder.decode(base64urlToBytes(match[1])));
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
 * @param {string} serviceOrigin @param {(payload: ConnectionHandoffPayload) => void} onResult @param {EventTarget} [target]
 */
export function listenForConnectionPopup(serviceOrigin, onResult, target = globalThis) {
  const expectedOrigin = new URL(serviceOrigin).origin;
  /** @param {Event} message */
  const handler = message => {
    const event = /** @type {MessageEvent} */ (message);
    if (event.origin !== expectedOrigin) return;
    const data = event.data;
    if (!data || data.type !== 'tendriller:oauth-connection' || !data.connection) return;
    onResult({ connection: data.connection, connection_key: data.connection_key ?? null });
  };
  target.addEventListener('message', handler);
  return () => target.removeEventListener('message', handler);
}
