// Assistants nobody registered here. One that publishes a Client ID Metadata Document (its client ID is
// the document's own HTTPS address, as the MCP authorization spec describes) signs in on every host that
// offers `/mcp`, unless the operator sets `"openClients": false`. The document says what it calls itself
// and where people return to; nobody here checked it, so the sign-in screen shows its address.
//
// Nothing about such a client is kept but the name it gave, on the grant: the document is read for each
// sign-in, and a token request is held to the callback and PKCE challenge the code was issued for.
import { parseJsonObject } from '../../../contract/json.ts';
import { readBody } from '../http';
import { assertSafeExternalHost } from '../oauth-outbound/providers';
import { isClaudeClient, loopback } from './oauth-known-clients';
import { OAuthFailure, reject, type OAuthClient, type OAuthConfig } from './oauth-support';

const DOCUMENT_BYTES = 16 * 1024, DOCUMENT_MS = 3500, NAME_MAX = 60, CALLBACKS_MAX = 32;

/** The host a client ID of this kind names, or null when it is none, or open sign-in is off. */
export function openClientHost(config: OAuthConfig, id: string | null): string | null {
  // Claude is registered on every host, so where it is not, the operator left it out
  if (!config.openClients || !id || id.length > 512 || isClaudeClient(id)) return null;
  let url: URL;
  try { url = new URL(id); } catch { return null; }
  // Written just as it is fetched and compared: no dot segments, default port, upper-case host or root dot after it
  if (url.protocol !== 'https:' || url.href !== id || url.pathname === '/' || url.username || url.password || id.includes('#') || url.port || url.hostname.endsWith('.')) return null;
  try { assertSafeExternalHost(url.hostname); } catch { return null; }
  // A page here can serve any file its author likes, under an address that looks like the service's own
  if (config.ownHosts.some(host => url.hostname === host || url.hostname.endsWith('.' + host))) return null;
  return url.hostname;
}

/** Whether an ID is one this host gives an assistant that registers itself (oauth-registration.ts), and those may sign in. */
export const registeredItself = (config: OAuthConfig, id: string | null): id is string => config.clientRegistration && id !== null && /^reg_[A-Za-z0-9_-]{22}$/u.test(id);

/** An open client with what its document said: the callbacks it may use now, and the name it gives itself. */
export const openClient = (config: OAuthConfig, id: string, name: string, redirectUris: string[]): OAuthClient => ({
  id, name, redirectUris, scopes: [...new Set(config.clients.flatMap(client => client.scopes))], tokenEndpointAuthMethod: 'none', allowRefresh: true,
});

/** The name a client gives itself, as one short plain line. */
export function shownName(value: unknown, host: string): string {
  const name = typeof value === 'string' ? value.slice(0, 1000).normalize('NFKC').replace(/[\p{C}\p{Z}]+/gu, ' ').trim() : '';
  return [...name].slice(0, NAME_MAX).join('') || host;
}

/** A callback people may return to: HTTPS, or a loopback address, whose port the client chooses each time (RFC 8252, section 7.3). */
function callback(value: unknown): string | null {
  if (typeof value !== 'string' || value.length > 2048 || value.includes('#') || value.includes('*')) return null;
  let url: URL;
  try { url = new URL(value); } catch { return null; }
  if (url.username || url.password) return null;
  if (loopback(url)) { url.port = ''; return url.href; }
  return url.protocol === 'https:' ? value : null;
}

/** Read the document a client ID names. Every failure answers the same, so that it says nothing about the host that was asked. */
export async function readOpenClient(config: OAuthConfig, id: string): Promise<OAuthClient> {
  const host = openClientHost(config, id);
  if (host === null) reject('invalid_client', 'Unregistered OAuth client or redirect URI', 400);
  try {
    const signal = AbortSignal.timeout(DOCUMENT_MS);
    const response = await fetch(id, { redirect: 'manual', signal, headers: { Accept: 'application/json' } });
    if (response.status !== 200 || !/^application\/(?:[a-z0-9.+-]+\+)?json\s*(?:;|$)/iu.test(response.headers.get('content-type') ?? '')) {
      await response.body?.cancel();
      throw Error();
    }
    const bounded = new Request('https://client-metadata.invalid/', { method: 'POST', body: response.body, signal });
    const document = parseJsonObject(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readBody(bounded, DOCUMENT_BYTES, DOCUMENT_MS)), 'client metadata');
    const methods = document.token_endpoint_auth_methods_supported ?? [document.token_endpoint_auth_method ?? 'none'];
    if (document.client_id !== id || document.client_secret !== undefined || !Array.isArray(methods) || !methods.includes('none') ||
      !Array.isArray(document.redirect_uris) || document.redirect_uris.length > CALLBACKS_MAX) throw Error();
    return openClient(config, id, shownName(document.client_name, host!), [...new Set(document.redirect_uris.flatMap(uri => callback(uri) ?? []))]);
  } catch (error) {
    if (error instanceof OAuthFailure) throw error;
    return reject('invalid_client', `This assistant's sign-in details at ${host} could not be read or do not fit what is needed here`, 400);
  }
}

/** What a grant says of a client the operator did not register: the name it gave itself, and where a self-registered one returned to ('app': a program on the person's own computer). */
export interface GrantClient { readonly client_id: string; readonly client_name: string | null; readonly client_callback: string | null }

/** What an assistant is called: its registered name, or the one it gave itself. */
export const clientName = (config: Pick<OAuthConfig, 'clients'>, grant: Pick<GrantClient, 'client_id' | 'client_name'>): string =>
  config.clients.find(client => client.id === grant.client_id)?.name ?? grant.client_name ?? grant.client_id;

/** As `clientName`, with what is known of one nobody here checked, since anyone can call theirs "Claude": its web address, or that it has none. */
export function clientLabel(config: Pick<OAuthConfig, 'clients'>, grant: GrantClient): string {
  const name = clientName(config, grant);
  if (grant.client_name === null || config.clients.some(client => client.id === grant.client_id)) return name;
  if (grant.client_callback !== null) return `${name} (unverified${grant.client_callback === 'app' ? ' app' : `, ${grant.client_callback}`})`;
  const { hostname } = new URL(grant.client_id);
  return name === hostname ? name : `${name} (${hostname})`;
}

/** The name an assistant's handle on a page is made from: not that of a registered one, where another only calls itself so. */
export function handleName(config: Pick<OAuthConfig, 'clients'>, grant: Pick<GrantClient, 'client_id' | 'client_name'>): string {
  const name = clientName(config, grant), plain = (value: string) => value.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/gu, '');
  const borrowed = !config.clients.some(client => client.id === grant.client_id) &&
    config.clients.some(client => plain(client.name) !== '' && plain(name).includes(plain(client.name)));
  return borrowed ? 'assistant' : name;
}
