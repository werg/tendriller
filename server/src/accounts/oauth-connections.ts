import type { Env } from '../env';
import { browserIdentity, consumeIntent, intent, redirect, sameOrigin, type OAuthGrant } from './oauth-data';
import { allowPublishing, isPageAccess, setPageAccess, type PageAccess } from '../assistant-access';
import { accountHostKeys } from '../host-keys';
import { authorizationPage, escapeHtml, pageAccessChoice } from './oauth-management';
import { clientLabel } from './oauth-open-clients';
import { GRANT_NEVER_EXPIRES, form, oauthJson, reject, text, type OAuthConfig } from './oauth-support';
import { renderShell } from './ui';
import { copyAttrs, renderCopyText, SITE_COPY } from '../site-copy';

export interface OAuthClientGrantView {
  id: string;
  clientName: string;
  /** Null: it lasts until revoked. */
  expiresAtIso: string | null;
  active: boolean;
  resource: string;
  scope: string;
  /** Which pages it may use. */
  pageAccess: PageAccess;
  /** Whether its owner was told that it may publish what it changes. */
  mayPublish: boolean;
}

export function renderOAuthConnectionsBody(options: {
  grants: OAuthClientGrantView[];
  csrf?: string;
  /** The account lets the host keep keys, which "All my pages" needs. */
  hostKeys?: boolean;
  editable?: boolean;
}): string {
  const editable = Boolean(options.editable);
  const oc = SITE_COPY.oauthClients;
  const c = (k: string, t: string) => copyAttrs(k, t, editable);
  const csrf = options.csrf ?? '';
  return `<a class="back-link" href="/dashboard">← Back to dashboard</a><div class="page-head"><span class="eyebrow"${c('oauthClients.eyebrow', oc.eyebrow)}>${renderCopyText(oc.eyebrow)}</span><h1${c('oauthClients.title', oc.title)}>${renderCopyText(oc.title)}</h1>
    <p class="lead"${c('oauthClients.lead', oc.lead)}>${renderCopyText(oc.lead)}</p></div>
    <div class="stack">${options.grants.length ? options.grants.map(grant =>
      `<section class="card"><div class="card-head"><div><h2>${escapeHtml(grant.clientName)}</h2><p>${grant.expiresAtIso === null ? 'Connected until you revoke it' : `Expires ${escapeHtml(grant.expiresAtIso)}`}</p></div><span class="badge${grant.active ? ' ok' : ''}">${grant.active ? 'Active' : 'Revoked or expired'}</span></div>
        <dl class="meta-grid"><dt>Resource</dt><dd><code>${escapeHtml(grant.resource)}</code></dd><dt>Permissions</dt><dd>${escapeHtml(grant.scope || 'Account identity only')}</dd></dl>
        ${grant.active && grant.scope.split(' ').includes('applications:read') ? `<form method="post"><input type="hidden" name="intent" value="${csrf}"><input type="hidden" name="grant_id" value="${escapeHtml(grant.id)}">${pageAccessChoice(grant.clientName, grant.pageAccess, { hostKeys: options.hostKeys !== false, writes: grant.scope.split(' ').includes('applications:write'), publishes: grant.mayPublish })}<div class="actions"><button class="secondary sm" type="submit">Save pages</button></div></form>` : ''}
        ${grant.active && !grant.mayPublish && grant.scope.split(' ').includes('applications:write') ? `<form method="post" class="notice"><input type="hidden" name="intent" value="${csrf}"><input type="hidden" name="grant_id" value="${escapeHtml(grant.id)}"><div><p style="margin-top:0"><strong>${escapeHtml(grant.clientName)} can change your pages, but not publish them.</strong> You connected it before publishing was part of that. If you allow it, what it publishes runs for everyone who visits the page, you included, so on that page it can do whatever you can. It can take a release back too.</p><button class="sm" type="submit" name="publish" value="allow">Let it publish too</button></div></form>` : ''}
        ${grant.active ? `<form method="post"><input type="hidden" name="intent" value="${csrf}"><input type="hidden" name="grant_id" value="${escapeHtml(grant.id)}"><div class="actions"><button class="danger sm" type="submit">Revoke authorization</button></div><p class="fine" style="margin-top:.45rem">Revoking stops future host requests immediately. To also rotate a page’s encryption key, disconnect Hosted MCP inside that page’s <strong>Page options → Agents &amp; MCP</strong>.</p></form>` : ''}</section>`
    ).join('') : `<p class="empty"${c('oauthClients.empty', oc.empty)}>${renderCopyText(oc.empty)}</p>`}</div>`;
}

export function renderOAuthConnectionsHtml(options: {
  grants: OAuthClientGrantView[];
  csrf?: string;
  editable?: boolean;
}): string {
  return renderShell({
    title: 'Connected integrations',
    body: renderOAuthConnectionsBody(options),
  });
}

/** Browser owners can revoke OAuth grants independently from application consent. */
export async function oauthConnections(req: Request, env: Env, config: OAuthConfig): Promise<Response> {
  if (!['GET', 'POST'].includes(req.method)) return oauthJson({ error: 'invalid_request' }, 405, { Allow: 'GET, POST' });
  const browser = await browserIdentity(req, env);
  if (!browser) return req.method === 'GET' ? redirect('/auth?return_to=%2Foauth%2Fconnections') : oauthJson({ error: 'access_denied' }, 401);
  if (req.method === 'POST') {
    sameOrigin(req, config);
    const params = await form(req);
    if ([...params.keys()].some(key => !['intent', 'grant_id', 'access', 'publish'].includes(key))) reject('invalid_request', 'Unexpected revocation fields');
    const value = await consumeIntent(env, browser, 'revoke', text(params.get('intent'), 'revocation form', 128));
    if (value.resource !== config.resource) reject('access_denied', 'Integration configuration changed', 403);
    if (params.get('publish') !== null) {
      if (params.get('publish') !== 'allow' || !await allowPublishing(env, browser.id, text(params.get('grant_id'), 'grant ID', 128))) reject('invalid_request', 'This client is no longer connected');
      return redirect('/oauth/connections');
    }
    const access = params.get('access'), grantId = text(params.get('grant_id'), 'grant ID', 128);
    if (access !== null) {
      if (!isPageAccess(access)) reject('invalid_request', 'Choose which pages this client may use');
      if (!await setPageAccess(env, browser.id, grantId, access as PageAccess)) reject('invalid_request', 'This client is no longer connected');
      return redirect('/oauth/connections');
    }
    await env.ACCOUNTS.prepare('UPDATE integration_oauth_grants SET revoked_at=COALESCE(revoked_at,?) WHERE id=? AND account_id=? AND resource=?')
      .bind(Date.now(), grantId, browser.id, config.resource).run();
    return redirect('/oauth/connections');
  }
  const csrf = await intent(env, browser, 'revoke', { resource: config.resource });
  const rows = await env.ACCOUNTS.prepare('SELECT * FROM integration_oauth_grants WHERE account_id=? AND resource=? ORDER BY created_at DESC LIMIT 100')
    .bind(browser.id, config.resource).all<OAuthGrant>();
  const grants: OAuthClientGrantView[] = rows.results.map(grant => {
    const active = grant.revoked_at === null && grant.expires_at > Date.now();
    return {
      id: grant.id,
      clientName: clientLabel(config, grant),
      expiresAtIso: grant.expires_at === GRANT_NEVER_EXPIRES ? null : new Date(grant.expires_at).toISOString(),
      active,
      resource: grant.resource,
      scope: grant.scope,
      pageAccess: grant.page_access,
      mayPublish: grant.may_publish === 1,
    };
  });
  return authorizationPage('Connected integrations', renderOAuthConnectionsBody({ grants, csrf, hostKeys: await accountHostKeys(env, browser.id) === 'kept' }));
}
