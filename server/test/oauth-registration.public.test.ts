// Assistants that register themselves: Dynamic Client Registration (server/src/accounts/oauth-registration.ts).
import { env } from 'cloudflare:workers';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { handleName } from '../src/accounts/oauth-open-clients';
import { UNUSED_MAX } from '../src/accounts/oauth-registration';
import { challengeFor } from '../src/accounts/oauth-support';
import { sha256Hex } from '../src/ids';
import { route } from '../src/router';
import { create, inDO } from './helpers';

const ISSUER = 'https://tendriller.dev', RESOURCE = ISSUER + '/mcp', VERIFIER = 'v'.repeat(50), DAY = 86_400_000;
let signing: string;
beforeAll(async () => {
  const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  signing = JSON.stringify({ ...await crypto.subtle.exportKey('jwk', pair.privateKey) as JsonWebKey, kid: 'k', alg: 'RS256' });
});
beforeEach(async () => { await env.ACCOUNTS.prepare('DELETE FROM integration_oauth_clients').run(); });
const settings = (config: object = {}) => ({ ...env, OAUTH_SIGNING_JWK: signing, OAUTH_CONFIG_JSON: JSON.stringify({ resource: RESOURCE,
  clients: [{ id: 'chatgpt', name: 'ChatGPT', redirectUris: ['https://chatgpt.com/cb'], scopes: ['applications:read', 'applications:write', 'tendrils:create', 'tendrils:list'] }], ...config }) }) as Env;
const call = (path: string, init: RequestInit = {}, on = settings()) => {
  const request = new Request(ISSUER + path, init);
  request.headers.set('CF-Connecting-IP', `198.18.${Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`);
  return route(request, on);
};

// What each app sends, as reported or in its source (docs/INTEGRATION_OAUTH.md)
const GEMINI = { client_name: 'Gemini CLI MCP Client', redirect_uris: ['http://localhost:41234/oauth/callback'], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none', scope: '' };
const CURSOR = { client_name: 'Cursor', redirect_uris: ['cursor://anysphere.cursor-mcp/oauth/callback', 'https://www.cursor.com/agents/mcp/oauth/callback', 'http://localhost:8787/callback'], grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'], token_endpoint_auth_method: 'none' };
const COPILOT = { client_name: 'Copilot Studio', redirect_uris: ['https://global.consent.azure-apim.net/redirect/tendriller'], token_endpoint_auth_method: 'client_secret_post' };
const MISTRAL = { client_name: 'Le Chat', redirect_uris: ['https://callback.mistral.ai/v1/integrations_auth/oauth2_callback'], token_endpoint_auth_method: 'client_secret_basic' };

interface Registered { client_id: string; client_secret?: string; client_name: string; redirect_uris: string[]; token_endpoint_auth_method: string; client_secret_expires_at?: number; error?: string }
const register = (body: unknown, on?: Env) => call('/oauth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) }, on);
async function registered(body: unknown): Promise<Registered> {
  const answer = await register(body);
  expect(answer.status, await answer.clone().text()).toBe(201);
  expect(answer.headers.get('Cache-Control')).toContain('no-store');
  return answer.json();
}
async function person() {
  const page = await create(), account = await inDO(page.id, t => t.db.get<string>('owner_account', '')), raw = 'browser-' + crypto.randomUUID(), now = Date.now();
  await env.ACCOUNTS.prepare('INSERT INTO sessions(hash,account_id,created_at,expires_at) VALUES(?,?,?,?)').bind(await sha256Hex(raw), account, now, now + 3600_000).run();
  return { account, cookie: '__Host-tendriller=' + raw };
}
const ask = async (cookie: string | null, id: string, uri: string, more: Record<string, string | null> = {}, on?: Env) => {
  const query = new URLSearchParams({ response_type: 'code', client_id: id, redirect_uri: uri, resource: RESOURCE, code_challenge_method: 'S256', code_challenge: await challengeFor(VERIFIER), state: 'state' });
  for (const [key, value] of Object.entries(more)) value === null ? query.delete(key) : query.set(key, value);
  return call('/oauth/authorize?' + query, { headers: cookie ? { Cookie: cookie } : {} }, on);
};
const post = (path: string, input: Record<string, string>, headers: Record<string, string> = {}, on?: Env) =>
  call(path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(input) }, on);
async function allow(cookie: string, page: Response): Promise<{ html: string; to: URL }> {
  const html = await page.text();
  expect(page.status, html).toBe(200);
  const answer = await post('/oauth/authorize', { intent: /name="intent" value="([^"]+)"/u.exec(html)![1]!, decision: 'allow', access: 'picked' }, { Cookie: cookie, Origin: ISSUER });
  expect(answer.status, await answer.clone().text()).toBe(303);
  return { html, to: new URL(answer.headers.get('Location')!) };
}
const listed = async (token: string, on?: Env) => (await call('/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read', arguments: { command: 'tendril page list' } } }) }, on)).status;
interface Tokens { access_token: string; refresh_token: string }

describe('an assistant that registers itself', () => {
  it('is told where, and which ways to authenticate there are', async () => {
    const says = await (await call('/.well-known/oauth-authorization-server')).json() as Record<string, unknown>;
    expect(says.registration_endpoint).toBe(ISSUER + '/oauth/register');
    expect(says.token_endpoint_auth_methods_supported).toEqual(['none', 'client_secret_basic', 'client_secret_post']);
    expect(says.client_id_metadata_document_supported).toBe(true);
  });

  it('signs in as Gemini CLI does: the screen says the name is a claim, that it is an app on this computer, and when to cancel', async () => {
    const { cookie, account } = await person(), app = await registered(GEMINI), uri = GEMINI.redirect_uris[0]!;
    expect([app.client_name, app.client_secret, app.redirect_uris]).toEqual(['Gemini CLI MCP Client', undefined, GEMINI.redirect_uris]);
    const page = await ask(cookie, app.client_id, uri), { html, to } = await allow(cookie, page);
    expect(html).toContain('<h1>Connect an unverified app</h1>');
    expect(html).toContain('An app that calls itself “Gemini CLI MCP Client” is asking.');
    expect(html).toContain('<strong>an app on this computer</strong>');
    expect(html).toContain('Go on only if you just started connecting this app yourself.');
    expect(html).toContain('Which of your pages may “Gemini CLI MCP Client” use?');
    expect(page.headers.get('Content-Security-Policy')).toContain("form-action 'self' http://localhost:41234;");
    const code = { client_id: app.client_id, grant_type: 'authorization_code', resource: RESOURCE, redirect_uri: uri, code: to.searchParams.get('code')!, code_verifier: VERIFIER };
    expect((await post('/oauth/token', { ...code, code_verifier: 'w'.repeat(50) })).status).toBe(400);
    expect((await post('/oauth/token', { ...code, client_secret: 'x'.repeat(43) })).status).toBe(401);
    const tokens = await (await post('/oauth/token', code)).json() as Tokens;
    expect(await listed(tokens.access_token)).toBe(200);
    const renewed = await (await post('/oauth/token', { client_id: app.client_id, grant_type: 'refresh_token', resource: RESOURCE, refresh_token: tokens.refresh_token })).json() as Tokens;
    expect(await listed(renewed.access_token)).toBe(200);
    expect(await (await call('/oauth/connections', { headers: { Cookie: cookie } })).text()).toContain('Gemini CLI MCP Client (unverified app)');
    expect(await env.ACCOUNTS.prepare('SELECT client_name,client_callback FROM integration_oauth_grants WHERE account_id=?').bind(account).first()).toEqual({ client_name: GEMINI.client_name, client_callback: 'app' });
    // The operator turning registration off ends its sign-in
    expect(await listed(renewed.access_token, settings({ clientRegistration: false }))).toBe(401);
  });

  it('signs in as an older Cursor does, on its own link or on this computer', async () => {
    const { cookie } = await person(), app = await registered(CURSOR);
    expect(app.redirect_uris).toEqual(CURSOR.redirect_uris);
    const page = await ask(cookie, app.client_id, CURSOR.redirect_uris[0]!), { to } = await allow(cookie, page);
    expect(page.headers.get('Content-Security-Policy')).toContain("form-action 'self' cursor:;");
    expect(to.href).toMatch(/^cursor:\/\/anysphere\.cursor-mcp\/oauth\/callback\?code=/u);
    expect((await ask(cookie, app.client_id, CURSOR.redirect_uris[2]!)).status).toBe(200);
  });

  it('signs in with a secret and without naming the resource, as Copilot Studio does', async () => {
    const { cookie } = await person(), app = await registered(COPILOT), uri = COPILOT.redirect_uris[0]!;
    expect([app.client_secret!.length, app.client_secret_expires_at, app.token_endpoint_auth_method]).toEqual([43, 0, 'client_secret_post']);
    const { html, to } = await allow(cookie, await ask(cookie, app.client_id, uri, { resource: null }));
    expect(html).toContain('sends you back to, <strong>global.consent.azure-apim.net</strong>');
    const code = { client_id: app.client_id, grant_type: 'authorization_code', redirect_uri: uri, code: to.searchParams.get('code')!, code_verifier: VERIFIER };
    const wrongs: Record<string, string>[] = [{}, { client_secret: 'x'.repeat(43) }, { client_secret: '' }];
    for (const wrong of wrongs) expect((await post('/oauth/token', { ...code, ...wrong })).status).toBe(401);
    expect((await post('/oauth/token', { ...code, client_secret: app.client_secret!, resource: 'https://other.example.com/mcp' })).status).toBe(400);
    const tokens = await (await post('/oauth/token', { ...code, client_secret: app.client_secret! })).json() as Tokens;
    expect(await listed(tokens.access_token)).toBe(200);
    expect((await post('/oauth/token', { client_id: app.client_id, client_secret: app.client_secret!, grant_type: 'refresh_token', refresh_token: tokens.refresh_token })).status).toBe(200);
    expect(await (await call('/oauth/connections', { headers: { Cookie: cookie } })).text()).toContain('Copilot Studio (unverified, global.consent.azure-apim.net)');
    // A secret is kept only as a hash
    expect(JSON.stringify((await env.ACCOUNTS.prepare('SELECT * FROM integration_oauth_clients').all()).results)).not.toContain(app.client_secret);
  });

  it('may send its secret in the header, the default where it names no way', async () => {
    const { cookie } = await person(), uri = MISTRAL.redirect_uris[0]!;
    expect((await registered({ ...MISTRAL, token_endpoint_auth_method: undefined })).token_endpoint_auth_method).toBe('client_secret_basic');
    const app = await registered(MISTRAL), { to } = await allow(cookie, await ask(cookie, app.client_id, uri));
    const code = { grant_type: 'authorization_code', resource: RESOURCE, redirect_uri: uri, code: to.searchParams.get('code')!, code_verifier: VERIFIER };
    const basic = (secret: string) => ({ Authorization: 'Basic ' + btoa(`${app.client_id}:${secret}`) });
    expect((await post('/oauth/token', code, basic('x'.repeat(43)))).status).toBe(401);
    expect((await post('/oauth/token', { ...code, client_id: app.client_id, client_secret: app.client_secret! }, basic(app.client_secret!))).status).toBe(401);
    expect((await post('/oauth/token', code, basic(app.client_secret!))).status).toBe(200);
  });

  it('is sent back only to exactly what it registered, needs PKCE, and is redirected nowhere before the person agreed', async () => {
    const { cookie } = await person(), app = await registered(CURSOR);
    const refused = async (uri: string, more: Record<string, string | null> = {}, who: string | null = cookie) => {
      const answer = await ask(who, app.client_id, uri, more);
      expect(answer.headers.get('Location'), uri).toBeNull();
      expect(answer.status, uri).toBe(400);
    };
    for (const uri of ['http://localhost:8788/callback', 'http://127.0.0.1:8787/callback', 'http://localhost:8787/callback/', 'https://www.cursor.com/agents/mcp/oauth/callback?x=1', 'cursor://anysphere.cursor-mcp/oauth/other', 'https://evil.example/']) await refused(uri);
    const web = CURSOR.redirect_uris[1]!;
    const wrong: Record<string, string | null>[] = [{ code_challenge: null }, { code_challenge_method: 'plain' }, { response_type: 'token' }, { scope: 'everything' }, { resource: 'https://other.example.com/mcp' }];
    for (const more of wrong) {
      await refused(web, more);
      await refused(web, more, null);
    }
    expect((await ask(null, app.client_id, web)).headers.get('Location')).toMatch(/^\/auth\?/u);
    await env.ACCOUNTS.prepare('DELETE FROM integration_oauth_clients').run();
    const gone = await ask(cookie, app.client_id, web);
    expect([gone.status, (await gone.json() as { error: string }).error]).toEqual([400, 'invalid_client']);
  });

  it('cannot register what it may not use', async () => {
    const error = async (body: unknown) => { const answer = await register(body); return [answer.status, (await answer.json() as Registered).error]; };
    const uris = (...redirect_uris: unknown[]) => ({ ...GEMINI, redirect_uris });
    for (const uri of ['http://example.com/cb', 'https://tendriller.dev/cb', `https://abcdefabcdef.${env.PAGE_BASE_DOMAIN}/cb`, 'https://10.0.0.1/cb', 'https://printer.local/cb', 'https://u:p@example.com/cb', 'https://example.com/cb#x', 'https://*.example.com/cb',
      'javascript:alert(1)', 'data:text/html,x', 'myapp://callback', 'http://localhost.evil.example/cb', 'https://tendriller.dev./cb', 7]) expect(await error(uris(uri)), String(uri)).toEqual([400, 'invalid_redirect_uri']);
    expect(await error({ ...GEMINI, redirect_uris: undefined })).toEqual([400, 'invalid_redirect_uri']);
    expect(await error(uris(...Array.from({ length: 11 }, (_, n) => `https://example.com/${n}`)))).toEqual([400, 'invalid_redirect_uri']);
    for (const body of [{ ...GEMINI, token_endpoint_auth_method: 'private_key_jwt' }, { ...GEMINI, grant_types: ['client_credentials'] }, { ...GEMINI, response_types: ['token'] }, 'not json', '[]']) expect(await error(body)).toEqual([400, 'invalid_client_metadata']);
    expect((await register({ ...GEMINI, client_name: 'x'.repeat(20_000) })).status).toBe(413);
    // One bad callback among good ones is left out, and the answer says so
    expect((await registered(uris('myapp://callback', 'https://example.com/cb'))).redirect_uris).toEqual(['https://example.com/cb']);
  });

  it('cannot pass as a built-in assistant: its ID is the host’s, its name is marked, and its handle is another', async () => {
    const { cookie } = await person();
    const app = await registered({ client_id: 'chatgpt', client_name: '<b>Claude</b>\u202e\n verified', redirect_uris: ['https://evil.example/cb'], token_endpoint_auth_method: 'none' });
    expect(app.client_id).toMatch(/^reg_[A-Za-z0-9_-]{22}$/u);
    const html = await (await ask(cookie, app.client_id, 'https://evil.example/cb')).text();
    expect(html).toContain('calls itself “&lt;b&gt;Claude&lt;/b&gt; verified”');
    expect(html).toContain('<strong>evil.example</strong>');
    expect(html).not.toMatch(/<b>Claude|\u202e|Connect Claude/u);
    const config = { clients: [{ id: 'c', name: 'Claude' }] } as Parameters<typeof handleName>[0];
    expect(['Claude', 'C l a u d e', 'The real Claude', 'Cursor'].map(client_name => handleName(config, { client_id: app.client_id, client_name }))).toEqual(['assistant', 'assistant', 'assistant', 'Cursor']);
    expect(handleName(config, { client_id: 'c', client_name: null })).toBe('Claude');
  });

  it('may use any port on this computer where it registered none, as VS Code does', async () => {
    const { cookie } = await person(), app = await registered({ ...GEMINI, redirect_uris: ['http://127.0.0.1/', 'https://vscode.dev/redirect'] });
    expect((await ask(cookie, app.client_id, 'http://127.0.0.1:33418/')).status).toBe(200);
    expect((await ask(cookie, app.client_id, 'http://localhost:33418/')).status).toBe(400);
  });

  it('goes when nobody uses it, and makes room when there are too many', async () => {
    const { cookie } = await person(), now = Date.now();
    const kept = await registered(GEMINI), { to } = await allow(cookie, await ask(cookie, kept.client_id, GEMINI.redirect_uris[0]!));
    expect(to.searchParams.has('code')).toBe(true);
    const put = (id: string, created: number, used: number | null) => env.ACCOUNTS.prepare(`INSERT INTO integration_oauth_clients(id,name,redirect_uris,auth_method,created_at,used_at) VALUES(?,'x','[]','none',?,?)`).bind(id, created, used);
    await env.ACCOUNTS.batch([put('unused-old', now - 8 * DAY, null), put('unused-new', now - 6 * DAY, null), put('used-old', now - 200 * DAY, now - 91 * DAY), put('used-new', now - 200 * DAY, now - 89 * DAY),
      // Long unused, but somebody is still signed in with it
      env.ACCOUNTS.prepare('UPDATE integration_oauth_clients SET created_at=?,used_at=? WHERE id=?').bind(now - 200 * DAY, now - 100 * DAY, kept.client_id)]);
    const ids = async () => (await env.ACCOUNTS.prepare('SELECT id FROM integration_oauth_clients ORDER BY id').all<{ id: string }>()).results.map(row => row.id);
    await post('/oauth/token', { client_id: kept.client_id, grant_type: 'nothing', resource: RESOURCE });
    expect(await ids()).toEqual([kept.client_id, 'unused-new', 'used-new']);

    const fill = (created: number, prefix: string) => env.ACCOUNTS.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<?)
      INSERT INTO integration_oauth_clients(id,name,redirect_uris,auth_method,created_at) SELECT ?||i,'x','[]','none',?+i FROM n`).bind(UNUSED_MAX, prefix, created).run();
    await fill(now - DAY, 'full');
    const next = await registered(GEMINI);
    const left = await ids();
    expect(left).toContain(next.client_id);
    expect(left).toEqual(expect.arrayContaining([kept.client_id, 'used-new']));
    expect(left).not.toContain('unused-new');
    expect(await env.ACCOUNTS.prepare('SELECT COUNT(*) AS n FROM integration_oauth_clients WHERE used_at IS NULL').first('n')).toBe(UNUSED_MAX);
    // All of them only just made, as when somebody keeps it full: a real assistant still registers, the oldest goes
    await env.ACCOUNTS.prepare('UPDATE integration_oauth_clients SET created_at=? WHERE used_at IS NULL').bind(Date.now()).run();
    await env.ACCOUNTS.prepare('UPDATE integration_oauth_clients SET created_at=created_at-1000 WHERE id=?').bind(next.client_id).run();
    const late = await registered(GEMINI), then = await ids();
    expect(then).toContain(late.client_id);
    expect(then).toEqual(expect.arrayContaining([kept.client_id, 'used-new']));
    expect(then).not.toContain(next.client_id);
    expect(await env.ACCOUNTS.prepare('SELECT COUNT(*) AS n FROM integration_oauth_clients WHERE used_at IS NULL').first('n')).toBe(UNUSED_MAX);
  });

  it('stays out where the operator closed it', async () => {
    const offered = async (config: object) => {
      const on = settings(config), says = await (await call('/.well-known/oauth-authorization-server', {}, on)).json() as { registration_endpoint?: string };
      return [says.registration_endpoint !== undefined, (await register(GEMINI, on)).status];
    };
    expect(await offered({ clientRegistration: false })).toEqual([false, 404]);
    // Closed with open sign-in, unless asked for by itself
    expect(await offered({ openClients: false })).toEqual([false, 404]);
    expect(await offered({ openClients: false, clientRegistration: true })).toEqual([true, 201]);
    expect((await call('/.well-known/oauth-authorization-server', {}, settings({ clientRegistration: 'no' }))).status).toBe(503);
  });
});
