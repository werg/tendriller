import { agentPipe } from '../../docs/tutorial/shared/helpers/agent-pipe.mjs';
import { beforeAll, expect, it, vi } from 'vitest';
import { evictDurableObject } from 'cloudflare:test';
import { env } from 'cloudflare:workers';
import type { Env } from '../src/env';
import { route } from '../src/router';
import { CORE_RELEASE } from '../../contract/index.mjs';
import { base64url, challengeFor, oauthConfig, signAccessToken } from '../src/accounts/oauth-support';
import { sha256Hex } from '../src/ids';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import {
  createSigningIdentity, defineApplication, defineCommand, defineQuery, exportSigningIdentity, hexToBytes,
} from '@chronolog/peer-session';
import { MemoryBytesStore as LogMemoryStore, QuickJsSandbox, createBuiltinRuntime, sqliteProvider } from '@chronolog/peer-session/log-service';
import { openLogPage } from '../../session/log-page.mjs';
import { pageOwnerExtensions } from '../../session/log-admission.mjs';
import { branchExtensions } from '../../session/publication.mjs';
import { createSourceRepo } from '../../contract/source.mjs';
import { authorityRecord } from '../../contract/authority.mjs';
import { sealHostedKeys } from '../src/mcp-crypto';
import { PUBLICATION_WATCH_PROTOCOL } from '../src/publication-watch';
import { createPremiumGrant } from '../src/billing/premium-grants';
import { currentUsagePeriod } from '../src/billing/plans';
import { advance, create, inDO, ownerHeaders } from './helpers';
import { clearIsolateCaches } from '../src/isolate-cache';
import { checkOwnerWrites, retryAfterMs, routineWakeCheckState } from '../src/routine-wake';

const ISSUER = 'https://tendriller.dev', RESOURCE = ISSUER + '/mcp';
const REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect';
let privateJwk: JsonWebKey, publicJwk: JsonWebKey;
beforeAll(async () => {
  const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey) as JsonWebKey;
  publicJwk = await crypto.subtle.exportKey('jwk', pair.publicKey) as JsonWebKey;
});
function configured(overrides: Partial<Env> = {}): Env {
  return {
    ...env,
    OAUTH_CONFIG_JSON: JSON.stringify({
      resource: RESOURCE,
      clients: [
        {
          id: 'chatgpt',
          name: 'ChatGPT',
          redirectUris: [REDIRECT],
          scopes: ['tendrils:create', 'tendrils:list', 'applications:read', 'applications:write'],
          allowRefresh: true,
        },
      ],
    }),
    OAUTH_SIGNING_JWK: JSON.stringify({ ...privateJwk, kid: 'signing-1', alg: 'RS256' }),
    ...overrides,
  };
}
function request(path: string, settings: Env = configured(), init: RequestInit = {}) {
  const headers = new Headers(init.headers), bytes = crypto.getRandomValues(new Uint8Array(2));
  if (!headers.has('CF-Connecting-IP')) headers.set('CF-Connecting-IP', `198.18.${bytes[0]}.${bytes[1]}`);
  const target = /^https?:\/\//u.test(path) ? path : ISSUER + path;
  return route(new Request(target, { ...init, headers }), settings);
}

async function hostFixture(applicationId?: string) {
  const page = await create(applicationId ? { application: { id: applicationId } } : {}), subject = await inDO(page.id, t => t.db.get<string>('owner_account', ''));
  const raw = 'browser-' + crypto.randomUUID(), now = Date.now();
  await env.ACCOUNTS.prepare('INSERT INTO sessions(hash,account_id,created_at,expires_at) VALUES(?,?,?,?)')
    .bind(await sha256Hex(raw), subject, now, now + 3600000).run();
  const settings = configured();
  return { page, subject, settings, raw, cookie: '__Host-tendriller=' + raw };
}
function jsonPost(path: string, input: unknown, settings: Env, secret: string) {
  return request(path, settings, { method: 'POST', headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' }, body: JSON.stringify(input) });
}
function formPost(path: string, input: Record<string, string>, settings: Env, cookie: string, origin = ISSUER) {
  return request(path, settings, { method: 'POST', headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(input) });
}
function serviceForm(path: string, input: Record<string, string>, settings: Env, authorization?: string) {
  return request(path, settings, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(authorization ? { Authorization: authorization } : {}) },
    body: new URLSearchParams(input),
  });
}
/**
 * The page owner opens the page log (as their browser's Worker does, stating the app's
 * definition), then connects a hosted MCP grant: a fresh identity whose signing seed is sealed to
 * the grant's ML-KEM-768 key, as `connectHostedMcpGrant` makes it.
 */
async function hostedOnLog(f: Awaited<ReturnType<typeof hostFixture>>, issued: { grantId: string }, options: {
  imports: Record<string, string>; topics: Record<string, { module: string; initialState?: unknown }>; definition: unknown; privateLog?: boolean;
  handle?: string; capabilities?: Record<string, unknown>;
}) {
  const pageOwner = ownerHeaders(f.page.page_url);
  const ownerFetch = (input: RequestInfo | URL, init: RequestInit = {}) =>
    request(String(input instanceof Request ? input.url : input), f.settings, { ...init, headers: { ...pageOwner, ...Object.fromEntries(new Headers(init.headers)) } });
  const builtins = createBuiltinRuntime({ providers: [sqliteProvider({ module: sqliteCasWasm })] });
  const owner = await openLogPage({
    base: f.page.page_url,
    store: new LogMemoryStore(),
    imports: options.imports,
    topics: options.topics,
    definition: options.definition,
    privateLog: options.privateLog ?? true,
    sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm, builtins }),
    builtins,
    fetch: ownerFetch,
    syncIntervalMs: 0,
  });
  const grants = await (await request(f.page.page_url + '_tendril/mcp/grants', f.settings, { headers: pageOwner })).json() as {
    grants: Array<{ id: string; wrap_public_key: string }>;
  };
  const wrapKey = grants.grants.find(g => g.id === issued.grantId)!.wrap_public_key;
  const identity = await exportSigningIdentity(await createSigningIdentity());
  const sealed = await sealHostedKeys(wrapKey, { signingSeedHex: identity.privateKey, signingPublicKey: identity.publicKey },
    `${f.page.id}:${f.page.application.id}:${issued.grantId}`);
  const connected = await request(f.page.page_url + '_tendril/mcp/connect', f.settings, {
    method: 'POST', headers: { ...pageOwner, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      grantId: issued.grantId, handle: options.handle ?? 'chatgpt', publicKey: identity.publicKey, wrappedKeysBase64: base64url(sealed),
      ...(options.capabilities ? { capabilities: options.capabilities } : {}),
    }),
  });
  expect(connected.status, await connected.clone().text()).toBe(201);
  await connected.json();
  return {
    owner,
    publicKey: identity.publicKey,
    pageOwner,
    /** The owner's device catches up: gives the hosted account its role and seals it the page key. */
    async keyHosted() { await owner.app.sync(); await owner.refreshRoles(); await owner.app.sync(); },
    close: () => owner.app.close(),
  };
}
function decodePart(value: string) { return JSON.parse(atob(value.replace(/-/g, '+').replace(/_/g, '/'))); }
async function authorization(f: Awaited<ReturnType<typeof hostFixture>>, overrides: Record<string, string> = {}, decision = 'allow') {
  const verifier = 'verifier-' + 'v'.repeat(43), state = 'state-' + crypto.randomUUID();
  const params = new URLSearchParams({
    response_type: 'code', client_id: 'chatgpt', redirect_uri: REDIRECT, resource: RESOURCE,
    scope: 'tendrils:create tendrils:list applications:read applications:write',
    code_challenge_method: 'S256', code_challenge: await challengeFor(verifier), state, ...overrides,
  });
  const response = await request('/oauth/authorize?' + params, f.settings, { headers: { Cookie: f.cookie } });
  expect(response.status).toBe(200);
  const html = await response.text(), token = /name="intent" value="([^"]+)"/u.exec(html)![1];
  expect(html).toContain('Allow access'); expect(html).toContain('Individual apps keep their own permissions');
  const result = await formPost('/oauth/authorize', { intent: token, decision }, f.settings, f.cookie);
  expect(result.status,await result.clone().text()).toBe(303);
  const location = new URL(result.headers.get('Location')!);
  expect(location.searchParams.get('iss')).toBe(ISSUER); expect(location.searchParams.get('state')).toBe(state);
  return { code: location.searchParams.get('code'), error: location.searchParams.get('error'), verifier, token };
}
async function tokens(f: Awaited<ReturnType<typeof hostFixture>>, scopeOverrides?: string) {
  const approved = await authorization(f, scopeOverrides ? { scope: scopeOverrides } : {});
  const response = await serviceForm('/oauth/token', {
    client_id: 'chatgpt', grant_type: 'authorization_code', resource: RESOURCE,
    redirect_uri: REDIRECT, code: approved.code!, code_verifier: approved.verifier,
  }, f.settings);
  expect(response.status).toBe(200);
  const result = await response.json() as { access_token: string; refresh_token: string; expires_in: number; scope: string };
  return { ...result, approved, grantId: decodePart(result.access_token.split('.')[1]).sid as string };
}
async function accessActive(token: string, settings: Env) {
  const response = await jsonPost('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, settings, token);
  return response.status === 200;
}
async function mcpCall(settings: Env, token: string, name: string, args: Record<string, unknown> = {}) {
  const response = await jsonPost('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, settings, token);
  const body = await response.json() as any;
  return { response, body, result: body?.result, value: body?.result?.structuredContent };
}


it('an operator configuration that still lists a retired scope keeps OAuth working without that scope', async () => {
  const settings = configured({
    OAUTH_CONFIG_JSON: JSON.stringify({
      resource: RESOURCE,
      clients: [{ id: 'chatgpt', name: 'ChatGPT', redirectUris: [REDIRECT], scopes: ['tendrils:list', 'events:subscribe'], allowRefresh: true }],
    }),
  });
  const response = await request('/.well-known/oauth-protected-resource/mcp', settings);
  expect(response.status).toBe(200);
  expect((await response.json() as { scopes_supported: string[] }).scopes_supported).toEqual(['tendrils:list']);
});

it('first-party OAuth stays disabled until explicitly configured and remains on the service origin', async () => {
  expect((await request('/.well-known/oauth-authorization-server', { ...env, OAUTH_CONFIG_JSON: undefined })).status).toBe(404);
  expect((await route(new Request('https://other.example/.well-known/oauth-authorization-server'), configured())).status).toBe(404);
  expect((await request('/.well-known/oauth-authorization-server', configured({ OAUTH_SIGNING_JWK: undefined }))).status).toBe(503);
});

it('challenges an empty OAuth setup probe and serves the public resource-template catalog', async () => {
  const settings = configured({
    OAUTH_CONFIG_JSON: JSON.stringify({
      resource: ISSUER + '/mcp',
      clients: [{ id: 'chatgpt', name: 'ChatGPT', redirectUris: [REDIRECT], scopes: ['applications:read'] }],
    }),
  });
  const probe = await request('/mcp', settings, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' } });
  expect(probe.status).toBe(401);
  expect(probe.headers.get('WWW-Authenticate')).toContain(ISSUER + '/.well-known/oauth-protected-resource/mcp');
  const resource = await (await request('/.well-known/oauth-protected-resource/mcp', settings)).json() as { scopes_supported: string[] };
  expect(resource.scopes_supported).toEqual(['applications:read']);
  const authorizationResp = await request('/oauth/authorize?' + new URLSearchParams({
    client_id: 'chatgpt', redirect_uri: REDIRECT, state: 'chatgpt-discovery', resource: ISSUER + '/mcp',
    response_type: 'code', scope: resource.scopes_supported.join(' '),
    code_challenge_method: 'S256', code_challenge: await challengeFor('s'.repeat(43)),
  }), settings);
  expect(authorizationResp.status).toBe(303);
  expect(new URL(authorizationResp.headers.get('Location')!, ISSUER).pathname).toBe('/auth');
  const templates = await request('/mcp', settings, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'resources/templates/list' }),
  });
  expect(templates.status).toBe(200);
  expect(await templates.json()).toMatchObject({ result: { resourceTemplates: [] } });
});

it('provides a complete public MCP onboarding route without browsing or account access, including staging', async () => {
  const origin = 'https://staging.tendriller.dev';
  const settings = configured({
    PUBLIC_BASE: origin, SERVICE_ENVIRONMENT: 'Staging QA', SERVICE_SOURCE_COMMIT: 'c'.repeat(40), SERVICE_COMPOSITION_ID: 'd'.repeat(64),
    OAUTH_CONFIG_JSON: JSON.stringify({
      resource: origin + '/mcp',
      clients: [{ id: 'chatgpt', name: 'ChatGPT', redirectUris: [REDIRECT], scopes: ['applications:read'] }],
    }),
  });
  const call = async (method: string, params: object = {}) => {
    const response = await route(new Request(origin + '/mcp', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }), settings);
    return { response, body: await response.json() as Record<string, any> };
  };
  const before = await env.ACCOUNTS.prepare('SELECT COUNT(*) AS count FROM tendrils').first();
  const initialized = await call('initialize', { protocolVersion: '2025-11-25' });
  expect(initialized.body.result.instructions).toContain('tendril_guide');
  expect(initialized.body.result.instructions).toContain(origin);
  expect(initialized.body.result.instructions).toContain(origin + '/docs/MCP_AGENT_GUIDE.md');
  expect(initialized.body.result.serverInfo.version).toBe(CORE_RELEASE);
  expect(initialized.body.result._meta['tendriller/service']).toMatchObject({
    serviceOrigin: origin,
    environment: { id: origin, label: 'Staging QA', kind: 'deployment' },
    build: { coreRelease: CORE_RELEASE, sourceCommit: 'c'.repeat(40), compositionId: 'd'.repeat(64), runtimeId: expect.stringMatching(/^[a-f0-9]{64}$/) },
  });
  expect((await call('server/discover')).body.result._meta['tendriller/service']).toEqual(initialized.body.result._meta['tendriller/service']);
  const catalog = await call('tools/list');
  const guideTool = catalog.body.result.tools.find((item: any) => item.name === 'tendril_guide');
  expect(guideTool.securitySchemes).toEqual([{ type: 'noauth' }]);
  expect(guideTool.inputSchema.properties.topic.enum).toContain('build');
  expect(guideTool.inputSchema.properties.topic.enum).toContain('conversation');
  const readGuide = async (args: object = {}) => {
    const reply = await call('tools/call', { name: 'tendril_guide', arguments: args });
    expect(reply.response.status).toBe(200);
    expect(reply.body.result.isError).not.toBe(true);
    return reply.body.result.structuredContent;
  };
  const start = await readGuide();
  expect(start.topic).toBe('start');
  expect(start.serviceOrigin).toBe(origin);
  expect(start.environment.id).toBe(origin);
  expect(start.build).toEqual(initialized.body.result._meta['tendriller/service'].build);
  expect(start.setup).toMatchObject({
    startHere: origin + '/docs/MCP_AGENT_GUIDE.md', originPolicy: 'same-origin-only',
    guideUnavailableAction: expect.stringContaining(origin + '/.well-known/tendriller.json'),
  });
  expect(start.readiness).toMatchObject({ serviceOrigin: origin, mode: 'open', creation: { available: true } });
  expect(start.setup.readinessUrl).toBe(origin + '/api/readiness');
  expect(start.setup).toMatchObject({ conversationGuide: origin + '/docs/CONVERSATION_DELIVERY.md',
    conversationWake: 'not-established', conversationNextAction: expect.stringContaining('same existing thread') });
  expect(start.text).toContain('Node 22.15+');
  expect(start.text).toContain('register_agent');
  expect(start.text).toContain('tendril workspace adopt');
  expect(start.text).not.toContain('prepare_tendril_setup');
  expect(start.text).not.toContain('https://tendriller.dev');
  expect(start.onboarding.interfaces.create_page.url).toBe(origin + '/api/agent/pages');
  const build = await readGuide({ topic: 'build' });
  expect(build.text).toContain('npm run page:new');
  expect(build.text).toContain(origin + '/downloads/tendriller-first-app.tgz');
  await env.ACCOUNTS.prepare("UPDATE service_state SET mode='creation_paused' WHERE id=1").run();
  clearIsolateCaches();
  try {
    const paused = await readGuide({ topic: 'build' });
    expect(paused.readiness).toMatchObject({ mode: 'creation_paused', creation: { available: false }, writes: { available: true } });
    expect(paused.text).toMatch(/^New application setup is blocked:/);
    expect(paused.text.indexOf('Stop new-app setup before downloading')).toBeLessThan(paused.text.indexOf('npm install'));
    expect(paused.text).not.toContain('https://tendriller.dev');
  } finally { await env.ACCOUNTS.prepare("UPDATE service_state SET mode='open' WHERE id=1").run(); clearIsolateCaches(); }
  for (const topic of ['capabilities', 'connect', 'delivery', 'conversation', 'troubleshooting']) {
    const guide = await readGuide({ topic });
    expect(guide.url).toBe(origin + '/docs/' + ({ capabilities: 'CAPABILITIES', connect: 'CLOUDFLARE_ASSISTANT', delivery: 'AGENT_DELIVERY', conversation: 'CONVERSATION_DELIVERY', troubleshooting: 'TROUBLESHOOTING' } as Record<string, string>)[topic] + '.md');
    expect(guide.text.length).toBeGreaterThan(100);
  }
  const resources = await call('resources/list');
  expect(resources.body.result.resources).toContainEqual(expect.objectContaining({ uri: start.url, mimeType: 'text/markdown' }));
  expect((await call('resources/read', { uri: start.url })).body.result.contents[0].text).toBe(start.text);
  const invalid = await call('tools/call', { name: 'tendril_guide', arguments: { topic: 'https://untrusted.example/' } });
  expect(invalid.body.result).toMatchObject({ isError: true, structuredContent: { code: 'invalid_guide_topic' } });
  const absentGuide = await route(new Request(origin + '/mcp', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'tendril_guide' } }),
  }), { ...settings, ASSETS: { fetch: async () => new Response('Missing', { status: 404 }) } as unknown as Fetcher });
  const absent = (await absentGuide.json() as any).result;
  expect(absent).toMatchObject({
    isError: true,
    structuredContent: { code: 'guide_unavailable', message: expect.stringContaining(origin + '/.well-known/tendriller.json') },
  });
  expect(absent.structuredContent.message).not.toContain('https://tendriller.dev');
  expect((await call('tools/call', { name: 'list_tendrils', arguments: {} })).response.status).toBe(401);
  expect(await env.ACCOUNTS.prepare('SELECT COUNT(*) AS count FROM tendrils').first()).toEqual(before);
});

it('enabled OAuth names its missing account schema while the ordinary host still works with OAuth disabled', async () => {
  const settings = configured();
  await env.ACCOUNTS.prepare('ALTER TABLE integration_oauth_access RENAME TO temporarily_absent_oauth_access').run();
  try {
    const metadata = await request('/.well-known/oauth-authorization-server', settings);
    expect(metadata.status).toBe(503); expect((await metadata.json() as { error_description: string }).error_description).toContain('0001_accounts.sql');
    const disabled = { ...settings, OAUTH_CONFIG_JSON: undefined };
    expect((await request('/.well-known/oauth-authorization-server', disabled)).status).toBe(404);
    expect((await request('/api/service', disabled)).status).toBe(200);
  } finally {
    await env.ACCOUNTS.prepare('ALTER TABLE temporarily_absent_oauth_access RENAME TO integration_oauth_access').run();
  }
});

it('discovery binds the exact resource issuer, PKCE and preconfigured client authentication', async () => {
  const response = await request('/.well-known/oauth-authorization-server');
  expect(response.status).toBe(200);
  const value = await response.json() as Record<string, unknown>;
  expect(value).toMatchObject({
    issuer: ISSUER, authorization_endpoint: ISSUER + '/oauth/authorize', token_endpoint: ISSUER + '/oauth/token',
    code_challenge_methods_supported: ['S256'], response_types_supported: ['code'], token_endpoint_auth_methods_supported: ['none'],
    authorization_response_iss_parameter_supported: true, client_id_metadata_document_supported: false,
  });
  expect(value.registration_endpoint).toBeUndefined();
  expect(value.grant_types_supported).toEqual(['authorization_code', 'refresh_token']);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
});

it('JWKS contains only public keys and real JWT signatures validate against the published key', async () => {
  const settings = configured(), config = await oauthConfig(settings);
  const response = await request('/oauth/jwks', settings), text = await response.text();
  expect(text).not.toContain('"d"'); expect(text).not.toContain(privateJwk.d);
  const value = JSON.parse(text);
  expect(value.keys).toEqual([{ kty: 'RSA', n: publicJwk.n, e: publicJwk.e, alg: 'RS256', kid: 'signing-1', use: 'sig', key_ops: ['verify'] }]);
  const token = await signAccessToken(config!, { iss: ISSUER, aud: RESOURCE, sub: 'owner', exp: Math.floor(Date.now() / 1000) + 300 });
  const [header, payload, signature] = token.split('.');
  const key = await crypto.subtle.importKey('jwk', value.keys[0], { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const bytes = Uint8Array.from(atob(signature.replace(/-/g, '+').replace(/_/g, '/')), char => char.charCodeAt(0));
  expect(await crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, key, bytes, new TextEncoder().encode(header + '.' + payload))).toBe(true);
  expect(JSON.parse(atob(header))).toEqual({ typ: 'at+jwt', alg: 'RS256', kid: 'signing-1' });
});

it.each(['wildcard redirect', 'unsupported scope', 'duplicate client', 'private old key', 'short lifetime'])(
  'invalid OAuth configuration fails closed without exposing secrets: %s', async reason => {
    const settings = configured(), value = JSON.parse(settings.OAUTH_CONFIG_JSON!);
    if (reason === 'wildcard redirect') value.clients[0].redirectUris = ['http://client.example/callback'];
    if (reason === 'unsupported scope') value.clients[0].scopes = ['admin:*'];
    if (reason === 'duplicate client') value.clients.push(value.clients[0]);
    if (reason === 'private old key') settings.OAUTH_PUBLIC_JWKS = JSON.stringify({ keys: [{ ...privateJwk, kid: 'old', alg: 'RS256' }] });
    if (reason === 'short lifetime') value.accessTokenTtlSeconds = 0;
    settings.OAUTH_CONFIG_JSON = JSON.stringify(value);
    const response = await request('/oauth/jwks', settings);
    expect(response.status).toBe(503);
    const body = await response.text(); expect(body).not.toContain(privateJwk.d); expect(body).not.toContain('admin:*');
  });

it('authorization code flow issues an ML-KEM-768 wrap key in tokens only and clears transient code key at redemption', async () => {
  const f = await hostFixture(), issued = await tokens(f), [header, payload, signature] = issued.access_token.split('.');
  const claims = decodePart(payload);
  expect(decodePart(header)).toEqual({ typ: 'at+jwt', alg: 'RS256', kid: 'signing-1' });
  expect(claims).toMatchObject({ iss: ISSUER, sub: f.subject, aud: RESOURCE, client_id: 'chatgpt', sid: issued.grantId });
  expect(typeof claims.wk).toBe('string');
  expect(claims.wk.length).toBeGreaterThan(20);
  expect(issued.refresh_token).toMatch(/^rt_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u);
  expect(claims.exp - claims.iat).toBe(300); expect(issued.expires_in).toBeGreaterThan(0); expect(issued.expires_in).toBeLessThanOrEqual(300);
  const key = await crypto.subtle.importKey('jwk', publicJwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const bytes = Uint8Array.from(atob(signature.replace(/-/g, '+').replace(/_/g, '/')), character => character.charCodeAt(0));
  expect(await crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, key, bytes, new TextEncoder().encode(header + '.' + payload))).toBe(true);
  expect(await accessActive(issued.access_token, f.settings)).toBe(true);
  const grantRow = await env.ACCOUNTS.prepare('SELECT wrap_public_key FROM integration_oauth_grants WHERE id=?').bind(issued.grantId).first<{ wrap_public_key: string }>();
  expect(grantRow?.wrap_public_key).toMatch(/^[a-f0-9]{2368}$/u);
  const codeRow = await env.ACCOUNTS.prepare('SELECT sealed_wrap_key, used_at FROM integration_oauth_codes WHERE grant_id=?').bind(issued.grantId).first<{ sealed_wrap_key: string | null; used_at: number | null }>();
  expect(codeRow?.used_at).toBeGreaterThan(0);
  expect(codeRow?.sealed_wrap_key).toBeNull();
  const rows = await env.ACCOUNTS.prepare('SELECT hash FROM integration_oauth_access WHERE grant_id=?').bind(issued.grantId).all();
  expect(JSON.stringify(rows.results)).not.toContain(issued.access_token);
  expect(rows.results[0]).toMatchObject({ hash: await sha256Hex(issued.access_token) });
});

it('authorization rejects unregistered redirects, duplicate parameters, missing S256 and excessive scopes', async () => {
  const f = await hostFixture(), base = {
    response_type: 'code', client_id: 'chatgpt', redirect_uri: REDIRECT, resource: RESOURCE,
    scope: 'applications:read', code_challenge_method: 'S256', code_challenge: await challengeFor('v'.repeat(43)), state: 'same-state',
  };
  const anonymous = await request('/oauth/authorize?' + new URLSearchParams(base), f.settings);
  expect(anonymous.status).toBe(303); expect(anonymous.headers.get('Location')).toMatch(/^\/auth\?return_to=/u);
  const unregistered = await request('/oauth/authorize?' + new URLSearchParams({ ...base, redirect_uri: 'https://attacker.example/callback' }), f.settings);
  expect(unregistered.status).toBe(400); expect(unregistered.headers.has('Location')).toBe(false);
  const duplicate = await request('/oauth/authorize?' + new URLSearchParams(base) + '&client_id=chatgpt', f.settings);
  expect(duplicate.status).toBe(400); expect(duplicate.headers.has('Location')).toBe(false);
  for (const [override, error] of [
    [{ code_challenge_method: 'plain' }, 'invalid_request'], [{ scope: 'pages:publish' }, 'invalid_scope'],
    [{ resource: 'https://other.example/mcp' }, 'invalid_target'], [{ response_type: 'token' }, 'unsupported_response_type'],
  ] as const) {
    const response = await request('/oauth/authorize?' + new URLSearchParams({ ...base, ...override }), f.settings);
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('Location')!);
    expect(location.searchParams.get('error')).toBe(error); expect(location.searchParams.get('iss')).toBe(ISSUER);
    expect(location.searchParams.get('state')).toBe('same-state'); expect(location.searchParams.has('code')).toBe(false);
  }
  const denied = await authorization(f, {}, 'deny'); expect(denied.error).toBe('access_denied'); expect(denied.code).toBeNull();
});

it('code redemption binds PKCE, redirect and resource; reusing an exchanged code revokes its tokens', async () => {
  const f = await hostFixture(), approved = await authorization(f);
  const input = { grant_type: 'authorization_code', client_id: 'chatgpt', resource: RESOURCE, redirect_uri: REDIRECT, code: approved.code!, code_verifier: approved.verifier };
  for (const change of [{ resource: 'https://other.example/mcp' }, { redirect_uri: 'https://attacker.example/cb' }, { code_verifier: 'wrong'.repeat(12) }])
    expect((await serviceForm('/oauth/token', { ...input, ...change }, f.settings)).status).toBe(400);
  const valid = await serviceForm('/oauth/token', input, f.settings); expect(valid.status).toBe(200);
  const issued = await valid.json() as { access_token: string };
  expect(await accessActive(issued.access_token, f.settings)).toBe(true);
  expect((await serviceForm('/oauth/token', { ...input, code_verifier: 'wrong'.repeat(12) }, f.settings)).status).toBe(400);
  expect(await accessActive(issued.access_token, f.settings)).toBe(true);
  expect((await serviceForm('/oauth/token', input, f.settings)).status).toBe(400);
  expect(await accessActive(issued.access_token, f.settings)).toBe(false);
});

it('refresh rotates one-use tokens preserving wrap key, permits narrower scopes and revokes the entire grant on replay', async () => {
  const f = await hostFixture(), issued = await tokens(f);
  const input = { grant_type: 'refresh_token', client_id: 'chatgpt', resource: RESOURCE, refresh_token: issued.refresh_token };
  expect((await serviceForm('/oauth/token', { ...input, scope: 'pages:publish' }, f.settings)).status).toBe(400);
  const refreshed = await serviceForm('/oauth/token', { ...input, scope: 'applications:read' }, f.settings); expect(refreshed.status).toBe(200);
  const renewed = await refreshed.json() as { access_token: string; refresh_token: string; scope: string };
  expect(renewed.refresh_token).not.toBe(issued.refresh_token); expect(renewed.access_token).not.toBe(issued.access_token);
  expect(renewed.scope).toBe('applications:read'); expect(await accessActive(renewed.access_token, f.settings)).toBe(true);
  expect(decodePart(renewed.access_token.split('.')[1]).wk).toBeTruthy();
  expect((await serviceForm('/oauth/token', input, f.settings)).status).toBe(400);
  expect(await accessActive(issued.access_token, f.settings)).toBe(false);
  expect(await accessActive(renewed.access_token, f.settings)).toBe(false);
  expect((await serviceForm('/oauth/token', { ...input, refresh_token: renewed.refresh_token }, f.settings)).status).toBe(400);
});

it('concurrent refresh claims cannot create two usable replacements', async () => {
  const f = await hostFixture(), issued = await tokens(f), input = { grant_type: 'refresh_token', client_id: 'chatgpt', resource: RESOURCE, refresh_token: issued.refresh_token };
  const results = await Promise.all([serviceForm('/oauth/token', input, f.settings), serviceForm('/oauth/token', input, f.settings)]);
  expect(results.filter(response => response.status === 200).length).toBeLessThanOrEqual(1);
  expect(results.some(response => response.status === 400)).toBe(true);
  for (const response of results) if (response.status === 200) {
    const value = await response.json() as { access_token: string };
    expect(await accessActive(value.access_token, f.settings)).toBe(false);
  }
  expect(await accessActive(issued.access_token, f.settings)).toBe(false);
});

it('token revocation is idempotent and exact; another active grant does not restore it', async () => {
  const f = await hostFixture(), first = await tokens(f), second = await tokens(f);
  const input = { client_id: 'chatgpt', token: first.refresh_token, token_type_hint: 'refresh_token' };
  expect((await serviceForm('/oauth/revoke', input, f.settings)).status).toBe(200);
  expect((await serviceForm('/oauth/revoke', input, f.settings)).status).toBe(200);
  expect(await accessActive(first.access_token, f.settings)).toBe(false);
  expect(await accessActive(second.access_token, f.settings)).toBe(true);
  await env.ACCOUNTS.prepare('UPDATE accounts SET deleting_at=? WHERE id=?').bind(Date.now(), f.subject).run();
  expect(await accessActive(second.access_token, f.settings)).toBe(false);
  expect((await serviceForm('/oauth/token', { grant_type: 'refresh_token', client_id: 'chatgpt', resource: RESOURCE, refresh_token: second.refresh_token }, f.settings)).status).toBe(400);
});

it('confidential clients require their registered Basic secret as well as PKCE', async () => {
  const f = await hostFixture(), secret = 'client-private-' + 's'.repeat(43), value = JSON.parse(f.settings.OAUTH_CONFIG_JSON!);
  Object.assign(value.clients[0], { tokenEndpointAuthMethod: 'client_secret_basic', clientSecretSha256: await sha256Hex(secret) });
  f.settings.OAUTH_CONFIG_JSON = JSON.stringify(value);
  const approved = await authorization(f), input = {
    grant_type: 'authorization_code', client_id: 'chatgpt', resource: RESOURCE,
    redirect_uri: REDIRECT, code: approved.code!, code_verifier: approved.verifier,
  };
  expect((await serviceForm('/oauth/token', input, f.settings)).status).toBe(401);
  expect((await serviceForm('/oauth/token', { ...input, client_secret: secret }, f.settings)).status).toBe(401);
  expect((await serviceForm('/oauth/token', input, f.settings, 'Basic ' + btoa('chatgpt:wrong'))).status).toBe(401);
  expect((await serviceForm('/oauth/token', input, f.settings, 'Basic ' + btoa('chatgpt:' + encodeURIComponent(secret)))).status).toBe(200);
});

it('browser grant management revokes only the authenticated account and requires its current form', async () => {
  const f = await hostFixture(), other = await hostFixture(), issued = await tokens(f), foreign = await tokens(other);
  const page = await request('/oauth/connections', f.settings, { headers: { Cookie: f.cookie } });
  const html = await page.text(), token = /name="intent" value="([^"]+)"/u.exec(html)![1];
  expect(html).toContain(issued.grantId); expect(html).not.toContain(foreign.grantId);
  expect((await formPost('/oauth/connections', { intent: token, grant_id: issued.grantId }, f.settings, f.cookie, 'https://attacker.example')).status).toBe(403);
  expect((await formPost('/oauth/connections', { intent: token, grant_id: foreign.grantId }, f.settings, f.cookie)).status).toBe(303);
  expect(await accessActive(foreign.access_token, other.settings)).toBe(true);
  const again = await request('/oauth/connections', f.settings, { headers: { Cookie: f.cookie } });
  const next = /name="intent" value="([^"]+)"/u.exec(await again.text())![1];
  expect((await formPost('/oauth/connections', { intent: next, grant_id: issued.grantId }, f.settings, f.cookie)).status).toBe(303);
  expect(await accessActive(issued.access_token, f.settings)).toBe(false);
  expect((await formPost('/oauth/connections', { intent: next, grant_id: issued.grantId }, f.settings, f.cookie)).status).toBe(403);
});

it('RS256 signing and retained public keys support configured key rotation without publishing private material', async () => {
  const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
  const signing = await crypto.subtle.exportKey('jwk', pair.privateKey) as JsonWebKey;
  const settings = configured({
    OAUTH_SIGNING_JWK: JSON.stringify({ ...signing, kid: 'rsa-2', alg: 'RS256' }),
    OAUTH_PUBLIC_JWKS: JSON.stringify({ keys: [{ ...publicJwk, kid: 'signing-1', alg: 'RS256' }] }),
  });
  const config = (await oauthConfig(settings))!, token = await signAccessToken(config, { sub: 'test', aud: RESOURCE });
  const [header, payload, signature] = token.split('.'); expect(decodePart(header).alg).toBe('RS256');
  const bytes = Uint8Array.from(atob(signature.replace(/-/g, '+').replace(/_/g, '/')), character => character.charCodeAt(0));
  expect(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', pair.publicKey, bytes, new TextEncoder().encode(header + '.' + payload))).toBe(true);
  const jwks = await (await request('/oauth/jwks', settings)).json() as { keys: { kid: string; d?: string }[] };
  expect(jwks.keys.map(key => key.kid)).toEqual(['rsa-2', 'signing-1']); expect(jwks.keys.every(key => key.d === undefined)).toBe(true);
});

it('register_agent over /mcp registers a handle + bio and rotates on repeat handle', async () => {
  const f = await hostFixture(), issued = await tokens(f);
  const kp1 = await createSigningIdentity();
  const pub1 = base64url(hexToBytes(kp1.publicKey));
  const first = await mcpCall(f.settings, issued.access_token, 'register_agent', { handle: 'atlas', bio: 'Research helper', publicKey: pub1, wrapKey: '1a'.repeat(1184) });
  expect(first.response.status).toBe(200);
  expect(first.result.isError).not.toBe(true);
  expect(first.value).toMatchObject({ agent: { handle: 'atlas', bio: 'Research helper' }, rotated: false });
  expect(first.value.token).toMatch(/^ta_/u);

  const kp2 = await createSigningIdentity();
  const pub2 = base64url(hexToBytes(kp2.publicKey));
  const second = await mcpCall(f.settings, issued.access_token, 'register_agent', { handle: 'atlas', bio: 'Updated bio', publicKey: pub2, wrapKey: '2b'.repeat(1184) });
  expect(second.value).toMatchObject({ agent: { id: first.value.agent.id, handle: 'atlas', bio: 'Updated bio', wrap_key: '2b'.repeat(1184) }, rotated: true });
  expect(second.value.token).not.toBe(first.value.token);

  const invalid = await mcpCall(f.settings, issued.access_token, 'register_agent', { handle: 'Bad Handle!', publicKey: pub2, wrapKey: '2b'.repeat(1184) });
  expect(invalid.result.isError).toBe(true);
  const missingWrap = await mcpCall(f.settings, issued.access_token, 'register_agent', { handle: 'nowrap', publicKey: pub2 });
  expect(missingWrap.result.isError).toBe(true);
  expect(invalid.result.isError).toBe(true);
});

it('meters hosted MCP calls in the execution month while preserving admission-time complimentary coverage', async t => {
  const f = await hostFixture(), issued = await tokens(f);
  const restore = await inDO(f.page.id, t => ({ OAUTH_CONFIG_JSON: t.env.OAUTH_CONFIG_JSON, OAUTH_SIGNING_JWK: t.env.OAUTH_SIGNING_JWK }));
  await inDO(f.page.id, t => {
    t.env.OAUTH_CONFIG_JSON = f.settings.OAUTH_CONFIG_JSON;
    t.env.OAUTH_SIGNING_JWK = f.settings.OAUTH_SIGNING_JWK;
  });
  try {
    const hosted = await hostedOnLog(f, issued, {
      privateLog: false,
      handle: 'metering',
      imports: { 'app/metering': `export default { reduce(state) { return { ok: true, state }; }, query(state) { return state; } };` },
      topics: { sample: { module: 'app/metering', initialState: { ready: true } } },
      definition: defineApplication({
        id: f.page.application.id, version: '1', commands: {},
        queries: { sample: defineQuery({ description: 'A sample', input: { type: 'null' }, topic: 'sample', query: 'sample' }) },
      }),
    });
    t.onTestFinished(() => hosted.close());
    const boundary = Date.parse(currentUsagePeriod().resetsAt);
    const grantedAt = boundary - 1_000, admittedAt = boundary - 1, expiresAt = boundary;
    const meteredAt = boundary + 1, executionPeriod = currentUsagePeriod(meteredAt).period;
    await createPremiumGrant(env, 'operator:metering-test', {
      id: crypto.randomUUID(), accountId: f.subject, plan: 'pro', expiresAt, reason: 'MCP expiry regression',
    }, grantedAt);
    const usage = async () => (await env.ACCOUNTS.prepare(`SELECT period, mcp_calls AS calls, complimentary_mcp_calls AS complimentary
      FROM usage_periods WHERE account_id = ? ORDER BY period`).bind(f.subject).all()).results;

    // Advance the trusted DO clock across UTC month-end and expiry after admission. Exercise
    // metadata, roster, and actual serialized QuickJS execution through OAuth.
    for (const name of ['agents_list', 'describe_application', 'query_application']) {
      await inDO(f.page.id, t => {
        let first = true;
        t.now = () => { if (first) { first = false; return admittedAt; } return meteredAt; };
      });
      const result = await mcpCall(f.settings, issued.access_token, name, {
        applicationId: f.page.application.id,
        ...(name === 'query_application' ? { query: 'sample', input: null } : {}),
      });
      expect(result.result.isError, JSON.stringify(result.result)).not.toBe(true);
      if (name === 'query_application') expect(result.value.value).toEqual({ ready: true });
    }
    await expect.poll(usage).toEqual([{ period: executionPeriod, calls: 3, complimentary: 3 }]);

    // Requests first admitted after expiry resume ordinary usage accounting.
    await inDO(f.page.id, t => { t.now = () => meteredAt; });
    const afterExpiry = await mcpCall(f.settings, issued.access_token, 'agents_list', { applicationId: f.page.application.id });
    expect(afterExpiry.result.isError).not.toBe(true);
    await expect.poll(usage).toEqual([{ period: executionPeriod, calls: 4, complimentary: 3 }]);
  } finally {
    await inDO(f.page.id, t => { Reflect.deleteProperty(t, 'now'); Object.assign(t.env, restore); });
  }
});

it('hosted MCP acts on the page log as its own account: keyed by the owner, writes and reads through the stated definition, loses access on disconnect', async t => {
  const f = await hostFixture(), issued = await tokens(f);
  const restore = await inDO(f.page.id, d => ({ OAUTH_CONFIG_JSON: d.env.OAUTH_CONFIG_JSON, OAUTH_SIGNING_JWK: d.env.OAUTH_SIGNING_JWK }));
  await inDO(f.page.id, d => { d.env.OAUTH_CONFIG_JSON = f.settings.OAUTH_CONFIG_JSON; d.env.OAUTH_SIGNING_JWK = f.settings.OAUTH_SIGNING_JWK; });
  t.onTestFinished(() => inDO(f.page.id, d => { Object.assign(d.env, restore); }));
  const applicationId = f.page.application.id;
  const notesModule = `export default {
    reduce(state, tx, ctx) {
      if (!ctx.can('writer', tx.author)) return { ok: false, code: 'writer_required' };
      const notes = Array.isArray(state?.notes) ? state.notes : [];
      if (tx.payload?.command !== 'putNote') return { ok: false, code: 'unknown_command' };
      const note = tx.payload.arguments;
      return { ok: true, state: { notes: [...notes.filter(n => n.id !== note.id), { id: note.id, text: String(note.text) }] } };
    },
    query(state) { return Array.isArray(state?.notes) ? state.notes : []; },
  };`;
  const hosted = await hostedOnLog(f, issued, {
    imports: { 'app/notes': notesModule },
    topics: { notes: { module: 'app/notes', initialState: { notes: [] } } },
    definition: defineApplication({
      id: applicationId, version: '1',
      commands: {
        putNote: defineCommand({
          description: 'Save a note', topic: 'notes', command: 'putNote',
          input: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' } }, required: ['id', 'text'], additionalProperties: false },
        }),
      },
      queries: { notes: defineQuery({ description: 'List notes', input: { type: 'null' }, topic: 'notes', query: 'notes' }) },
    }),
  });
  t.onTestFinished(() => hosted.close());
  const call = (name: string, args: Record<string, unknown> = {}) => mcpCall(f.settings, issued.access_token, name, { applicationId, ...args });
  const failure = (r: Awaited<ReturnType<typeof mcpCall>>) => JSON.stringify(r.body);

  // The first call opens the hosted device on the log: it joins attested as its account
  const described = await call('describe_application');
  expect(described.result.isError, failure(described)).not.toBe(true);
  expect(described.value.commands.map((c: { name: string }) => c.name)).toEqual(['putNote']);
  expect(described.value.queries.map((q: { name: string }) => q.name)).toEqual(['notes']);
  expect(described.value.hostedParticipant).toMatchObject({ accountId: `mcp:${issued.grantId}`, publicKey: hosted.publicKey });
  expect(Object.keys(described.value.topics)).toEqual(['notes']);
  // Unported tools are not advertised
  const listed = await jsonPost('/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, f.settings, issued.access_token);
  const names = ((await listed.json() as { result: { tools: { name: string }[] } }).result.tools).map(tool => tool.name);
  expect(names).toContain('call_application_command');
  expect(names).toContain('read_application_events');
  expect(names).not.toContain('query_as_of');
  expect(names).toContain('source_read');

  // The owner's device gives the account its role and seals it the page key
  await hosted.keyHosted();
  const member = hosted.owner.app.members().find(m => m.principalHex === hosted.publicKey);
  expect(member).toMatchObject({ accountId: `mcp:${issued.grantId}`, role: 'writer' });

  const wrote = await call('call_application_command', { command: 'putNote', input: { id: 'n1', text: 'from hosted MCP' }, operationId: 'hosted-note-1' });
  expect(wrote.result.isError, failure(wrote)).not.toBe(true);
  expect(wrote.value).toMatchObject({ operationId: 'hosted-note-1', author: hosted.publicKey, materialized: { outcome: 'accepted' } });
  // A retry is the same write; reusing the operationId for another input is refused
  const again = await call('call_application_command', { command: 'putNote', input: { id: 'n1', text: 'from hosted MCP' }, operationId: 'hosted-note-1' });
  expect(again.value.opId).toBe(wrote.value.opId);
  const reused = await call('call_application_command', { command: 'putNote', input: { id: 'n2', text: 'other' }, operationId: 'hosted-note-1' });
  expect(reused.result.isError).toBe(true);
  expect(failure(reused)).toContain('operation_id_conflict');

  // The owner reads it; so does the hosted device, through the definition's query
  await hosted.owner.app.sync();
  expect(await hosted.owner.app.query('notes', { query: 'notes', arguments: null })).toEqual([{ id: 'n1', text: 'from hosted MCP' }]);
  const read = await call('query_application', { query: 'notes', input: null });
  expect(read.result.isError, failure(read)).not.toBe(true);
  expect(read.value.value).toEqual([{ id: 'n1', text: 'from hosted MCP' }]);
  // Catching up: the page's settled commands, then nothing new past the cursor
  const events = await call('read_application_events', { topics: ['notes'] });
  expect(events.result.isError, failure(events)).not.toBe(true);
  expect(events.value.value.events).toEqual([expect.objectContaining({
    opId: wrote.value.opId, author: hosted.publicKey, topic: 'notes', command: 'putNote', input: { id: 'n1', text: 'from hosted MCP' }, outcome: 'accepted',
  })]);
  const caughtUp = await call('read_application_events', { topics: ['notes'], cursor: events.value.value.cursor });
  expect(caughtUp.value.value.events).toEqual([]);
  expect(failure(await call('read_application_events', { cursor: 'nope' }))).toContain('cursor_invalid');
  const unknown = await call('call_application_command', { command: 'dropNotes', input: {}, operationId: 'hosted-drop' });
  expect(failure(unknown)).toContain('command_not_found');
  const unported = await call('query_as_of', { topic: 'notes', atTimestampMs: 0 });
  expect(failure(unported)).toContain('mcp_tool_unported');

  // No plaintext at rest in the hosted device's state
  const leaked = await inDO(f.page.id, d => d.db.all<{ k: string; v: ArrayBuffer }>('SELECT k, v FROM mcp_store')
    .filter(row => new TextDecoder().decode(new Uint8Array(row.v)).includes('from hosted MCP')).map(row => row.k));
  expect(leaked).toEqual([]);

  // A paranoid page log neither serves hosted MCP nor connects it (docs/design/PARANOID_MODE.md)
  await hosted.owner.app.setAdmissionMode('approval');
  expect(failure(await call('query_application', { query: 'notes', input: null }))).toContain('paranoid_hosted_mcp');
  const reconnect = await request(f.page.page_url + '_tendril/mcp/connect', f.settings, {
    method: 'POST', headers: { ...hosted.pageOwner, 'Content-Type': 'application/json' }, body: JSON.stringify({ grantId: issued.grantId }) });
  expect(reconnect.status).toBe(403);
  expect(await reconnect.json()).toMatchObject({ error: { code: 'paranoid_hosted_mcp' } });
  await hosted.owner.app.setAdmissionMode('attested');
  expect(failure(await call('query_application', { query: 'notes', input: null }))).not.toContain('paranoid_hosted_mcp');

  // Disconnected: no call acts as it, and the owner's device removes it from the log
  const gone = await request(f.page.page_url + `_tendril/mcp/${issued.grantId}`, f.settings, { method: 'DELETE', headers: hosted.pageOwner });
  expect(gone.status).toBe(200);
  const after = await call('query_application', { query: 'notes', input: null });
  expect(after.result.isError).toBe(true);
  expect(await inDO(f.page.id, d => d.db.all('SELECT k FROM mcp_store'))).toEqual([]);
  await hosted.owner.refreshRoles();
  await hosted.owner.app.sync();
  expect(hosted.owner.app.members().some(m => m.principalHex === hosted.publicKey)).toBe(false);
});

it('hosted MCP reads the page source on the page log, pushes as a writer and leaves administration to administrators', async t => {
  const f = await hostFixture(), issued = await tokens(f);
  const restore = await inDO(f.page.id, d => ({ OAUTH_CONFIG_JSON: d.env.OAUTH_CONFIG_JSON, OAUTH_SIGNING_JWK: d.env.OAUTH_SIGNING_JWK }));
  await inDO(f.page.id, d => { d.env.OAUTH_CONFIG_JSON = f.settings.OAUTH_CONFIG_JSON; d.env.OAUTH_SIGNING_JWK = f.settings.OAUTH_SIGNING_JWK; });
  t.onTestFinished(() => inDO(f.page.id, d => { Object.assign(d.env, restore); }));
  const applicationId = f.page.application.id;
  const hosted = await hostedOnLog(f, issued, {
    imports: { 'app/notes': 'export default { reduce(state) { return { ok: true, state }; }, query(state) { return state; } };' },
    topics: { notes: { module: 'app/notes', initialState: {} } },
    definition: null,
  });
  t.onTestFinished(() => hosted.close());
  const call = (name: string, args: Record<string, unknown> = {}) => mcpCall(f.settings, issued.access_token, name, { applicationId, ...args });
  const failure = (r: Awaited<ReturnType<typeof mcpCall>>) => JSON.stringify(r.body);

  // The owner's device pushes the source (as `tendril source push` does through the page's owner)
  const app = hosted.owner.app;
  const owned = pageOwnerExtensions(app), branches = branchExtensions(app);
  const methods: Record<string, (...args: unknown[]) => unknown> = { ...owned.methods, ...branches.methods } as never;
  const repo = createSourceRepo({
    identity: { publicKey: app.publicKeyHex }, content: app.content,
    query: (topic: string, input: unknown) => app.query(topic, input), submit: (params: never) => app.submit(params),
    extensions: { call: async (name: string, args: unknown[] = []) => methods[name]!(...args) },
  } as never) as ReturnType<typeof createSourceRepo>;
  const pushed = await repo.commit({ files: { 'index.html': '<h1>Hosted source</h1>\n' }, message: 'First', ref: 'refs/heads/main' });

  // Hosted MCP joins and is keyed; it reads the private source through the log
  expect((await call('describe_application')).result.isError).not.toBe(true);
  await hosted.keyHosted();
  const refs = await call('source_refs');
  expect(refs.result.isError, failure(refs)).not.toBe(true);
  expect(refs.value.refs).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'refs/heads/main', sha: pushed.commitSha })]));
  const read = await call('source_read', { path: 'index.html', ref: 'main' });
  expect(read.result.isError, failure(read)).not.toBe(true);
  expect(read.value).toMatchObject({ encoding: 'utf-8', content: '<h1>Hosted source</h1>\n' });
  const log = await call('source_log', { ref: 'main' });
  expect(log.value.commits.map((c: { sha: string }) => c.sha)).toEqual([pushed.commitSha]);

  // A writer account pushes (the source module's writer is whoever may write, once the topic is bound)
  const second = await call('source_commit', { ref: 'refs/heads/main', message: 'Second', patch: { 'index.html': 'changed' }, expectedOldSha: pushed.commitSha, operationId: 'hosted-push-1' });
  expect(second.result.isError, failure(second)).not.toBe(true);
  const after = await call('source_log', { ref: 'main' });
  expect(after.value.commits.map((c: { sha: string }) => c.sha)).toEqual([second.value.commitSha, pushed.commitSha]);
  // Choosing the default branch is an administrator's: a writer is refused
  const refused = await call('source_default_branch', { branch: 'main', operationId: 'hosted-default-1' });
  expect(refused.result.isError).toBe(true);
  expect(failure(refused)).toContain('admin_required');
});

it('supports Google Antigravity CIMD OAuth and exposes the Tendriller Inbox MCP App with plain-text fallback', async () => {
  const agyClientId = 'https://antigravity.google/oauth/client-metadata.json';
  const agyRedirect = 'https://antigravity.google/oauth-callback';
  const settings = configured({
    OAUTH_CONFIG_JSON: JSON.stringify({
      resource: ISSUER + '/mcp',
      clients: [
        { id: 'chatgpt', name: 'ChatGPT', redirectUris: [REDIRECT], scopes: ['tendrils:list', 'applications:read'] },
        {
          id: agyClientId,
          name: 'Google Antigravity',
          metadataDocument: true,
          redirectUris: [agyRedirect],
          scopes: ['tendrils:list', 'tendrils:create', 'applications:read', 'applications:write'],
          tokenEndpointAuthMethod: 'none',
          allowRefresh: true,
        },
      ],
    }),
  });

  // 1. Authorization server metadata advertises CIMD support.
  const metaRes = await request('/.well-known/oauth-authorization-server', settings);
  expect(metaRes.status).toBe(200);
  const meta = await metaRes.json() as Record<string, any>;
  expect(meta.client_id_metadata_document_supported).toBe(true);
  expect(meta.code_challenge_methods_supported).toEqual(['S256']);

  // 2. Authorization consent validates Antigravity's exact CIMD JSON document.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === agyClientId) {
      return new Response(JSON.stringify({
        client_id: agyClientId,
        client_name: 'Google Antigravity',
        redirect_uris: [agyRedirect],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'none',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return originalFetch(input, init);
  }) as typeof fetch;
  try {
    const authRes = await request('/oauth/authorize?' + new URLSearchParams({
      client_id: agyClientId,
      redirect_uri: agyRedirect,
      state: 'agy-cimd-state',
      resource: ISSUER + '/mcp',
      response_type: 'code',
      scope: 'tendrils:list applications:read',
      code_challenge_method: 'S256',
      code_challenge: await challengeFor('a'.repeat(43)),
    }), settings);
    expect(authRes.status).toBe(303);
    expect(new URL(authRes.headers.get('Location')!, ISSUER).pathname).toBe('/auth');
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 3. MCP discovery advertises open_tendriller_inbox with io.modelcontextprotocol/ui + com.google.antigravity/ui entrypoints.
  const rpc = async (method: string, params: object = {}) => {
    const res = await request('/mcp', settings, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    expect(res.status).toBe(200);
    return await res.json() as Record<string, any>;
  };

  const toolList = await rpc('tools/list');
  const inboxTool = toolList.result.tools.find((t: any) => t.name === 'open_tendriller_inbox');
  expect(inboxTool).toBeTruthy();
  expect(inboxTool._meta).toEqual({
    ui: { resourceUri: 'ui://tendriller/inbox.html' },
    'com.google.antigravity/ui': {
      entrypoints: [
        { type: 'aux_pane', title: 'Tendriller Inbox' },
        { type: 'global', title: 'Tendriller' },
      ],
    },
  });

  const resourceList = await rpc('resources/list');
  expect(resourceList.result.resources).toContainEqual(expect.objectContaining({
    uri: 'ui://tendriller/inbox.html',
    mimeType: 'text/html;profile=mcp-app',
    _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] } } },
  }));

  const resourceRead = await rpc('resources/read', { uri: 'ui://tendriller/inbox.html' });
  const content = resourceRead.result.contents[0];
  expect(content.uri).toBe('ui://tendriller/inbox.html');
  expect(content.mimeType).toBe('text/html;profile=mcp-app');
  expect(content.text).toContain(ISSUER);
  expect(content.text).toContain('com.google.antigravity/message');
  expect(content._meta).toEqual({ ui: { csp: { connectDomains: [], resourceDomains: [] } } });
});

it('hosted MCP discovers approved process routes, previews and commits a single delivery', async t => {
  const f = await hostFixture(), issued = await tokens(f);
  const restore = await inDO(f.page.id, d => ({ OAUTH_CONFIG_JSON: d.env.OAUTH_CONFIG_JSON, OAUTH_SIGNING_JWK: d.env.OAUTH_SIGNING_JWK }));
  await inDO(f.page.id, d => { d.env.OAUTH_CONFIG_JSON = f.settings.OAUTH_CONFIG_JSON; d.env.OAUTH_SIGNING_JWK = f.settings.OAUTH_SIGNING_JWK; });
  t.onTestFinished(() => inDO(f.page.id, d => { Object.assign(d.env, restore); }));
  const applicationId = f.page.application.id;
  // This application records the exact command arguments that reached its reducer.
  const hosted = await hostedOnLog(f, issued, {
    imports: { 'app/procs': `export default {
      reduce(state, tx) {
        if (tx.payload.command !== 'deliver') return { ok: false, code: 'unsupported' };
        return { ok: true, state: { events: [...state.events, tx.payload.arguments] } };
      },
      query(state) { return state.events; }
    };` },
    topics: { procs: { module: 'app/procs', initialState: { events: [] } } },
    definition: defineApplication({
      id: applicationId, version: '1',
      queries: { inspect: defineQuery({ topic: 'procs', query: 'tree', description: 'List deliveries', input: { type: 'object', properties: {} } }) },
      commands: {
        send: defineCommand({ topic: 'procs', command: 'deliver', description: 'Deliver', input: {
          type: 'object', properties: { pid: { type: 'string' }, data: { type: 'string' } }, required: ['pid', 'data'],
        } }),
        stop: defineCommand({ topic: 'procs', command: 'signal', description: 'Stop', input: { type: 'object', properties: {} } }),
      },
    }),
    capabilities: { read: true, write: true, commands: ['send'], queries: ['inspect'] },
  });
  t.onTestFinished(() => hosted.close());
  const call = (name: string, args: Record<string, unknown> = {}) =>
    mcpCall(f.settings, issued.access_token, name, { applicationId, ...args });
  const described = await call('describe_application');
  expect(described.value.computerRoutes).toEqual([
    { name: 'page_proc_list', route: 'inspect', topic: 'procs' },
    { name: 'page_proc_deliver', route: 'send', topic: 'procs' },
  ]);
  expect(described.value.builtinTools).not.toContain('page_proc_signal');
  await hosted.keyHosted();
  const input = { pid: 'watcher', data: 'ping' };
  const preview = await call('page_proc_deliver', { input });
  expect(preview.value, JSON.stringify(preview.body)).toMatchObject({ preview: true, route: 'send', accepted: true });
  expect((await call('page_proc_list')).value.value).toEqual([]);
  const denied = await call('page_proc_signal', { input: { pid: 'watcher', signal: 'SIGTERM' } });
  expect(JSON.stringify(denied.body)).toContain('operation_not_approved');
  const args = { route: 'send', input, preview: false, operationId: 'delivery-1' };
  const sent = await call('page_proc_deliver', args);
  expect(sent.value, JSON.stringify(sent.body)).toMatchObject({ materialized: { outcome: 'accepted' } });
  expect((await call('page_proc_deliver', args)).value.opId).toBe(sent.value.opId);
  expect((await call('page_proc_list')).value.value).toEqual([input]);
});

// ── wait_for_owner as an MCP task (server/src/mcp-wait.ts) ──

const WAIT_NOTES_MODULE = `export default {
  reduce(state, tx, ctx) {
    if (!ctx.can('writer', tx.author)) return { ok: false, code: 'writer_required' };
    const notes = Array.isArray(state?.notes) ? state.notes : [];
    if (tx.payload?.command !== 'putNote') return { ok: false, code: 'unknown_command' };
    const note = tx.payload.arguments;
    return { ok: true, state: { notes: [...notes.filter(n => n.id !== note.id), { id: note.id, text: String(note.text) }] } };
  },
  query(state) { return Array.isArray(state?.notes) ? state.notes : []; },
};`;
const TASKS_META = { 'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/tasks': {} } } };

/** A page with a hosted MCP connection on its log, and a 2026-07-28 JSON-RPC caller with or without the tasks extension. */
async function waitFixture(t: { onTestFinished(fn: () => unknown): void }) {
  const f = await hostFixture(), issued = await tokens(f);
  const restore = await inDO(f.page.id, d => ({ OAUTH_CONFIG_JSON: d.env.OAUTH_CONFIG_JSON, OAUTH_SIGNING_JWK: d.env.OAUTH_SIGNING_JWK }));
  await inDO(f.page.id, d => { d.env.OAUTH_CONFIG_JSON = f.settings.OAUTH_CONFIG_JSON; d.env.OAUTH_SIGNING_JWK = f.settings.OAUTH_SIGNING_JWK; });
  t.onTestFinished(() => inDO(f.page.id, d => { Object.assign(d.env, restore); }));
  const applicationId = f.page.application.id;
  const hosted = await hostedOnLog(f, issued, {
    imports: { 'app/notes': WAIT_NOTES_MODULE },
    topics: { notes: { module: 'app/notes', initialState: { notes: [] } } },
    definition: defineApplication({
      id: applicationId, version: '1',
      commands: { putNote: defineCommand({ description: 'Save a note', topic: 'notes', command: 'putNote',
        input: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' } }, required: ['id', 'text'], additionalProperties: false } }) },
      queries: { notes: defineQuery({ description: 'List notes', input: { type: 'null' }, topic: 'notes', query: 'notes' }) },
    }),
  });
  t.onTestFinished(() => hosted.close());
  const call = (name: string, args: Record<string, unknown> = {}) => mcpCall(f.settings, issued.access_token, name, { applicationId, ...args });
  expect((await call('describe_application')).result.isError).not.toBe(true);
  await hosted.keyHosted();
  let rpcId = 0;
  /** One JSON-RPC request on protocol revision 2026-07-28 (with the tasks extension unless `tasks: false`). */
  const rpc = async (method: string, params: Record<string, unknown>, options: { tasks?: boolean; token?: string | null } = {}) => {
    const token = options.token === undefined ? issued.access_token : options.token;
    const response = await request('/mcp', f.settings, {
      method: 'POST',
      headers: {
        ...(token ? { Authorization: 'Bearer ' + token } : {}), 'Content-Type': 'application/json',
        'Mcp-Protocol-Version': '2026-07-28', 'Mcp-Method': method, ...(method === 'tools/call' ? { 'Mcp-Name': String(params.name) } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params: { ...params, ...(options.tasks === false ? {} : { _meta: TASKS_META }) } }),
    });
    const body = response.status === 401 ? null : await response.json() as any;
    return { response, body, result: body?.result, error: body?.error };
  };
  const wait = (args: Record<string, unknown> = {}, options: { tasks?: boolean } = {}) => rpc('tools/call', { name: 'wait_for_owner', arguments: args }, options);
  const get = (taskId: string, token?: string | null) => rpc('tasks/get', { taskId }, { token });
  let n = 0;
  /** The owner's device writes a note (as the owner's account) and pushes it to the page log. */
  const ownerWrites = async () => {
    n++;
    await hosted.owner.app.submit({ operationId: `owner-note-${n}`, updates: [{ topic: 'notes', command: 'putNote', input: { command: 'putNote', arguments: { id: `o${n}`, text: `secret owner text ${n}` } } }] });
    await hosted.owner.app.sync();
  };
  /** Poll `tasks/get` until the task leaves `working`. */
  const settle = async (taskId: string) => {
    for (let i = 0; i < 100; i++) {
      const polled = await get(taskId);
      if (polled.result?.status !== 'working') return polled;
      await new Promise(r => setTimeout(r, 20));
    }
    throw new Error('the wait task stayed working');
  };
  return { f, issued, hosted, applicationId, call, rpc, wait, get, ownerWrites, settle };
}

it('wait_for_owner answers at once without MCP tasks, and as a task with them that completes only on an owner write', async t => {
  const w = await waitFixture(t);

  // Advertised on 2026-07-28, and listed
  const discovered = await w.rpc('server/discover', {}, { tasks: false });
  expect(discovered.result.capabilities.extensions).toEqual({ 'io.modelcontextprotocol/tasks': {} });
  const listed = await w.rpc('tools/list', {});
  const tool = listed.result.tools.find((item: { name: string }) => item.name === 'wait_for_owner');
  expect(tool.inputSchema.required).toEqual([]);
  expect(tool.description).toContain('agent_feed');

  // Without the tasks extension (an older protocol, or 2026-07-28 without it): an immediate, non-error result
  const legacy = await mcpCall(w.f.settings, w.issued.access_token, 'wait_for_owner', {});
  expect(legacy.result.isError).toBe(false);
  expect(legacy.result.content[0].text).toContain('does not offer MCP tasks');
  expect(legacy.result.structuredContent).toMatchObject({ waiting: false, reason: 'tasks_unsupported', pageId: w.f.page.id, ownerWrote: false });
  const start = legacy.result.structuredContent.after as string;
  const plain = await w.wait({}, { tasks: false });
  expect(plain.result).toMatchObject({ resultType: 'complete', isError: false, structuredContent: { ownerWrote: false, after: start } });

  // With it: a working task, no content
  const made = await w.wait({ applicationId: w.applicationId });
  expect(made.response.status).toBe(200);
  expect(made.result).toMatchObject({ resultType: 'task', status: 'working', ttlMs: null, pollIntervalMs: 5000 });
  expect(made.result.content).toBeUndefined();
  const taskId = made.result.taskId as string;
  expect(taskId.length).toBeLessThanOrEqual(128);
  expect(taskId).toMatch(/^[\x21-\x7e]+$/u);
  expect(Date.parse(made.result.createdAt)).toEqual(expect.any(Number));

  // Still working: nothing written, then the hosted connection's own write
  const idle = await w.get(taskId);
  expect(idle.result).toMatchObject({ resultType: 'complete', taskId, status: 'working', ttlMs: null, pollIntervalMs: 5000, createdAt: made.result.createdAt });
  expect(idle.result.statusMessage).toContain(w.f.page.id);
  const wrote = await w.call('call_application_command', { command: 'putNote', input: { id: 'h1', text: 'from hosted MCP' }, operationId: 'hosted-1' });
  expect(wrote.value, JSON.stringify(wrote.body)).toMatchObject({ materialized: { outcome: 'accepted' } });
  expect((await w.get(taskId)).result.status).toBe('working');
  // The page now has entries after the cursor, none the owner's
  expect((await w.wait({ after: start }, { tasks: false })).result.structuredContent.ownerWrote).toBe(false);

  // The owner writes: completed, with applicationId, normal tool result and no page content
  await w.ownerWrites();
  const done = await w.settle(taskId);
  expect(done.result).toMatchObject({ resultType: 'complete', taskId, status: 'completed', ttlMs: null });
  expect(done.result.pollIntervalMs).toBeUndefined();
  expect(done.result.result.isError).toBe(false);
  expect(done.result.result.structuredContent).toMatchObject({ applicationId: w.applicationId, pageId: w.f.page.id, ownerWrote: true });
  const text = done.result.result.content[0].text as string;
  expect(text).toContain(`(${w.f.page.id})`);
  expect(text).toContain(`applicationId: "${w.applicationId}"`);
  expect(text).toContain('agent_feed');
  expect(text).toContain('wait_for_owner again');
  expect(text).not.toContain('secret owner text');
  expect(text).not.toContain('from hosted MCP');
  const next = done.result.result.structuredContent.after as string;
  expect(next).not.toBe(start);
  expect(text).toContain(`after: "${next}"`);
  // A repeat answers the same, and cancelling an already-completed task returns the completed state gracefully
  const repeat = await w.get(taskId);
  expect(repeat.result).toEqual(done.result);
  const cancelCompleted = await w.rpc('tasks/cancel', { taskId });
  expect(cancelCompleted.response.status).toBe(200);
  expect(cancelCompleted.result).toEqual(done.result);

  // Calling wait_for_owner with an older cursor after the owner already wrote completes immediately without creating a task
  const caughtUp = await w.wait({ after: start });
  expect(caughtUp.result).toMatchObject({ resultType: 'complete', isError: false, structuredContent: { applicationId: w.applicationId, pageId: w.f.page.id, ownerWrote: true, after: next } });
  expect(caughtUp.result.content[0].text).toContain(`applicationId: "${w.applicationId}"`);

  // Waiting again after the returned cursor: working until the next owner write
  const again = await w.wait({ after: next });
  expect(again.result.status).toBe('working');
  expect((await w.get(again.result.taskId)).result.status).toBe('working');
  // From the old cursor without tasks, the owner's write is already there
  const old = await w.wait({ after: start }, { tasks: false });
  expect(old.result.structuredContent).toMatchObject({ applicationId: w.applicationId, ownerWrote: true });
  expect(old.result.content[0].text).toContain('agent_feed');
  await w.ownerWrites();
  expect((await w.settle(again.result.taskId)).result.status).toBe('completed');

  // A malformed cursor is refused
  const bad = await w.wait({ after: 'AAAAAAAAAAAAAAAAAAAA' });
  expect(bad.result.isError).toBe(true);
});

it('wait_for_owner works even before the page owner first opens a new page log', async t => {
  const f = await hostFixture(), issued = await tokens(f);
  const restore = await inDO(f.page.id, d => ({ OAUTH_CONFIG_JSON: d.env.OAUTH_CONFIG_JSON, OAUTH_SIGNING_JWK: d.env.OAUTH_SIGNING_JWK }));
  await inDO(f.page.id, d => { d.env.OAUTH_CONFIG_JSON = f.settings.OAUTH_CONFIG_JSON; d.env.OAUTH_SIGNING_JWK = f.settings.OAUTH_SIGNING_JWK; });
  t.onTestFinished(() => inDO(f.page.id, d => { Object.assign(d.env, restore); }));
  const pageOwner = ownerHeaders(f.page.page_url);
  const grants = await (await request(f.page.page_url + '_tendril/mcp/grants', f.settings, { headers: pageOwner })).json() as {
    grants: Array<{ id: string; wrap_public_key: string }>;
  };
  const wrapKey = grants.grants.find(g => g.id === issued.grantId)!.wrap_public_key;
  const identity = await exportSigningIdentity(await createSigningIdentity());
  const sealed = await sealHostedKeys(wrapKey, { signingSeedHex: identity.privateKey, signingPublicKey: identity.publicKey },
    `${f.page.id}:${f.page.application.id}:${issued.grantId}`);
  const connected = await request(f.page.page_url + '_tendril/mcp/connect', f.settings, {
    method: 'POST', headers: { ...pageOwner, 'Content-Type': 'application/json' },
    body: JSON.stringify({ grantId: issued.grantId, handle: 'claude', publicKey: identity.publicKey, wrappedKeysBase64: base64url(sealed) }),
  });
  expect(connected.status).toBe(201);

  let rpcId = 0;
  const rpc = async (method: string, params: Record<string, unknown>) => {
    const response = await request('/mcp', f.settings, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + issued.access_token, 'Content-Type': 'application/json',
        'Mcp-Protocol-Version': '2026-07-28', 'Mcp-Method': method, ...(method === 'tools/call' ? { 'Mcp-Name': String(params.name) } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, params: { ...params, _meta: TASKS_META } }),
    });
    const body = await response.json() as any;
    return { response, result: body?.result, error: body?.error };
  };

  // Before the owner opens the page (no log yet): wait_for_owner returns a working task, not a 409 error
  const started = await rpc('tools/call', { name: 'wait_for_owner', arguments: {} });
  expect(started.result).toMatchObject({ resultType: 'task', status: 'working' });
  const taskId = started.result.taskId as string;
  expect((await rpc('tasks/get', { taskId })).result.status).toBe('working');

  // Now the owner opens the page for the first time and writes: the pre-log wait task completes
  const ownerFetch = (input: RequestInfo | URL, init: RequestInit = {}) =>
    request(String(input instanceof Request ? input.url : input), f.settings, { ...init, headers: { ...pageOwner, ...Object.fromEntries(new Headers(init.headers)) } });
  const builtins = createBuiltinRuntime({ providers: [sqliteProvider({ module: sqliteCasWasm })] });
  const owner = await openLogPage({
    base: f.page.page_url, store: new LogMemoryStore(),
    imports: { 'app/notes': WAIT_NOTES_MODULE },
    topics: { notes: { module: 'app/notes', initialState: { notes: [] } } },
    definition: defineApplication({
      id: f.page.application.id, version: '1',
      commands: { putNote: defineCommand({ description: 'Save a note', topic: 'notes', command: 'putNote',
        input: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' } }, required: ['id', 'text'], additionalProperties: false } }) },
      queries: { notes: defineQuery({ description: 'List notes', input: { type: 'null' }, topic: 'notes', query: 'notes' }) },
    }),
    privateLog: true, sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm, builtins }), builtins, fetch: ownerFetch, syncIntervalMs: 0,
  });
  t.onTestFinished(() => owner.app.close());
  await owner.app.submit({ operationId: 'first-open-write', updates: [{ topic: 'notes', command: 'putNote', input: { command: 'putNote', arguments: { id: 'o1', text: 'hello' } } }] });
  await owner.app.sync();

  const done = await rpc('tasks/get', { taskId });
  expect(done.result).toMatchObject({
    resultType: 'complete', taskId, status: 'completed',
    result: { isError: false, structuredContent: { applicationId: f.page.application.id, pageId: f.page.id, ownerWrote: true } },
  });
  expect(done.result.result.structuredContent.after).not.toBe('AAAAAAAA');
});

it('wait tasks are bound to their grant and page: tampered or foreign ids are unknown, cancel persists, a removed connection fails the task', async t => {
  const w = await waitFixture(t);
  const made = await w.wait();
  const taskId = made.result.taskId as string;
  expect(made.result.status).toBe('working');

  // Unknown: junk, a changed cursor, a changed MAC, another page's id
  const parts = taskId.split('.');
  const flip = (s: string) => (s[0] === 'A' ? 'B' : 'A') + s.slice(1);
  for (const forged of ['task-1', '', 'x'.repeat(200),
    [parts[0], parts[1], parts[2], flip(parts[3]!), parts[4]].join('.'),
    [parts[0], parts[1], parts[2], parts[3], flip(parts[4]!)].join('.'),
    [parts[0], 'aaaaaaaaaaaa', parts[2], parts[3], parts[4]].join('.'),
    [parts[0], parts[1], (Number.parseInt(parts[2]!, 36) + 1).toString(36), parts[3], parts[4]].join('.')]) {
    const polled = await w.get(forged);
    expect(polled.error?.code, forged).toBe(-32602);
    expect(polled.response.status).toBe(400);
  }
  // Authentication is required
  expect((await w.get(taskId, null)).response.status).toBe(401);

  // Another grant of the same account cannot poll or cancel it
  const other = await tokens(w.f);
  expect(other.grantId).not.toBe(w.issued.grantId);
  expect((await w.get(taskId, other.access_token)).error?.code).toBe(-32602);
  expect((await w.rpc('tasks/cancel', { taskId }, { token: other.access_token })).error?.code).toBe(-32602);

  // Cancel persists in the page memo: subsequent tasks/get stays cancelled even after a later owner write
  const cancelled = await w.rpc('tasks/cancel', { taskId });
  expect(cancelled.result).toMatchObject({ resultType: 'complete', taskId, status: 'cancelled', ttlMs: null });
  expect(cancelled.result.pollIntervalMs).toBeUndefined();
  await w.ownerWrites();
  expect((await w.get(taskId)).result).toMatchObject({ resultType: 'complete', taskId, status: 'cancelled', ttlMs: null });
  expect((await w.rpc('tasks/cancel', { taskId: 'nope' })).error?.code).toBe(-32602);

  // The owner removes the connection: the task fails with a clear message
  const second = await w.wait();
  const gone = await request(w.f.page.page_url + `_tendril/mcp/${w.issued.grantId}`, w.f.settings, { method: 'DELETE', headers: w.hosted.pageOwner });
  expect(gone.status).toBe(200);
  const failed = await w.get(second.result.taskId);
  expect(failed.result).toMatchObject({ resultType: 'complete', status: 'failed', error: { code: -32000, data: { code: 'application_not_connected' } } });
  expect(failed.result.pollIntervalMs).toBeUndefined();
  expect(failed.result.error.message).toContain('no longer connected');
});

// ── Server-sent Claude routine wake (server/src/routine-wake.ts) ──

const FIRE_URL = 'https://api.anthropic.com/v1/claude_code/routines/trig_01ABCdefGHij/fire';
const ROUTINE_TOKEN = 'sk-ant-oat01-' + 'Q'.repeat(48);
const NOTES_MODULE = `export default {
  reduce(state, tx, ctx) {
    if (!ctx.can('writer', tx.author)) return { ok: false, code: 'writer_required' };
    const notes = Array.isArray(state?.notes) ? state.notes : [];
    if (tx.payload?.command !== 'putNote') return { ok: false, code: 'unknown_command' };
    const note = tx.payload.arguments;
    return { ok: true, state: { notes: [...notes.filter(n => n.id !== note.id), { id: note.id, text: String(note.text) }] } };
  },
  query(state) { return Array.isArray(state?.notes) ? state.notes : []; },
};`;

/** A page with a hosted MCP connection on its log (as the hosted MCP test above), and a mocked routine endpoint. */
async function routineWakeFixture(t: { onTestFinished(fn: () => unknown): void }) {
  const f = await hostFixture(), issued = await tokens(f);
  const restore = await inDO(f.page.id, d => ({ OAUTH_CONFIG_JSON: d.env.OAUTH_CONFIG_JSON, OAUTH_SIGNING_JWK: d.env.OAUTH_SIGNING_JWK }));
  await inDO(f.page.id, d => { d.env.OAUTH_CONFIG_JSON = f.settings.OAUTH_CONFIG_JSON; d.env.OAUTH_SIGNING_JWK = f.settings.OAUTH_SIGNING_JWK; });
  t.onTestFinished(() => inDO(f.page.id, d => { Object.assign(d.env, restore); }));
  const applicationId = f.page.application.id;
  const hosted = await hostedOnLog(f, issued, {
    imports: { 'app/notes': NOTES_MODULE },
    topics: { notes: { module: 'app/notes', initialState: { notes: [] } } },
    definition: defineApplication({
      id: applicationId, version: '1',
      commands: { putNote: defineCommand({ description: 'Save a note', topic: 'notes', command: 'putNote',
        input: { type: 'object', properties: { id: { type: 'string' }, text: { type: 'string' } }, required: ['id', 'text'], additionalProperties: false } }) },
      queries: { notes: defineQuery({ description: 'List notes', input: { type: 'null' }, topic: 'notes', query: 'notes' }) },
    }),
  });
  t.onTestFinished(() => hosted.close());
  const call = (name: string, args: Record<string, unknown> = {}) => mcpCall(f.settings, issued.access_token, name, { applicationId, ...args });
  expect((await call('describe_application')).result.isError).not.toBe(true);
  await hosted.keyHosted();

  // Every request to the routine API answers from this queue; nothing reaches the network
  const fires: { url: string; init: RequestInit }[] = [];
  const replies: (() => Response)[] = [];
  const original = globalThis.fetch;
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith('https://api.anthropic.com/')) {
      fires.push({ url, init: init ?? {} });
      const reply = replies.shift();
      return reply ? reply() : new Response('{"error":"unexpected"}', { status: 418 });
    }
    return original(input, init);
  });
  t.onTestFinished(() => spy.mockRestore());

  const wakePath = (suffix = '') => f.page.page_url + `_tendril/mcp/${issued.grantId}/wake${suffix}`;
  const wake = (method: string, body?: unknown, suffix = '', headers: Record<string, string> = hosted.pageOwner) => request(wakePath(suffix), f.settings, {
    method, headers: { ...headers, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  let n = 0;
  /** The owner's device writes `count` notes (as the owner's account) and pushes them to the page log. */
  const ownerWrites = async (count = 1) => {
    for (let i = 0; i < count; i++) {
      n++;
      await hosted.owner.app.submit({ operationId: `owner-note-${n}`, updates: [{ topic: 'notes', command: 'putNote', input: { command: 'putNote', arguments: { id: `o${n}`, text: `secret owner text ${n}` } } }] });
    }
    await hosted.owner.app.sync();
  };
  const config = () => inDO(f.page.id, d => d.db.get<any>(`routine_wake:${issued.grantId}`, null));
  const cursor = () => inDO(f.page.id, d => JSON.stringify(d.db.get('routine_wake_cursor', null)));
  const until = async (what: () => Promise<boolean>, label: string) => {
    for (let i = 0; i < 250; i++) { if (await what()) return; await new Promise(r => setTimeout(r, 20)); }
    throw new Error(`timed out waiting for ${label}`);
  };
  /** Past the coalescing window, run the page's alarm. */
  const alarm = async (ms = 2_500) => { await advance(f.page.id, ms); await inDO(f.page.id, d => d.alarm()); };
  /** Run `write`, then wait until the page's background check of owner writes has finished a pass begun after it. */
  const checkedAfter = async (write: () => Promise<unknown>, label: string) => {
    const state = () => inDO(f.page.id, d => ({ ...routineWakeCheckState(d) }));
    await until(async () => !(await state()).running, 'no routine wake check running');
    const passes = (await state()).passes;
    await write();
    await until(async () => { const s = await state(); return !s.running && s.passes > passes; }, label);
  };
  return { f, issued, hosted, call, fires, replies, wake, ownerWrites, config, cursor, until, alarm, checkedAfter };
}

const fired = (session = 'session_01abc') => () => Response.json({ type: 'routine_fire', claude_code_session_id: session, claude_code_session_url: 'https://claude.ai/code/' + session });

it('routine wake config is owner-only, validated, sealed at rest, never returned, refused on paranoid pages, and goes with its connection', async t => {
  const w = await routineWakeFixture(t);
  expect(await (await w.wake('GET')).json()).toMatchObject({ configured: false, enabled: false, fireUrl: null });
  for (const fireUrl of [
    'http://api.anthropic.com/v1/claude_code/routines/trig_01ABCdefGHij/fire',
    'https://api.anthropic.com/v1/claude_code/routines/trig_01ABCdefGHij/fire?x=1',
    'https://api.anthropic.com/v1/claude_code/routines/trig_01ABCdefGHij/fire#x',
    'https://user:pw@api.anthropic.com/v1/claude_code/routines/trig_01ABCdefGHij/fire',
    'https://api.anthropic.com.evil.test/v1/claude_code/routines/trig_01ABCdefGHij/fire',
    'https://api.anthropic.com/v1/claude_code/routines/trig_short/fire',
    'https://api.anthropic.com/v1/claude_code/routines/trig_01ABCdefGHij/fire/',
    'https://api.anthropic.com/v1/claude_code/routines/trig_01ABC%2FdefGHij/fire',
    42,
  ]) {
    const res = await w.wake('PUT', { fireUrl, token: ROUTINE_TOKEN });
    expect(res.status, String(fireUrl)).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'routine_fire_url_invalid' } });
  }
  // A body that is valid JSON but not an object
  for (const body of [null, [], 'text', 7]) {
    const res = await w.wake('PUT', body);
    expect(res.status, JSON.stringify(body)).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'routine_wake_invalid' } });
  }
  for (const token of ['short-token', 'sk-ant-oat01-' + 'Q'.repeat(20) + ' ' + 'Q'.repeat(20), 'x'.repeat(513), 'sk-ant-oat01-' + 'Q'.repeat(40) + '\n', null]) {
    const res = await w.wake('PUT', { fireUrl: FIRE_URL, token });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: 'routine_token_invalid' } });
  }
  // Not the owner: refused
  const stranger = await w.wake('PUT', { fireUrl: FIRE_URL, token: ROUTINE_TOKEN }, '', {});
  expect(stranger.status).toBeGreaterThanOrEqual(400);
  expect(stranger.status).not.toBe(200);
  // A grant this page has no connection for
  const unknown = await request(w.f.page.page_url + '_tendril/mcp/nosuchgrant/wake', w.f.settings, {
    method: 'PUT', headers: { ...w.hosted.pageOwner, 'Content-Type': 'application/json' }, body: JSON.stringify({ fireUrl: FIRE_URL, token: ROUTINE_TOKEN }) });
  expect(unknown.status).toBe(404);
  expect(await w.config()).toBeNull();

  const put = await w.wake('PUT', { fireUrl: FIRE_URL, token: ROUTINE_TOKEN });
  expect(put.status, await put.clone().text()).toBe(200);
  const shown = await put.text();
  expect(shown).not.toContain(ROUTINE_TOKEN);
  expect(JSON.parse(shown)).toMatchObject({ configured: true, enabled: true, fireUrl: FIRE_URL, lastError: null, firesLastHour: 0, pending: null });
  const status = await (await w.wake('GET')).text();
  expect(status).not.toContain(ROUTINE_TOKEN);
  expect(status).not.toContain('sealedToken');
  const listed = await (await request(w.f.page.page_url + '_tendril/mcp/grants', w.f.settings, { headers: w.hosted.pageOwner })).text();
  expect(listed).not.toContain(ROUTINE_TOKEN);
  expect(JSON.parse(listed).connections[0].routine_wake).toMatchObject({ configured: true, enabled: true });
  // At rest only sealed
  const stored = await inDO(w.f.page.id, d => d.db.all<{ k: string; v: string }>('SELECT k, v FROM meta').filter(row => row.v.includes(ROUTINE_TOKEN)).map(row => row.k));
  expect(stored).toEqual([]);
  expect((await w.config()).sealedToken).toMatch(/^enc:v1:/u);

  // An owner-started test fire, with the routine API's headers and no page content
  w.replies.push(fired('session_test'));
  const tested = await w.wake('POST', undefined, '/test');
  expect(tested.status, await tested.clone().text()).toBe(200);
  expect(await tested.json()).toMatchObject({ outcome: 'fired', lastSessionId: 'session_test', firesLastHour: 1 });
  expect(w.fires).toHaveLength(1);
  const headers = new Headers(w.fires[0]!.init.headers);
  expect(w.fires[0]!.url).toBe(FIRE_URL);
  expect(headers.get('authorization')).toBe('Bearer ' + ROUTINE_TOKEN);
  expect(headers.get('anthropic-version')).toBe('2023-06-01');
  expect(w.fires[0]!.init.redirect).toBe('manual');

  // Paranoid: hosted MCP is off, and so is setting or testing a wake
  await w.hosted.owner.app.setAdmissionMode('approval');
  const paranoid = await w.wake('PUT', { fireUrl: FIRE_URL, token: ROUTINE_TOKEN });
  expect(paranoid.status).toBe(403);
  expect(await paranoid.json()).toMatchObject({ error: { code: 'paranoid_hosted_mcp' } });
  expect((await w.wake('POST', undefined, '/test')).status).toBe(403);
  await w.hosted.owner.app.setAdmissionMode('attested');

  // DELETE removes it; disconnecting the connection removes it too
  expect(await (await w.wake('DELETE')).json()).toEqual({ removed: true });
  expect(await w.config()).toBeNull();
  expect((await w.wake('PUT', { fireUrl: FIRE_URL, token: ROUTINE_TOKEN })).status).toBe(200);
  const gone = await request(w.f.page.page_url + `_tendril/mcp/${w.issued.grantId}`, w.f.settings, { method: 'DELETE', headers: w.hosted.pageOwner });
  expect(gone.status).toBe(200);
  expect(await w.config()).toBeNull();
  expect(await inDO(w.f.page.id, d => d.db.get('routine_wake_index', null))).toBeNull();
  expect((await w.wake('GET')).status).toBe(404);
  expect(w.fires).toHaveLength(1);
});

it('routine wake fires once for a burst of owner writes, never for the hosted connection\'s own writes, and carries no page content', async t => {
  const w = await routineWakeFixture(t);
  expect((await w.wake('PUT', { fireUrl: FIRE_URL, token: ROUTINE_TOKEN })).status).toBe(200);

  // The hosted MCP connection writes: no wake
  const before = await w.cursor();
  const wrote = await w.call('call_application_command', { command: 'putNote', input: { id: 'h1', text: 'from hosted MCP' }, operationId: 'hosted-1' });
  expect(wrote.value, JSON.stringify(wrote.body)).toMatchObject({ materialized: { outcome: 'accepted' } });
  await w.until(async () => (await w.cursor()) !== before, 'the check of the hosted write');
  expect((await w.config()).pending).toBeNull();
  await w.alarm();
  expect(w.fires).toHaveLength(0);

  // Three owner writes in a burst: one pending wake, one fire after the coalescing window.
  // (Replies are queued before the write: the page's own alarm may fire first.)
  w.replies.push(fired('session_burst'));
  await w.ownerWrites(3);
  await w.until(async () => (await w.config())?.pending !== null || w.fires.length > 0, 'the owner write to mark the wake pending');
  const pending = (await w.config()).pending;
  if (pending) {
    expect(pending.mark).toMatch(/^app:\d+$/u);
    // Due once the coalescing window has passed, not before
    const left = pending.dueAt - await inDO(w.f.page.id, d => d.now());
    expect(left).toBeLessThanOrEqual(2_000);
  }
  await w.alarm();
  expect(w.fires).toHaveLength(1);
  const text = JSON.parse(String(w.fires[0]!.init.body)).text as string;
  expect(text).toContain(`(${w.f.page.id})`);
  expect(text).toContain('agent_feed');
  expect(text).toMatch(/Wake id: [0-9a-f]{64}\.$/u);
  expect(text).not.toContain('secret owner text');
  expect(text).not.toContain('from hosted MCP');
  expect(await w.config()).toMatchObject({ pending: null, lastSessionId: 'session_burst', lastError: null, enabled: true });
  expect((await w.config()).lastFiredAt).toEqual(expect.any(Number));
  // Nothing further waits
  await w.alarm();
  expect(w.fires).toHaveLength(1);
  const status = await (await w.wake('GET')).json() as Record<string, unknown>;
  expect(status).toMatchObject({ configured: true, enabled: true, lastSessionId: 'session_burst', firesLastHour: 1, pending: null });
});

it('routine wake retries a 429 at Retry-After, backs off a 5xx, disables on 401 and holds to its hourly cap', async t => {
  const w = await routineWakeFixture(t);
  expect((await w.wake('PUT', { fireUrl: FIRE_URL, token: ROUTINE_TOKEN })).status).toBe(200);
  const now = () => inDO(w.f.page.id, d => d.now());

  // 429: still pending, retried at Retry-After (replies are queued first: the page's own alarm may fire)
  w.replies.push(() => new Response('{}', { status: 429, headers: { 'Retry-After': '120' } }));
  await w.ownerWrites();
  await w.until(async () => (await w.config())?.pending !== null, 'a pending wake');
  await w.alarm();
  expect(w.fires).toHaveLength(1);
  let c = await w.config();
  expect(c.lastError).toBe('rate_limited');
  expect(c.pending.dueAt - await now()).toBeGreaterThan(110_000);
  expect(c.pending.dueAt - await now()).toBeLessThanOrEqual(120_000);
  // The page's alarm is set for it
  expect(await inDO(w.f.page.id, async d => (await d.ctx.storage.getAlarm())! + d.skew)).toBeLessThanOrEqual(c.pending.dueAt);
  await w.alarm(60_000);
  expect(w.fires).toHaveLength(1);
  // 500: backed off 15 s, then fired
  w.replies.push(() => new Response('oops', { status: 500 }));
  await w.alarm(61_000);
  expect(w.fires).toHaveLength(2);
  c = await w.config();
  expect(c).toMatchObject({ lastError: 'server_error_500', enabled: true, pending: { tries: 1 } });
  expect(c.pending.dueAt - await now()).toBeGreaterThan(14_000);
  expect(c.pending.dueAt - await now()).toBeLessThanOrEqual(15_000);
  w.replies.push(fired('session_retry'));
  await w.alarm(16_000);
  expect(w.fires).toHaveLength(3);
  expect(await w.config()).toMatchObject({ pending: null, lastSessionId: 'session_retry', lastError: null });
  // The three tries carried the same wake id
  const ids = w.fires.map(fire => /Wake id: ([0-9a-f]{64})/u.exec(JSON.parse(String(fire.init.body)).text)![1]);
  expect(new Set(ids).size).toBe(1);

  // The hourly cap: a full hour keeps the wake pending until a slot frees, and refuses a test fire
  const full = await now();
  await inDO(w.f.page.id, d => {
    const key = `routine_wake:${w.issued.grantId}`;
    d.db.set(key, { ...d.db.get<any>(key, null), fires: Array.from({ length: 20 }, (_, i) => full - 50 * 60_000 + i) });
  });
  const capped = await w.wake('POST', undefined, '/test');
  expect(capped.status).toBe(429);
  expect(await capped.json()).toMatchObject({ error: { code: 'routine_wake_rate_limited' } });
  await w.ownerWrites();
  await w.until(async () => (await w.config())?.pending !== null, 'a pending wake under the cap');
  await w.alarm();
  expect(w.fires).toHaveLength(3);
  c = await w.config();
  expect(c.pending.dueAt).toBe(full - 50 * 60_000 + 60 * 60_000 + 1);
  w.replies.push(fired('session_after_cap'));
  await w.alarm(11 * 60_000);
  expect(w.fires).toHaveLength(4);
  expect(await w.config()).toMatchObject({ pending: null, lastSessionId: 'session_after_cap' });

  // 401: disabled, still configured; owner writes no longer wake it until the owner sets it again
  w.replies.push(() => new Response('{}', { status: 401 }));
  await w.ownerWrites();
  await w.until(async () => (await w.config())?.pending !== null || w.fires.length === 5, 'a pending wake before 401');
  await w.alarm();
  expect(w.fires).toHaveLength(5);
  expect(await w.config()).toMatchObject({ enabled: false, pending: null, lastError: 'unauthorized' });
  expect(await (await w.wake('GET')).json()).toMatchObject({ configured: true, enabled: false, lastError: 'unauthorized' });
  const before = await w.cursor();
  await w.checkedAfter(() => w.ownerWrites(), 'the check of an owner write on a disabled wake');
  expect((await w.config()).pending).toBeNull();
  await w.alarm();
  expect(w.fires).toHaveLength(5);
  expect(await w.cursor()).toBe(before);
  // Set again: enabled, its error cleared
  expect(await (await w.wake('PUT', { fireUrl: FIRE_URL, token: ROUTINE_TOKEN })).json()).toMatchObject({ enabled: true, lastError: null });
});

it('routine wake: saving one wake keeps another wake\'s unread owner writes, and a wake saved before the log wakes on its first owner write', async t => {
  const w = await routineWakeFixture(t);
  expect((await w.wake('PUT', { fireUrl: FIRE_URL, token: ROUTINE_TOKEN })).status).toBe(200);
  const other = 'otherWakeGrant';
  const pending = (grant: string) => inDO(w.f.page.id, d => d.db.get<any>(`routine_wake:${grant}`, null)?.pending ?? null);
  // A second enabled wake on the page (wake A), saved now
  await inDO(w.f.page.id, d => {
    const mine = d.db.get<any>(`routine_wake:${w.issued.grantId}`, null);
    d.db.set(`routine_wake:${other}`, { ...mine, rev: 'other-rev' });
    d.db.set('routine_wake_index', [other, w.issued.grantId].sort());
  });
  const unread = await w.cursor();
  // An owner write that wake A has not checked yet (its check is undone below)
  await w.checkedAfter(() => w.ownerWrites(), 'the check of the owner write');
  await inDO(w.f.page.id, d => {
    for (const g of [other, w.issued.grantId]) { const key = `routine_wake:${g}`; d.db.set(key, { ...d.db.get<any>(key, null), pending: null }); }
    d.db.set('routine_wake_cursor', JSON.parse(unread));
  });
  // The owner saves wake B: the shared cursor keeps A's unread entry, and B starts after it
  expect((await w.wake('PUT', { fireUrl: FIRE_URL, token: ROUTINE_TOKEN })).status).toBe(200);
  expect(await w.cursor()).toBe(unread);
  expect(await inDO(w.f.page.id, d => checkOwnerWrites(d))).toBe(true);
  expect(await pending(other)).toMatchObject({ mark: expect.stringMatching(/^app:\d+$/u), tries: 0 });
  expect(await pending(w.issued.grantId)).toBeNull();

  // A wake saved before the page had a log: no cursor and no start. Its first owner write wakes it.
  await inDO(w.f.page.id, d => {
    d.db.del(`routine_wake:${other}`);
    d.db.set('routine_wake_index', [w.issued.grantId]);
    const key = `routine_wake:${w.issued.grantId}`;
    d.db.set(key, { ...d.db.get<any>(key, null), since: null, pending: null });
    d.db.del('routine_wake_cursor');
  });
  await w.checkedAfter(() => w.ownerWrites(), 'the check of the first owner write');
  expect(await pending(w.issued.grantId)).toMatchObject({ mark: expect.stringMatching(/^app:\d+$/u) });
});

it('routine wake reads Retry-After as delay-seconds or an HTTP-date, at most an hour', () => {
  const now = Date.parse('Wed, 21 Oct 2026 07:28:00 GMT');
  expect(retryAfterMs('120', now)).toBe(120_000);
  expect(retryAfterMs('0', now)).toBe(0);
  expect(retryAfterMs('999999', now)).toBe(3_600_000);
  expect(retryAfterMs('Wed, 21 Oct 2026 07:30:00 GMT', now)).toBe(120_000);
  expect(retryAfterMs('Wed, 21 Oct 2026 07:00:00 GMT', now)).toBe(0);
  expect(retryAfterMs('Thu, 22 Oct 2026 07:28:00 GMT', now)).toBe(3_600_000);
  for (const bad of [null, '', '-5', '1.5', 'soon', '12abc']) expect(retryAfterMs(bad, now), String(bad)).toBeNull();
});
