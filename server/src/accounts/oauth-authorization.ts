import { validateClientMetadata } from './oauth-client-metadata';
import { loopbackHost, redirectRegistered } from './oauth-known-clients';
import { brand } from '../brand';
import type { Env } from '../env';
import { sha256Hex } from '../ids';
import { generateWrapKeyPair, sealTokenWrapKey } from '../mcp-crypto';
import { authorizationRedirect, browserIdentity, consumeIntent, intent, redirect, sameOrigin } from './oauth-data';
import { isPageAccess, type PageAccess } from '../assistant-access';
import { accountHostKeys } from '../host-keys';
import { authorizationPage, decisionForm, escapeHtml, pageAccessChoice } from './oauth-management';
import { openClient, openClientHost, readOpenClient, registeredItself } from './oauth-open-clients';
import { callbackPlace, callbackSource, noteClientUse, selfRegisteredClient } from './oauth-registration';
import { requestedResource } from './oauth-tokens';
import { GRANT_NEVER_EXPIRES, checkedChallenge, checkedParameters, form, oauthJson, OAuthFailure, randomToken, reject, text, type OAuthClient, type OAuthConfig } from './oauth-support';

const descriptions: Record<string, string> = {
  'tendrils:list': 'List pages your account can access, and see when someone writes on them',
  'tendrils:create': 'Create a page for your verified account email',
  'applications:read': 'Read the pages it may use',
  'applications:write': 'Change the pages it may use, and publish them to everyone who visits. On a page it publishes, it can do whatever you can there',
  'pages:publish': 'Publish the pages it may change',
};
export function requestedScopes(raw: string | null, permitted: string[]): string[] {
  const scopes = raw === null ? [...permitted] : raw === '' ? [] : raw.split(' ');
  if (scopes.length > 6 || new Set(scopes).size !== scopes.length || scopes.some(scope => !permitted.includes(scope)))
    reject('invalid_scope', 'Requested scopes are not registered for this client');
  return scopes.sort();
}
const policy = (config: OAuthConfig, client: OAuthClient) => sha256Hex(JSON.stringify({ client, resource: config.resource,
  accessTokenTtlSeconds: config.accessTokenTtlSeconds, grantTtlSeconds: config.grantTtlSeconds }));
const lifetime = (seconds: number) => seconds % 86400 === 0 ? `${seconds / 86400} days` :
  seconds % 3600 === 0 ? `${seconds / 3600} hours` : seconds % 60 === 0 ? `${seconds / 60} minutes` : `${seconds} seconds`;

/** The notice for an app that registered itself: its name is a claim, and where it sends people back is all that is known of it. */
function unverified(name: string, uri: string, place: string): string {
  const app = place === 'app';
  return `<div class="notice" role="note"><div><p style="margin-top:0"><strong>An app that calls itself “${escapeHtml(name)}” is asking.</strong> It gave itself that name, and ${escapeHtml(brand().name)} can’t check who made it.</p>
    <p>${app ? 'Allowing it gives access to <strong>an app on this computer</strong>' : `Allowing it gives access to, and sends you back to, <strong>${escapeHtml(place)}</strong>`} (<code style="overflow-wrap:anywhere">${escapeHtml(uri)}</code>).</p>
    <p style="margin-bottom:0">Go on only if you just started connecting this app yourself. If a message or a website brought you here, press Cancel.</p></div></div>`;
}

export async function authorize(req: Request, env: Env, config: OAuthConfig, url: URL): Promise<Response> {
  if (!['GET', 'POST'].includes(req.method)) return oauthJson({ error: 'invalid_request' }, 405, { Allow: 'GET, POST' });
  if (req.method === 'GET') {
    const params = checkedParameters(url.searchParams), clientId = text(params.get('client_id'), 'client ID');
    const itself = registeredItself(config, clientId) && !config.clients.some(value => value.id === clientId);
    const registered = itself ? await selfRegisteredClient(env, config, clientId) : config.clients.find(value => value.id === clientId), uri = params.get('redirect_uri');
    // One nobody registered: its own document says who it is, read only for somebody who is signed in
    const openHost = registered ? null : openClientHost(config, clientId);
    const browser = await browserIdentity(req, env);
    if (openHost !== null && !browser) return redirect('/auth?return_to=' + encodeURIComponent(url.pathname + url.search));
    const client = openHost === null ? registered : await readOpenClient(config, clientId);
    if (itself && !client) reject('invalid_client', `This app’s registration here has ended. Remove ${brand().name} in the app and add it again.`);
    // Never redirect an error to a URI that has not matched an explicit registration.
    if (!client || !uri || !redirectRegistered(client, uri)) reject('invalid_request', 'Unregistered OAuth client or redirect URI');
    const state = text(params.get('state'), 'state', 2048);
    let scope: string, challenge: string;
    try {
      if (params.get('response_type') !== 'code') reject('unsupported_response_type', 'Only authorization code is supported');
      if (params.has('response_mode') && params.get('response_mode') !== 'query') reject('invalid_request', 'Only query authorization responses are supported');
      if (requestedResource(config, clientId, params) !== config.resource) reject('invalid_target', 'The exact configured MCP resource is required');
      if (params.get('prompt') === 'none') reject('interaction_required', 'Explicit authorization is required');
      scope = requestedScopes(params.get('scope'), client!.scopes).join(' ');
      challenge = checkedChallenge(params.get('code_challenge'), params.get('code_challenge_method'));
    } catch (error) {
      // Somebody nobody here checked gets no redirect before the person has agreed to one: a link here could send people anywhere
      if (!(error instanceof OAuthFailure) || itself || openHost !== null) throw error;
      return authorizationRedirect(config, uri!, state, { error: error.code, error_description: error.message });
    }
    if (!browser) return redirect('/auth?return_to=' + encodeURIComponent(url.pathname + url.search));
    try { await validateClientMetadata(client!, uri!); }
    catch (error) {
      if (!(error instanceof OAuthFailure)) throw error;
      return authorizationRedirect(config, uri!, state, { error: error.code, error_description: error.message });
    }
    const local = loopbackHost(uri!), place = itself ? callbackPlace(config, uri!) : null;
    if (itself && place === null) reject('invalid_request', 'This app’s redirect URI is not allowed here');
    // The name of one that registered itself is only its own claim, so it stands in quotes
    const shown = itself ? `“${client!.name}”` : client!.name;
    // What they chose for this client before, if they are connecting it again
    const [before, hostKeys] = await Promise.all([
      env.ACCOUNTS.prepare(`SELECT page_access FROM integration_oauth_grants WHERE account_id=? AND client_id=? AND resource=? AND revoked_at IS NULL AND expires_at>?
        ORDER BY created_at DESC LIMIT 1`).bind(browser.id, clientId, config.resource, Date.now()).first<PageAccess>('page_access'),
      accountHostKeys(env, browser.id),
    ]);
    const mayAll = hostKeys === 'kept';
    const choice = scope!.split(' ').includes('applications:read') ? pageAccessChoice(shown, before === 'all' && !mayAll ? 'picked' : before, { hostKeys: mayAll, writes: scope!.split(' ').includes('applications:write'), publishes: true }) : '';
    const token = await intent(env, browser, 'authorize', { clientId, uri, state, scope, challenge, resource: config.resource, policy: await policy(config, client!), publishes: scope!.split(' ').includes('applications:write'), ...(openHost === null ? {} : { name: client!.name, redirectUris: client!.redirectUris }) });
    return authorizationPage('Connect an integration', `<section class="card"><span class="eyebrow">Integration access</span><h1>${itself ? 'Connect an unverified app' : `Connect ${escapeHtml(client!.name)}`}</h1>
      ${place === null ? '' : unverified(client!.name, uri!, place)}
      ${openHost === null ? '' : `<div class="notice" role="note"><div><p style="margin-top:0"><strong>${escapeHtml(openHost)}</strong> is asking. It calls itself “${escapeHtml(client!.name)}”, and ${escapeHtml(brand().name)} has not verified who runs it.</p><p>Allow it only if you just started connecting this assistant and you trust this address.</p><p class="muted" style="font-size:.85rem;overflow-wrap:anywhere;margin-bottom:0"><code>${escapeHtml(clientId)}</code></p></div></div>`}
      <p class="lead">Continue as <strong>${escapeHtml(browser.email ?? 'your signed-in account')}</strong> for <code>${escapeHtml(config.resource)}</code>.</p>
      <ul class="list" style="margin:1rem 0">${scope! ? scope!.split(' ').map(name => `<li class="list-item"><div class="list-item-main"><div class="list-item-title">${escapeHtml(descriptions[name] ?? name)}</div><p class="list-item-sub"><code>${escapeHtml(name)}</code></p></div></li>`).join('') : '<li class="list-item"><div class="list-item-main">Identify your linked account</div></li>'}</ul>
      <p class="muted" style="font-size:.88rem">${client!.allowRefresh ? `Access tokens expire after ${config.accessTokenTtlSeconds} seconds and renew ${config.grantTtlSeconds === null ? 'until you disconnect it' : `for up to ${lifetime(config.grantTtlSeconds)} until revoked`}.` : `This authorization expires after ${config.accessTokenTtlSeconds} seconds and cannot renew.`}</p>
      ${itself ? '' : `<p class="muted" style="font-size:.88rem">${local ? `This gives access to a program on this computer (<code>${escapeHtml(local)}</code>). Allow it only if you just started connecting ${escapeHtml(client!.name)} here.` : `You return to <code>${escapeHtml(new URL(uri!).host)}</code>.`}</p>`}
      ${decisionForm(token, 'Allow access', choice)}</section><p style="margin-top:1rem"><a href="/oauth/connections">Review existing authorizations</a></p>`, callbackSource(uri!));
  }
  sameOrigin(req, config);
  const browser = await browserIdentity(req, env);
  if (!browser) reject('access_denied', 'Sign in before authorizing a client', 401);
  const params = await form(req);
  if ([...params.keys()].some(key => !['intent', 'decision', 'access'].includes(key)) || !['allow', 'deny'].includes(params.get('decision') ?? '')) reject('invalid_request', 'Choose allow or deny');
  const value = await consumeIntent(env, browser!, 'authorize', text(params.get('intent'), 'authorization form', 128));
  const itself = registeredItself(config, value.clientId as string) && !config.clients.some(item => item.id === value.clientId);
  const registered = itself ? await selfRegisteredClient(env, config, value.clientId as string) : config.clients.find(item => item.id === value.clientId);
  const open = !registered && typeof value.name === 'string' && Array.isArray(value.redirectUris) && openClientHost(config, value.clientId as string) !== null;
  const client = open ? openClient(config, value.clientId as string, value.name as string, value.redirectUris as string[]) : registered;
  if (!client || !redirectRegistered(client, value.uri as string) || value.resource !== config.resource || value.policy !== await policy(config, client))
    reject('access_denied', 'Client configuration changed; review a new authorization request', 403);
  // A form without the choice (or one that never offered it) gives nothing beyond the pages they pick
  const access = params.get('access') ?? 'picked';
  if (!isPageAccess(access)) reject('invalid_request', 'Choose which pages this client may use');
  // "All my pages" only where the form offered it
  if (access === 'all' && (!(value.scope as string).split(' ').includes('applications:read') || await accountHostKeys(env, browser!.id) !== 'kept')) reject('invalid_request', 'This client cannot use all your pages');
  if (params.get('decision') === 'deny') return authorizationRedirect(config, value.uri as string, value.state as string, { error: 'access_denied' });
  const now = Date.now(), grantId = 'og_' + randomToken(), code = randomToken(), codeHash = await sha256Hex(code);
  const ttl = client!.allowRefresh ? config.grantTtlSeconds : config.accessTokenTtlSeconds;
  const expiresAt = ttl === null ? GRANT_NEVER_EXPIRES : now + 1000 * ttl;
  const wrap = await generateWrapKeyPair();
  const sealedWrapKey = await sealTokenWrapKey(env.OAUTH_SIGNING_JWK ?? '', codeHash, wrap.privateKeyBytes);
  // An approval whose client never came for its tokens has no other end when grants do not expire
  await env.ACCOUNTS.prepare(`DELETE FROM integration_oauth_grants WHERE account_id=? AND expires_at=? AND created_at<?
    AND NOT EXISTS(SELECT 1 FROM integration_oauth_refresh r WHERE r.grant_id=integration_oauth_grants.id)`)
    .bind(browser!.id, GRANT_NEVER_EXPIRES, now - 600_000).run();
  // `publishes`: the form they answer said that changing pages includes publishing them (one opened before it did has none)
  const results = await env.ACCOUNTS.batch([
    env.ACCOUNTS.prepare(`INSERT INTO integration_oauth_grants(id,account_id,client_id,resource,scope,wrap_public_key,created_at,expires_at,page_access,client_name,client_callback,may_publish)
      SELECT ?,?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM sessions s JOIN accounts a ON a.id=s.account_id
        WHERE s.hash=? AND s.account_id=? AND s.expires_at>? AND a.suspended_at IS NULL AND a.deleting_at IS NULL)
      AND (SELECT COUNT(*) FROM integration_oauth_grants WHERE account_id=?)<100`)
      .bind(grantId, browser!.id, client!.id, config.resource, value.scope, wrap.publicKeyHex, now, expiresAt, access, open || itself ? client!.name : null, itself ? callbackPlace(config, value.uri as string) : null, value.publishes === true ? 1 : 0, browser!.sessionHash, browser!.id, now, browser!.id),
    env.ACCOUNTS.prepare(`INSERT INTO integration_oauth_codes(hash,grant_id,redirect_uri,challenge,sealed_wrap_key,expires_at)
      SELECT ?,id,?,?,?,? FROM integration_oauth_grants WHERE id=?`)
      .bind(codeHash, value.uri, value.challenge, sealedWrapKey, Math.min(expiresAt, now + 120000), grantId),
    ...(itself ? [noteClientUse(env, client!.id, now)] : []),
  ]);
  if (results[0]?.meta.changes !== 1 || results[1]?.meta.changes !== 1) reject('access_denied', 'Account session expired or authorization capacity reached', 403);
  return authorizationRedirect(config, value.uri as string, value.state as string, { code });
}
