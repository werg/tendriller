// Dynamic Client Registration (RFC 7591), for assistants that publish no Client ID Metadata Document
// (oauth-open-clients.ts). MCP has deprecated it; Gemini CLI, Copilot Studio, Mistral's apps and older
// versions of Cursor still sign in no other way. On wherever open sign-in is, unless the operator sets
// `"clientRegistration": false`.
//
// Anyone can register anything here, so a registration proves nothing: the client ID is the host's own,
// the name is shown as the app's claim, and the sign-in screen says where the person is sent back to.
import { parseJsonObject } from '../../../contract/json.ts';
import type { Env } from '../env';
import { readBody } from '../http';
import { sha256Hex } from '../ids';
import { assertSafeExternalHost } from '../oauth-outbound/providers';
import { loopback } from './oauth-known-clients';
import { openClient, registeredItself, shownName } from './oauth-open-clients';
import { base64url, oauthJson, randomToken, reject, type OAuthClient, type OAuthConfig } from './oauth-support';

const BODY_BYTES = 16 * 1024, BODY_MS = 5000, CALLBACKS_MAX = 10, DAY = 86_400_000;
/** Registrations nobody has signed in with: how many are kept, for how long, and for how long at least when there are more. */
export const UNUSED_MAX = 5000;
const UNUSED_MS = 7 * DAY, UNUSED_LEAST_MS = 15 * 60_000;
/** A registration somebody did sign in with goes this long after its last use, once no sign-in of it is left. */
const USED_MS = 90 * DAY;
/** Apps that take people back by a link of their own. Any program can claim such a link, so only those known to need it. */
const APP_SCHEMES = ['cursor:'];
const METHODS = ['none', 'client_secret_basic', 'client_secret_post'] as const;

/** Where a callback leads: a public website's host, or 'app' for a program on the person's own computer. Null: nowhere they may be sent. */
export function callbackPlace(config: OAuthConfig, uri: string): string | null {
  if (uri.length > 2048 || uri.includes('#') || uri.includes('*')) return null;
  let url: URL;
  try { url = new URL(uri); } catch { return null; }
  if (url.href !== uri && url.href !== uri + '/' || url.username || url.password) return null;
  if (loopback(url) || APP_SCHEMES.includes(url.protocol)) return 'app';
  if (url.protocol !== 'https:' || url.hostname.endsWith('.')) return null;
  try { assertSafeExternalHost(url.hostname); } catch { return null; }
  // A page here could read the code from its own address
  if (config.ownHosts.some(host => url.hostname === host || url.hostname.endsWith('.' + host))) return null;
  return url.host;
}

/** What the consent form's redirect may lead to, as a Content-Security-Policy source. */
export function callbackSource(uri: string): string {
  const url = new URL(uri);
  return APP_SCHEMES.includes(url.protocol) ? url.protocol : url.origin;
}

/** `POST /oauth/register`. What cannot be used is left out of the answer, as RFC 7591 (section 3.2.1) allows. */
export async function register(req: Request, env: Env, config: OAuthConfig): Promise<Response> {
  if (!config.clientRegistration) return oauthJson({ error: 'not_found' }, 404);
  if (req.method !== 'POST') return oauthJson({ error: 'invalid_request', error_description: 'Use POST' }, 405, { Allow: 'POST' });
  const refuse = (message: string) => reject('invalid_client_metadata', message);
  if (req.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') refuse('Use application/json');
  const raw = await readBody(req, BODY_BYTES, BODY_MS);
  let asked: Record<string, unknown>;
  try { asked = parseJsonObject(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw), 'client metadata'); }
  catch { return refuse('Send the client metadata as a JSON object'); }
  const method = METHODS.find(value => value === (asked.token_endpoint_auth_method ?? 'client_secret_basic'));
  if (!method) return refuse(`token_endpoint_auth_method must be one of ${METHODS.join(', ')}`);
  for (const [field, needed] of [['grant_types', 'authorization_code'], ['response_types', 'code']] as const) {
    const values = asked[field];
    if (values !== undefined && (!Array.isArray(values) || !values.includes(needed))) refuse(`${field} must include ${needed}`);
  }
  const wanted = asked.redirect_uris;
  if (!Array.isArray(wanted) || !wanted.length || wanted.length > CALLBACKS_MAX) return reject('invalid_redirect_uri', `Send 1 to ${CALLBACKS_MAX} redirect_uris`);
  const redirectUris = [...new Set(wanted.filter((uri): uri is string => typeof uri === 'string' && callbackPlace(config, uri) !== null))];
  const first = redirectUris[0];
  if (first === undefined) return reject('invalid_redirect_uri', 'A redirect URI must be HTTPS on a public host, or a loopback address (http://localhost, http://127.0.0.1 or http://[::1])');
  const place = callbackPlace(config, first)!;
  const name = shownName(asked.client_name, place === 'app' ? 'an unnamed app' : place);
  const id = 'reg_' + base64url(crypto.getRandomValues(new Uint8Array(16))), secret = method === 'none' ? null : randomToken(), now = Date.now();
  const results = await env.ACCOUNTS.batch([
    // So many that nobody used: the oldest make room, but none that a person may be signing in with just now
    env.ACCOUNTS.prepare(`DELETE FROM integration_oauth_clients WHERE used_at IS NULL AND created_at<? AND id IN (
      SELECT id FROM integration_oauth_clients WHERE used_at IS NULL ORDER BY created_at DESC LIMIT -1 OFFSET ?)`).bind(now - UNUSED_LEAST_MS, UNUSED_MAX - 1),
    env.ACCOUNTS.prepare(`INSERT INTO integration_oauth_clients(id,name,redirect_uris,auth_method,secret_hash,created_at)
      SELECT ?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM integration_oauth_clients WHERE used_at IS NULL)<?`)
      .bind(id, name, JSON.stringify(redirectUris), method, secret === null ? null : await sha256Hex(secret), now, UNUSED_MAX),
  ]);
  if (results[1]?.meta.changes !== 1) reject('temporarily_unavailable', 'Too many assistants are registering; try again in a few minutes', 429);
  return oauthJson({
    client_id: id, client_id_issued_at: Math.floor(now / 1000), ...(secret === null ? {} : { client_secret: secret, client_secret_expires_at: 0 }),
    client_name: name, redirect_uris: redirectUris, token_endpoint_auth_method: method,
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], scope: openClient(config, id, name, []).scopes.join(' '),
  }, 201);
}

/** The assistant a client ID was given to here, or null when it is none, has gone, or registration is off. */
export async function selfRegisteredClient(env: Env, config: OAuthConfig, id: string | null): Promise<OAuthClient | null> {
  if (!registeredItself(config, id)) return null;
  const row = await env.ACCOUNTS.prepare('SELECT name,redirect_uris,auth_method,secret_hash FROM integration_oauth_clients WHERE id=?')
    .bind(id).first<{ name: string; redirect_uris: string; auth_method: OAuthClient['tokenEndpointAuthMethod']; secret_hash: string | null }>();
  return row && { ...openClient(config, id, row.name, JSON.parse(row.redirect_uris) as string[]), tokenEndpointAuthMethod: row.auth_method,
    ...(row.secret_hash === null ? {} : { clientSecretSha256: row.secret_hash }) };
}

/** Note that a registration is in use, at most once a day. */
export const noteClientUse = (env: Env, id: string, now: number): D1PreparedStatement =>
  env.ACCOUNTS.prepare('UPDATE integration_oauth_clients SET used_at=? WHERE id=? AND (used_at IS NULL OR used_at<?)').bind(now, id, now - DAY);

/** Remove registrations nobody uses. */
export const forgetUnusedClients = (env: Env, now: number): D1PreparedStatement =>
  env.ACCOUNTS.prepare(`DELETE FROM integration_oauth_clients WHERE used_at IS NULL AND created_at<? OR used_at<?
    AND NOT EXISTS(SELECT 1 FROM integration_oauth_grants g WHERE g.client_id=integration_oauth_clients.id)`).bind(now - UNUSED_MS, now - USED_MS);
