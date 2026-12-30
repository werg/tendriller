// Assistants nobody registered here: sign-in by a Client ID Metadata Document (server/src/accounts/oauth-open-clients.ts).
import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Env } from '../src/env';
import { challengeFor } from '../src/accounts/oauth-support';
import { sha256Hex } from '../src/ids';
import { route } from '../src/router';
import { create, inDO } from './helpers';

const ISSUER = 'https://tendriller.dev', RESOURCE = ISSUER + '/mcp', VERIFIER = 'v'.repeat(50);
const CURSOR = 'https://cursor.example.com/oauth/mcp-client.json', CALLBACK = 'http://localhost:8787/callback';
let signing: string;
beforeAll(async () => {
  const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  signing = JSON.stringify({ ...await crypto.subtle.exportKey('jwk', pair.privateKey) as JsonWebKey, kid: 'k', alg: 'RS256' });
});
const settings = (config: object = {}) => ({ ...env, OAUTH_SIGNING_JWK: signing, OAUTH_CONFIG_JSON: JSON.stringify({ resource: RESOURCE,
  clients: [{ id: 'chatgpt', name: 'ChatGPT', redirectUris: ['https://chatgpt.com/cb'], scopes: ['applications:read', 'applications:write', 'tendrils:create', 'tendrils:list'] }], ...config }) }) as Env;
const call = (path: string, init: RequestInit = {}, on = settings()) => {
  const request = new Request(ISSUER + path, init);
  request.headers.set('CF-Connecting-IP', `198.18.${Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`);
  return route(request, on);
};

/** What the web answers for each address, and the addresses that were asked. */
let web: Record<string, () => Response>, asked: string[];
const real = globalThis.fetch;
const serve = (document: unknown, init: ResponseInit = {}) => () => new Response(typeof document === 'string' ? document : JSON.stringify(document), { headers: { 'Content-Type': 'application/json' }, ...init });
const cursor = (more: object = {}) => ({ client_id: CURSOR, client_name: 'Cursor', redirect_uris: ['cursor://anysphere/callback', 'https://www.cursor.example.com/agents/callback', CALLBACK], token_endpoint_auth_method: 'none', ...more });
beforeEach(() => {
  web = { [CURSOR]: serve(cursor()) }; asked = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    asked.push(url);
    expect(init?.redirect).toBe('manual');
    return web[url]?.() ?? new Response('', { status: 404 });
  }) as typeof fetch;
});
afterEach(() => { globalThis.fetch = real; });

async function person() {
  const page = await create(), account = await inDO(page.id, t => t.db.get<string>('owner_account', '')), raw = 'browser-' + crypto.randomUUID(), now = Date.now();
  await env.ACCOUNTS.prepare('INSERT INTO sessions(hash,account_id,created_at,expires_at) VALUES(?,?,?,?)').bind(await sha256Hex(raw), account, now, now + 3600_000).run();
  return { account, cookie: '__Host-tendriller=' + raw };
}
const ask = async (cookie: string | null, { id = CURSOR, uri = CALLBACK, more = {}, on = settings() }: { id?: string; uri?: string; more?: Record<string, string>; on?: Env } = {}) =>
  call('/oauth/authorize?' + new URLSearchParams({ response_type: 'code', client_id: id, redirect_uri: uri, resource: RESOURCE, scope: 'applications:read tendrils:create tendrils:list',
    code_challenge_method: 'S256', code_challenge: await challengeFor(VERIFIER), state: 'state', ...more }), { headers: cookie ? { Cookie: cookie } : {} }, on);
const post = (path: string, input: Record<string, string>, cookie?: string, on?: Env) => call(path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(cookie ? { Cookie: cookie, Origin: ISSUER } : {}) }, body: new URLSearchParams(input) }, on);
const intentIn = (html: string) => /name="intent" value="([^"]+)"/u.exec(html)![1]!;
const exchange = (code: string, more: Record<string, string> = {}, on?: Env) => post('/oauth/token', { client_id: CURSOR, grant_type: 'authorization_code', resource: RESOURCE, redirect_uri: CALLBACK, code, code_verifier: VERIFIER, ...more }, undefined, on);
async function codeFor(cookie: string, options: Parameters<typeof ask>[1] = {}) {
  const page = await ask(cookie, options), html = await page.text();
  expect(page.status, html).toBe(200);
  const answer = await post('/oauth/authorize', { intent: intentIn(html), decision: 'allow', access: 'picked' }, cookie, options.on);
  expect(answer.status, await answer.clone().text()).toBe(303);
  return { html, page, to: new URL(answer.headers.get('Location')!) };
}

describe('an assistant nobody registered', () => {
  it('signs in with its published document: the screen shows its address, and its token works, renews and ends', async () => {
    const { cookie, account } = await person();
    const { html, page, to } = await codeFor(cookie);
    expect(html).toContain('<strong>cursor.example.com</strong> is asking. It calls itself “Cursor”');
    expect(html).toContain('has not verified who runs it');
    expect(html).toContain(CURSOR);
    expect(page.headers.get('Content-Security-Policy')).toContain("form-action 'self' http://localhost:8787;");
    expect(to.origin + to.pathname).toBe(CALLBACK);
    expect(to.searchParams.get('iss')).toBe(ISSUER);
    expect(asked).toEqual([CURSOR]);

    // Held to the callback, the client and the PKCE challenge the code was issued for
    const code = to.searchParams.get('code')!;
    expect((await exchange(code, { redirect_uri: 'http://localhost:9999/callback' })).status).toBe(400);
    expect((await exchange(code, { client_id: 'https://other.example.com/client.json' })).status).toBe(400);
    expect((await exchange(code, { code_verifier: 'w'.repeat(50) })).status).toBe(400);
    const issued = await (await exchange(code)).json() as { access_token: string; refresh_token: string };
    expect(issued.refresh_token).toEqual(expect.any(String));
    const listed = async (token: string, on?: Env) => (await call('/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'read', arguments: { command: 'tendril page list' } } }) }, on)).status;
    expect(await listed(issued.access_token)).toBe(200);
    const renewed = await (await post('/oauth/token', { client_id: CURSOR, grant_type: 'refresh_token', resource: RESOURCE, refresh_token: issued.refresh_token })).json() as { access_token: string };
    expect(await listed(renewed.access_token)).toBe(200);
    // No document is read again for a token
    expect(asked).toEqual([CURSOR]);

    // Told apart by address where the person sees their assistants
    expect(await (await call('/oauth/connections', { headers: { Cookie: cookie } })).text()).toContain('Cursor (cursor.example.com)');
    expect(await env.ACCOUNTS.prepare('SELECT client_id,client_name FROM integration_oauth_grants WHERE account_id=?').bind(account).first()).toEqual({ client_id: CURSOR, client_name: 'Cursor' });

    // The operator closing open sign-in ends the ones there are
    expect(await listed(renewed.access_token, settings({ openClients: false }))).toBe(401);
    expect((await post('/oauth/revoke', { client_id: CURSOR, token: renewed.access_token })).status).toBe(200);
    expect(await listed(renewed.access_token)).toBe(401);
  });

  it('is asked for nothing before the person has signed in', async () => {
    const answer = await ask(null);
    expect([answer.status, new URL(answer.headers.get('Location')!, ISSUER).pathname]).toEqual([303, '/auth']);
    expect(asked).toEqual([]);
  });

  it('returns only to a callback in its document: exactly, but for the port of a loopback address', async () => {
    const { cookie } = await person();
    const status = async (uri: string) => { const a = await ask(cookie, { uri }); expect(a.headers.get('Location')).toBeNull(); return a.status; };
    expect(await status('http://localhost:51234/callback')).toBe(200);
    expect(await status('https://www.cursor.example.com/agents/callback')).toBe(200);
    for (const uri of ['http://localhost:8787/other', 'http://127.0.0.1:8787/callback', 'https://localhost:8787/callback', 'http://localhost.evil.example/callback', 'https://www.cursor.example.com/agents/callback?x=1',
      'https://www.cursor.example.com:8443/agents/callback', 'https://evil.example/callback', 'cursor://anysphere/callback', 'javascript:alert(1)']) expect(await status(uri), uri).toBe(400);
  });

  it('is refused, with no redirect, when its document is missing, elsewhere, too large, or not its own', async () => {
    const { cookie } = await person();
    const refused = async (answer: () => Response) => {
      web[CURSOR] = answer;
      const got = await ask(cookie);
      expect(got.headers.get('Location')).toBeNull();
      expect([got.status, (await got.json() as { error: string }).error]).toEqual([400, 'invalid_client']);
    };
    await refused(() => new Response('', { status: 404 }));
    await refused(() => new Response('', { status: 302, headers: { Location: 'https://169.254.169.254/' } }));
    await refused(serve(cursor(), { headers: { 'Content-Type': 'text/html' } }));
    await refused(serve('not json'));
    await refused(serve(cursor({ client_id: 'https://other.example.com/client.json' })));
    await refused(serve(cursor({ client_name: 'x'.repeat(20_000) })));
    await refused(serve(cursor({ token_endpoint_auth_method: 'private_key_jwt' })));
    await refused(serve(cursor({ redirect_uris: 'https://evil.example' })));
    await refused(() => { throw Error('connection refused'); });
    // One that lists several ways to authenticate, "none" among them, is fine, as is a more specific JSON type
    web[CURSOR] = serve(cursor({ token_endpoint_auth_method: 'private_key_jwt', token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'] }), { headers: { 'Content-Type': 'application/cimd+json; charset=utf-8' } });
    expect((await ask(cookie)).status).toBe(200);
  });

  it('is never looked up at an address that is not a public site’s, or is this service’s own', async () => {
    const { cookie } = await person();
    for (const id of ['http://cursor.example.com/c.json', 'https://cursor.example.com/', 'https://cursor.example.com', 'https://cursor.example.com:8443/c.json', 'https://u:p@cursor.example.com/c.json',
      'https://cursor.example.com/a/../c.json', 'https://cursor.example.com/c.json#x', 'https://CURSOR.example.com/c.json', 'https://localhost/c.json', 'https://127.0.0.1/c.json', 'https://2130706433/c.json', 'https://[::1]/c.json',
      'https://169.254.169.254/c.json', 'https://metadata.google.internal/c.json', 'https://printer.local/c.json', 'https://intranet/c.json', 'https://tendriller.dev/c.json', 'https://tendriller.dev./c.json', 'https://cursor.example.com./c.json', `https://abcdefabcdef.${env.PAGE_BASE_DOMAIN}/c.json`,
      'nobody']) expect((await ask(cookie, { id })).status, id).toBe(400);
    expect(asked).toEqual([]);
  });

  it('cannot dress up its name', async () => {
    const { cookie } = await person();
    web[CURSOR] = serve(cursor({ client_name: '<b>Claude</b>\u202e\n verified ' + 'y'.repeat(200) }));
    const html = await (await ask(cookie)).text();
    expect(html).toContain('It calls itself “&lt;b&gt;Claude&lt;/b&gt; verified yyy');
    expect(html).not.toMatch(/<b>Claude|\u202e|y{61}/u);
    web[CURSOR] = serve(cursor({ client_name: undefined }));
    expect(await (await ask(cookie)).text()).toContain('It calls itself “cursor.example.com”');
  });

  it('stays out where the operator closed it; a registered one is as before', async () => {
    const { cookie } = await person(), closed = settings({ openClients: false });
    expect((await ask(cookie, { on: closed })).status).toBe(400);
    const says = async (on: Env) => (await (await call('/.well-known/oauth-authorization-server', {}, on)).json() as { client_id_metadata_document_supported: boolean }).client_id_metadata_document_supported;
    expect([await says(settings({ claudeClients: false })), await says(settings({ claudeClients: false, openClients: false }))]).toEqual([true, false]);
    expect(await (await ask(cookie, { id: 'chatgpt', uri: 'https://chatgpt.com/cb' })).text()).not.toContain('is asking');
    expect(asked).toEqual([]);
    expect((await call('/.well-known/oauth-authorization-server', {}, settings({ openClients: 'yes' }))).status).toBe(503);
  });
});
