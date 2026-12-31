import { asLine, readBack } from './as-line';
import { setAgentGrant } from '../src/agents';
import { agentPipe } from '../../docs/tutorial/shared/helpers/agent-pipe.ts';
import { beforeAll, expect, it, vi } from 'vitest';
import { env } from 'cloudflare:workers';
import type { CommandLineResult } from '../../contract/command-line.ts';
import type { Env } from '../src/env';
import { route } from '../src/router';
import { base64url, challengeFor, oauthConfig, signAccessToken } from '../src/accounts/oauth-support';
import { sha256Hex } from '../src/ids';
import '../src/quickjs';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import {
  createSigningIdentity, defineApplication, defineCommand, defineQuery, deviceSubjectOf, exportSigningIdentity, hexToBytes, principalOfSubject,
} from '@chronolog/peer-session';
import { MemoryBytesStore as LogMemoryStore, createBuiltinRuntime, sqliteProvider } from '@chronolog/peer-session/log-service';
import { openLogPage } from '../../session/log-page.ts';
import { pageOwnerExtensions } from '../../session/log-admission.ts';
import { branchExtensions } from '../../session/publication.ts';
import { createSourceRepo } from '../../contract/source.ts';
import { sealHostedKeys } from '../src/mcp-crypto';
import { createPremiumGrant } from '../src/billing/premium-grants';
import { currentUsagePeriod } from '../src/billing/plans';
import { advance, create, inDO, ownerHeaders, runAlarm } from './helpers';
import { pageLogId } from '../src/log-service';
import { startOwnerWait } from '../src/mcp-wait';
import { lastEntryCursors, logDomains } from '../src/owner-writes';
import { PLANS } from '../src/billing/plans';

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
/** The owner's signal socket, dialled into this Worker as a browser dials the page's address. */
const pageSocket = (settings: Env) => class extends EventTarget {
  readyState = 0;
  binaryType = 'arraybuffer';
  #ws: WebSocket | null = null;
  constructor(url: string, protocols: string | string[] = []) {
    super();
    void request(url.replace(/^ws/u, 'http'), settings, { headers: { Upgrade: 'websocket', 'Sec-WebSocket-Protocol': [protocols].flat().join(', ') } }).then(({ webSocket: ws }) => {
      this.#ws = ws!;
      ws!.accept();
      ws!.addEventListener('message', ({ data }) => this.dispatchEvent(new MessageEvent('message', { data })));
      ws!.addEventListener('close', () => { this.readyState = 3; this.dispatchEvent(new Event('close')); });
      this.readyState = 1;
      this.dispatchEvent(new Event('open'));
    });
  }
  send(data: string) { this.#ws!.send(data); }
  close() { this.#ws?.close(); }
} as unknown as new (url: string, protocols?: string | string[]) => WebSocket;

async function hostedOnLog(f: Awaited<ReturnType<typeof hostFixture>>, issued: { grantId: string }, options: {
  imports: Record<string, string>; topics: Record<string, { module: string; initialState?: unknown }>; definition: unknown; privateLog?: boolean;
  handle?: string; capabilities?: Record<string, unknown>; signals?: boolean;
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
    builtins,
    fetch: ownerFetch,
    syncIntervalMs: 0,
    ...(options.signals ? { signals: pageSocket(f.settings) } : {}),
  });
  // The open states the definition to the host and keeps central access in step once open
  await owner.background;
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
    async keyHosted() {
      await owner.app.sync(); await owner.refreshRoles(); await owner.app.sync();
      // The owner's device sealed the page keys to the granted account as it folded the grant
      await owner.app.sync();
    },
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
  const html = await response.text(), token = /name="intent" value="([^"]+)"/u.exec(html)![1]!;
  expect(html).toContain('Allow access');;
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
  return { ...result, approved, grantId: decodePart(result.access_token.split('.')[1]!).sid as string };
}
async function accessActive(token: string, settings: Env) {
  const response = await jsonPost('/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, settings, token);
  return response.status === 200;
}
interface McpContentItem {
  text: string;
  [key: string]: unknown;
}
interface McpValue {
  agent: { id: string; handle?: string; bio?: string; wrap_key?: string; [key: string]: unknown };
  commands: Array<{ name: string; [key: string]: unknown }>;
  queries: Array<{ name: string; [key: string]: unknown }>;
  topics: Record<string, unknown>;
  commits: Array<{ sha: string; [key: string]: unknown }>;
  value: { events: Array<Record<string, unknown>>; cursor: string; [key: string]: unknown };
  token?: string;
  opId?: string;
  commitSha?: string;
  refs?: unknown[];
  upstreams?: unknown[];
  reviewUrl?: string;
  request_id?: string;
  id?: string;
  message?: string;
  computerRoutes?: unknown[];
  tendrilCommands?: string[];
  pages?: unknown[];
  after?: string;
  ownerWrote?: boolean;
  text?: string;
  [key: string]: unknown;
}
interface McpTaskInnerResult {
  isError?: boolean;
  content: [McpContentItem, ...McpContentItem[]];
  structuredContent: McpValue;
  [key: string]: unknown;
}
interface McpRpcResult {
  isError?: boolean;
  taskId: string;
  status?: string;
  statusMessage?: string;
  createdAt: string;
  refreshBefore: string;
  capabilities: { extensions?: Record<string, unknown>; [key: string]: unknown };
  structuredContent: McpValue;
  tools: Array<{ name: string; inputSchema: { required?: string[]; [key: string]: unknown }; [key: string]: unknown }>;
  contents?: McpContentItem[];
  content: [McpContentItem, ...McpContentItem[]];
  events?: Array<Record<string, unknown>>;
  result: McpTaskInnerResult;
  error: { code: number; message: string; data?: Record<string, unknown> };
  [key: string]: unknown;
}
interface McpRpcBody {
  result: McpRpcResult;
  error?: { code: number; message: string; data?: Record<string, unknown> };
  [key: string]: unknown;
}
async function mcpCall(settings: Env, token: string, name: string, args: Record<string, unknown> = {}) {
  const asked = await asLine(name, args);
  const response = await jsonPost('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: asked }, settings, token);
  const body = await response.json() as McpRpcBody;
  if (body.result) body.result = readBack(asked, body.result);
  return { response, body, result: body.result, value: body.result.structuredContent };
}


it('first-party OAuth stays disabled until explicitly configured and remains on the service origin', async () => {
  expect((await request('/.well-known/oauth-authorization-server', { ...env, OAUTH_CONFIG_JSON: undefined })).status).toBe(404);
  expect((await route(new Request('https://other.example/.well-known/oauth-authorization-server'), configured())).status).toBe(404);
  expect((await request('/.well-known/oauth-authorization-server', configured({ OAUTH_SIGNING_JWK: undefined }))).status).toBe(503);
});

it('challenges an empty OAuth setup probe and serves the public resource-template catalog', async () => {
  const settings = configured({
    OAUTH_CONFIG_JSON: JSON.stringify({
      resource: ISSUER + '/mcp',
      clients: [{ id: 'chatgpt', name: 'ChatGPT', redirectUris: [REDIRECT], scopes: ['applications:read', 'one:this-service-lacks'] }],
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

it('serves the public guide over MCP without an account, on its own origin, and nothing else', async () => {
  const origin = 'https://staging.tendriller.dev';
  const settings = configured({
    PUBLIC_BASE: origin,
    OAUTH_CONFIG_JSON: JSON.stringify({
      resource: origin + '/mcp',
      clients: [{ id: 'chatgpt', name: 'ChatGPT', redirectUris: [REDIRECT], scopes: ['applications:read'] }],
    }),
  });
  const call = async (name: string, args: object = {}, on = settings) => {
    const response = await route(new Request(origin + '/mcp', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }), on);
    return { status: response.status, result: (await response.json() as McpRpcBody).result! };
  };
  const start = await call('tendril_guide');
  expect(start.status).toBe(200);
  expect(start.result.isError).not.toBe(true);
  expect(start.result.structuredContent.text).not.toContain('https://tendriller.dev');
  // Where the connection makes and publishes pages itself, the guide says so ahead of the CLI
  const alone = 'you can make, publish and look after a page without installing anything';
  expect(start.result.structuredContent.text).not.toContain(alone);
  const SHELL_RUNNER = { open: async () => { throw new Error('nothing to run'); }, templates: async () => [], build: async () => { throw new Error('nothing to build'); } };
  expect((await call('tendril_guide', { topic: 'build' }, { ...settings, SHELL_RUNNER })).result.structuredContent.text).toContain(alone);
  expect((await call('tendril_guide', { topic: 'https://untrusted.example/' })).result)
    .toMatchObject({ isError: true, structuredContent: { code: 'invalid_guide_topic' } });
  expect((await call('list_tendrils')).status).toBe(401);
});

it('JWKS contains only public keys and real JWT signatures validate against the published key', async () => {
  const settings = configured(), config = await oauthConfig(settings);
  const response = await request('/oauth/jwks', settings), text = await response.text();
  expect(text).not.toContain('"d"'); expect(text).not.toContain(privateJwk.d);
  const value = JSON.parse(text);
  expect(value.keys).toEqual([{ kty: 'RSA', n: publicJwk.n, e: publicJwk.e, alg: 'RS256', kid: 'signing-1', use: 'sig', key_ops: ['verify'] }]);
  const token = await signAccessToken(config!, { iss: ISSUER, aud: RESOURCE, sub: 'owner', exp: Math.floor(Date.now() / 1000) + 300 });
  const [header, payload, signature] = token.split('.');
  if (!header || !payload || !signature) throw new Error('Expected 3-part JWT');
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
  if (!header || !payload || !signature) throw new Error('Expected 3-part JWT');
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
  expect(decodePart(renewed.access_token.split('.')[1]!).wk).toBeTruthy();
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

it('a connection lasts until it is revoked, however much it is used, and an approval nobody finished is cleared', async () => {
  const f = await hostFixture(), issued = await tokens(f);
  const grantRow = (id: string) => env.ACCOUNTS.prepare('SELECT expires_at FROM integration_oauth_grants WHERE id=?').bind(id).first<number>('expires_at');
  expect(new Date((await grantRow(issued.grantId))!).getUTCFullYear()).toBe(9999);
  const page = await (await request('/oauth/connections', f.settings, { headers: { Cookie: f.cookie } })).text();
  expect(page).toContain('Connected until you revoke it'); expect(page).not.toContain('9999');

  // 9,999 renewals older than a week: the next one still works, and clears them
  const old = Date.now() - 8 * 86_400_000;
  await env.ACCOUNTS.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<9999)
    INSERT INTO integration_oauth_refresh(hash,grant_id,created_at,expires_at,used_at) SELECT ?1||i,?2,?3,?3,?3 FROM n`).bind(issued.grantId + ':', issued.grantId, old).run();
  const renewed = await serviceForm('/oauth/token', { client_id: 'chatgpt', grant_type: 'refresh_token', resource: RESOURCE, refresh_token: issued.refresh_token }, f.settings);
  expect(renewed.status, await renewed.clone().text()).toBe(200);
  expect(await env.ACCOUNTS.prepare('SELECT COUNT(*) AS n FROM integration_oauth_refresh WHERE grant_id=?').bind(issued.grantId).first('n')).toBe(2);
  // A token used again within the week still ends the connection
  expect((await serviceForm('/oauth/token', { client_id: 'chatgpt', grant_type: 'refresh_token', resource: RESOURCE, refresh_token: issued.refresh_token }, f.settings)).status).toBe(400);
  expect(await accessActive((await renewed.json() as { access_token: string }).access_token, f.settings)).toBe(false);

  // Approved, but the client never came for its tokens; and one that did, as long ago
  await authorization(f);
  const kept = await tokens(f);
  await env.ACCOUNTS.prepare('UPDATE integration_oauth_grants SET created_at=? WHERE account_id=?').bind(old, f.subject).run();
  await authorization(f);
  const left = (await env.ACCOUNTS.prepare('SELECT id,created_at FROM integration_oauth_grants WHERE account_id=? AND revoked_at IS NULL').bind(f.subject).all<{ id: string; created_at: number }>()).results;
  expect(left.filter(row => row.created_at === old).map(row => row.id)).toEqual([kept.grantId]);
  expect(await accessActive(kept.access_token, f.settings)).toBe(true);

  // An operator's own limit still holds
  const limited = { ...f, settings: { ...f.settings, OAUTH_CONFIG_JSON: JSON.stringify({ ...JSON.parse(f.settings.OAUTH_CONFIG_JSON!), grantTtlSeconds: 86_400 }) } };
  expect(await grantRow((await tokens(limited)).grantId)).toBeLessThanOrEqual(Date.now() + 86_400_000);
});

it('browser grant management revokes only the authenticated account and requires its current form', async () => {
  const f = await hostFixture(), other = await hostFixture(), issued = await tokens(f), foreign = await tokens(other);
  const page = await request('/oauth/connections', f.settings, { headers: { Cookie: f.cookie } });
  const html = await page.text(), token = /name="intent" value="([^"]+)"/u.exec(html)![1]!;
  expect(html).toContain(issued.grantId); expect(html).not.toContain(foreign.grantId);
  expect((await formPost('/oauth/connections', { intent: token, grant_id: issued.grantId }, f.settings, f.cookie, 'https://attacker.example')).status).toBe(403);
  expect((await formPost('/oauth/connections', { intent: token, grant_id: foreign.grantId }, f.settings, f.cookie)).status).toBe(303);
  expect(await accessActive(foreign.access_token, other.settings)).toBe(true);
  const again = await request('/oauth/connections', f.settings, { headers: { Cookie: f.cookie } });
  const next = /name="intent" value="([^"]+)"/u.exec(await again.text())![1]!;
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
  const [header, payload, signature] = token.split('.');
  if (!header || !payload || !signature) throw new Error('Expected 3-part JWT');
  expect(decodePart(header).alg).toBe('RS256');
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
});

it('register_agent over /mcp leaves the keys of an agent that holds access alone', async () => {
  const f = await hostFixture(), issued = await tokens(f);
  const keys = async () => ({ publicKey: base64url(hexToBytes((await createSigningIdentity()).publicKey)) });
  const register = async (handle: string, wrap: string) =>
    mcpCall(f.settings, issued.access_token, 'register_agent', { handle, ...await keys(), wrapKey: wrap.repeat(1184) });
  const holds: Record<string, (id: string) => Promise<unknown>> = {
    paged: id => setAgentGrant(env, f.subject, id, f.page.id, true, { role: 'collaborator' }),
    trusted: id => env.ACCOUNTS.prepare("UPDATE agents SET delegation='trusted' WHERE id=?").bind(id).run(),
    listing: id => env.ACCOUNTS.prepare('UPDATE agents SET list_pages=1 WHERE id=?').bind(id).run(),
  };
  const stored = (id: string) => env.ACCOUNTS.prepare('SELECT token_hash,public_key,wrap_key FROM agents WHERE id=?').bind(id).first();
  for (const [handle, give] of Object.entries(holds)) {
    const first = await register(handle, '1a');
    await give(first.value.agent.id);
    const before = await stored(first.value.agent.id);
    const second = await register(handle, '2b');
    expect(second.result.isError).toBe(true);
    expect(second.value).toMatchObject({ code: 'agent_holds_access' });
    expect(second.value.token).toBeUndefined();
    expect(await stored(first.value.agent.id)).toEqual(before);
  }
});

it('meters hosted MCP calls in the execution month while preserving admission-time complimentary coverage', async t => {
  const f = await hostFixture(), issued = await tokens(f);
  const restore = await inDO(f.page.id, t => ({ OAUTH_CONFIG_JSON: t.env.OAUTH_CONFIG_JSON, OAUTH_SIGNING_JWK: t.env.OAUTH_SIGNING_JWK }));
  await inDO(f.page.id, t => {
    t.env.OAUTH_CONFIG_JSON = f.settings.OAUTH_CONFIG_JSON;
    t.env.OAUTH_SIGNING_JWK = f.settings.OAUTH_SIGNING_JWK;
  });
  const accounts = await inDO(f.page.id, t => t.env.ACCOUNTS);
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

    // Advance the trusted clock across UTC month-end and expiry after admission. Exercise
    // metadata, roster, and actual serialized QuickJS execution through OAuth (both outer Worker and DO).
    const outerAccounts = f.settings.ACCOUNTS;
    const settingsClock = f.settings as Env & { mcpClock?: () => number };
    try {
      for (const name of ['agents_list', 'describe_application', 'query_application']) {
        // The clock passes the boundary when the call's coverage has been looked up. (A count of clock
        // reads would not do: the page's own background work reads the clock too.)
        let outerAdmitted = false;
        settingsClock.mcpClock = () => outerAdmitted ? meteredAt : admittedAt;
        f.settings.ACCOUNTS = new Proxy(outerAccounts, { get(db, key) {
          const value = Reflect.get(db, key, db);
          if (key !== 'prepare') return typeof value === 'function' ? value.bind(db) : value;
          return (sql: string) => {
            if (sql.includes('FROM premium_grants g') && (new Error().stack ?? '').includes('executeStatelessMcpRequest')) outerAdmitted = true;
            return db.prepare(sql);
          };
        } });
        await inDO(f.page.id, t => {
          let admitted = false;
          t.now = () => admitted ? meteredAt : admittedAt;
          t.env.ACCOUNTS = new Proxy(accounts, { get(db, key) {
            const value = Reflect.get(db, key, db);
            if (key !== 'prepare') return typeof value === 'function' ? value.bind(db) : value;
            return (sql: string) => {
              // The call's own lookup: the page's background work (version retention) looks grants up too
              if (sql.includes('FROM premium_grants g') && new Error().stack!.includes('at mcpRequest ')) admitted = true;
              return db.prepare(sql);
            };
          } });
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
      settingsClock.mcpClock = () => meteredAt;
      f.settings.ACCOUNTS = outerAccounts;
      await inDO(f.page.id, t => { t.now = () => meteredAt; });
      const afterExpiry = await mcpCall(f.settings, issued.access_token, 'agents_list', { applicationId: f.page.application.id });
      expect(afterExpiry.result.isError).not.toBe(true);
      await expect.poll(usage).toEqual([{ period: executionPeriod, calls: 4, complimentary: 3 }]);
    } finally {
      delete settingsClock.mcpClock;
      f.settings.ACCOUNTS = outerAccounts;
    }
  } finally {
    await inDO(f.page.id, t => { Reflect.deleteProperty(t, 'now'); Object.assign(t.env, restore, { ACCOUNTS: accounts }); });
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
    signals: true,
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
  const listed = await jsonPost('/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, f.settings, issued.access_token);
  const names = ((await listed.json() as { result: { tools: { name: string }[] } }).result.tools).map(tool => tool.name);
  expect(names).toEqual(['read', 'change', 'manage', 'tendril_guide', 'get_profile', 'open_tendriller_inbox', 'wait_for_messages']);

  // The owner's device gives the account its role and seals it the page key
  await hosted.keyHosted();
  const hostedId = principalOfSubject(deviceSubjectOf(hosted.publicKey));
  const member = hosted.owner.app.members().find(m => m.principalHex === hostedId);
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
  // Catching up at once: the write shows before it is final (the host's window is minutes), once;
  // the cursor remembers it, so it comes again only if its outcome changes or it is refused
  const events = await call('read_application_events', { topics: ['notes'] });
  expect(events.result.isError, failure(events)).not.toBe(true);
  expect(events.value.value.events).toEqual([expect.objectContaining({
    opId: wrote.value.opId, author: hostedId, topic: 'notes', command: 'putNote', input: { id: 'n1', text: 'from hosted MCP' }, outcome: 'accepted', final: expect.any(Boolean),
  })]);
  const caughtUp = await call('read_application_events', { topics: ['notes'], cursor: events.value.value.cursor });
  expect(caughtUp.value.value.events).toEqual([]);
  expect(failure(await call('read_application_events', { cursor: 'nope' }))).toContain('cursor_invalid');
  const unknown = await call('call_application_command', { command: 'dropNotes', input: {}, operationId: 'hosted-drop' });
  expect(failure(unknown)).toContain('command_not_found');

  // The same through the command tools, which find the one connected page by themselves
  const line = async (tool: string, command: string, args: object = {}) => {
    const { body, result, value } = await mcpCall(f.settings, issued.access_token, tool, { command, ...args });
    return { ...value as unknown as CommandLineResult, isError: result?.isError, body: JSON.stringify(body) };
  };
  const all = await line('read', 'tendril data query notes && tendril page connected');
  expect(all.exitCode, all.body).toBe(0);
  expect(all.stdout.trim().split('\n').map((row: string) => JSON.parse(row))).toEqual([
    expect.objectContaining({ value: [{ id: 'n1', text: 'from hosted MCP' }] }), expect.objectContaining({ applications: [expect.objectContaining({ pageId: f.page.id })] })]);
  // What a browser on the page reported is there for two minutes, from the page's members only
  // It listens too, as an open page does: that is what opens its socket
  void (async () => { for await (const _ of hosted.owner.app.signals.subscribe({ topics: ['app/any'] })) { /* nobody sends one */ } })();
  const report = { kind: 'error', message: 'items is not iterable', source: 'page.mjs', line: 12 };
  await expect.poll(() => hosted.owner.app.signals.send('tendril/page/error', report, { ttlMs: 120_000 }).then(() => 'sent', String), { timeout: 10_000 }).toBe('sent');
  const errors = await line('read', "tendril page errors", { page: f.page.id });
  expect(JSON.parse(errors.stdout), errors.body).toEqual({ errors: [expect.objectContaining({ message: 'items is not iterable', source: 'page.mjs', line: 12 })] });
  // What works before sign-in answers a line too
  const guide = await line('read', 'tendril guide security && tendril guide notices');
  expect(guide.exitCode, guide.body).toBe(0);
  expect(guide.stdout).toContain('"broadcasts"');
  expect(JSON.parse((await line('read', 'tendril guide changelog --limit 1')).stdout)).toMatchObject({ entries: [{ title: expect.any(String) }] });
  // Who is on the page and what it published, which a writer may read and not change
  const people = await line('read', 'tendril people list; tendril page releases', { page: f.page.id });
  expect(people.exitCode, people.body).toBe(0);
  const [who, releases] = people.stdout.trim().split('\n').map((row: string) => JSON.parse(row));
  expect(who).toMatchObject({ access: 'private', people: expect.arrayContaining([expect.objectContaining({ kind: 'person', role: 'owner' }), expect.objectContaining({ kind: 'agent', name: expect.stringMatching(/^@/u), you: true, devices: 1 })]) });
  expect(who).not.toHaveProperty('invites');
  expect(releases).toEqual({ branch: 'main', serving: null, releases: [] });
  const piped = await line('change', "tendril data run putNote - <<<'{}' ; tendril data run putNote '{\"id\":\"n3\",\"text\":\"a line\"}' && tendril data query notes", { page: f.page.id });
  expect(piped.stderr, piped.body).toContain('tendril os exec');
  const saved = await line('change', 'tendril data run putNote - && tendril data query notes', { page: f.page.id, stdin: '{"id":"n3","text":"a line"}' });
  expect(saved.stdout, saved.body).toContain('{"id":"n3","text":"a line"}');
  expect(await line('read', 'tendril data run putNote {}')).toMatchObject({ isError: true, exitCode: 2, stderr: expect.stringContaining('change tool') });
  expect(await line('read', 'tendril data query missing')).toMatchObject({ isError: true, exitCode: 1, stderr: expect.stringContaining('(') });
  expect(await line('change', 'tendril source branch default main')).toMatchObject({ exitCode: 2, stderr: expect.stringContaining('manage tool') });
  expect(await line('read', 'ls /mnt')).toMatchObject({ exitCode: 126, stderr: expect.stringContaining('tendril os exec') });
  expect((await line('read', 'tendril page show', { page: 'aaaaaaaaaaaa' })).body).toContain('application_not_connected');
  // A test that no shell here can run keeps what stands behind its || from running
  expect(await line('manage', 'grep -q keep /mnt/a || tendril page archive')).toMatchObject({ exitCode: 126, stdout: '', stderr: expect.stringContaining('Nothing of this line was run') });
  expect(await env.ACCOUNTS.prepare('SELECT state FROM tendrils WHERE id=?').bind(f.page.id).first('state')).toBe('active');
  // The connection's limit, met by the line's second command: the answer still has what the first one did
  let calls = 0;
  const limited = { ...f.settings, AGENT_RATE: { limit: async ({ key }: { key: string }) => ({ success: !key.startsWith('mcp-grant:') || ++calls < 3 }) } } as Env;
  const partly = await mcpCall(limited, issued.access_token, 'read', { command: 'tendril data query notes && tendril page show' });
  expect(partly.value).toMatchObject({ exitCode: 1, stdout: expect.stringContaining('from hosted MCP'),
    stderr: expect.stringMatching(/stopped at tendril page show: Too many requests at once\..*\(rate_limited\)\n1 of its calls ran/u) });
  // Where the server runs shells, a page that has none says so
  const SHELL_RUNNER = { open: async () => { throw new Error('nothing to run'); }, templates: async () => [], build: async () => ({ ok: true, problems: [], built: null }) };
  const shelled = { ...f.settings, SHELL_RUNNER };
  await inDO(f.page.id, d => { d.env.SHELL_RUNNER = SHELL_RUNNER; });
  const shellLine = await mcpCall(shelled, issued.access_token, 'read', { command: 'ls /mnt | wc -l' });
  expect(shellLine.value, JSON.stringify(shellLine.body)).toMatchObject({ exitCode: 126, stderr: expect.stringContaining('no shell yet') });
  await inDO(f.page.id, d => { delete d.env.SHELL_RUNNER; });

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
  expect(hosted.owner.app.members().some(m => m.principalHex === hostedId)).toBe(false);
}, 90_000);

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
  expect(read.value).toBe('<h1>Hosted source</h1>\n');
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

  // It builds on another page of this service, read as any visitor reads it: public pages only
  const other = await create(), otherOwner = ownerHeaders(other.page_url), builtins = createBuiltinRuntime({ providers: [sqliteProvider({ module: sqliteCasWasm })] });
  const upstream = await openLogPage({
    base: other.page_url, store: new LogMemoryStore(), imports: { 'app/notes': 'export default { reduce(state) { return { ok: true, state }; } };' }, topics: { notes: { module: 'app/notes', initialState: {} } },
    privateLog: false, builtins, syncIntervalMs: 0,
    fetch: (input: RequestInfo | URL, init: RequestInit = {}) => request(String(input instanceof Request ? input.url : input), f.settings, { ...init, headers: { ...otherOwner, ...Object.fromEntries(new Headers(init.headers)) } }),
  });
  t.onTestFinished(() => upstream.app.close());
  await upstream.background;
  const theirs = pageOwnerExtensions(upstream.app), from = await inDO(other.id, d => d.barePageUrl());
  const theirRepo = createSourceRepo({
    identity: { publicKey: upstream.app.publicKeyHex }, content: upstream.app.content,
    query: (topic: string, input: unknown) => upstream.app.query(topic, input), submit: (params: never) => upstream.app.submit(params),
    extensions: { call: async (name: string, args: unknown[] = []) => (theirs.methods as Record<string, (...args: unknown[]) => unknown>)[name]!(...args) },
  } as never) as ReturnType<typeof createSourceRepo>;
  const published = await theirRepo.commit({ files: { 'tendril.json': JSON.stringify({ format: 'tendriller-page/v1', name: 'app' }), 'style.css': 'body {}\n' }, message: 'App' });
  await upstream.app.sync();
  const closed = await call('source_upstream_add', { from, as: 'kit', operationId: 'hosted-upstream-0' });
  expect(closed.result.isError, failure(closed)).toBe(true);
  await (theirs.methods as Record<string, (...args: unknown[]) => unknown>)['admission.access']!('read');
  await upstream.app.sync();
  const manifest = await call('source_commit', { ref: 'refs/heads/main', message: 'Manifest', patch: { 'tendril.json': JSON.stringify({ format: 'tendriller-page/v1', name: 'mine' }) }, expectedOldSha: second.value.commitSha, operationId: 'hosted-push-2' });
  expect(manifest.result.isError, failure(manifest)).not.toBe(true);
  const added = await call('source_upstream_add', { from, as: 'kit', operationId: 'hosted-upstream-1' });
  expect(added.result.isError, failure(added)).not.toBe(true);
  const upstreams = await call('source_upstreams', { check: true });
  expect(upstreams.value.upstreams, failure(upstreams)).toEqual([expect.objectContaining({ name: 'kit', pin: published.commitSha, log: upstream.app.logId, status: 'current' })]);
  // No address inside a network, and none over plain HTTP
  for (const address of ['https://127.0.0.1/', 'https://localhost/']) expect((await call('source_upstream_add', { from: address, as: 'x', operationId: crypto.randomUUID() })).result.isError).toBe(true);
}, 150_000);

it.each([
  ['Claude', 'https://claude.ai/oauth/mcp-oauth-client-metadata', 'https://claude.ai/api/mcp/auth_callback', 'You return to <code>claude.ai</code>'],
  ['Claude Code', 'https://claude.ai/oauth/claude-code-client-metadata', 'http://localhost:3118/callback', 'a program on this computer (<code>localhost:3118</code>)'],
  ['Claude Code', 'https://claude.ai/oauth/claude-code-client-metadata', 'http://127.0.0.1:52011/callback', 'a program on this computer (<code>127.0.0.1:52011</code>)'],
])('%s signs in and refreshes on a host that never registered it (%s, %s)', async (name, client, redirect, words) => {
  const f = await hostFixture();
  // Claude reads what the host publishes, and asks for every scope there
  const meta = await (await request('/.well-known/oauth-authorization-server', f.settings)).json() as Record<string, unknown>;
  expect(meta).toMatchObject({ client_id_metadata_document_supported: true, code_challenge_methods_supported: ['S256'] });
  expect(meta.token_endpoint_auth_methods_supported).toContain('none');
  const resource = await (await request('/.well-known/oauth-protected-resource/mcp', f.settings)).json() as { scopes_supported: string[] };
  expect(resource.scopes_supported).toEqual(['tendrils:create', 'tendrils:list', 'applications:read', 'applications:write']);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(input instanceof Request ? input.url : String(input)).host === 'claude.ai') throw Error('Signing in must not depend on reaching claude.ai');
    return originalFetch(input, init);
  }) as typeof fetch;
  try {
    const query = { response_type: 'code', client_id: client, redirect_uri: redirect, resource: RESOURCE, state: 'claude-state',
      scope: resource.scopes_supported.join(' '), code_challenge_method: 'S256', code_challenge: await challengeFor('v'.repeat(43)) };
    const consent = await (await request('/oauth/authorize?' + new URLSearchParams(query), f.settings, { headers: { Cookie: f.cookie } })).text();
    expect(consent).toContain(`Connect ${name}</h1>`); expect(consent).toContain(words);
    const approved = await authorization(f, { client_id: client, redirect_uri: redirect, scope: query.scope });
    const input = { client_id: client, grant_type: 'authorization_code', resource: RESOURCE, redirect_uri: redirect, code: approved.code!, code_verifier: approved.verifier };
    if (redirect.startsWith('http:')) {
      // Any port may be asked for, but a code is spent only with the one it was issued to
      const elsewhere = new URL(redirect); elsewhere.port = '49999';
      const refused = await serviceForm('/oauth/token', { ...input, redirect_uri: elsewhere.href }, f.settings);
      expect(refused.status).toBe(400); expect(await refused.json()).toMatchObject({ error: 'invalid_grant' });
    }
    const response = await serviceForm('/oauth/token', input, f.settings);
    expect(response.status, await response.clone().text()).toBe(200);
    const issued = await response.json() as { access_token: string; refresh_token: string };
    expect((await mcpCall(f.settings, issued.access_token, 'list_pages')).value.pages).toEqual([expect.objectContaining({ id: f.page.id })]);
    const renewed = await serviceForm('/oauth/token', { grant_type: 'refresh_token', client_id: client, resource: RESOURCE, refresh_token: issued.refresh_token }, f.settings);
    expect(renewed.status).toBe(200);
    expect(await accessActive((await renewed.json() as { access_token: string }).access_token, f.settings)).toBe(true);
  } finally { globalThis.fetch = originalFetch; }
});

it('Claude’s callbacks are exact but for a loopback port, and an operator can leave Claude out or register it otherwise', async () => {
  const claude = 'https://claude.ai/oauth/mcp-oauth-client-metadata', code = 'https://claude.ai/oauth/claude-code-client-metadata';
  const ask = async (client_id: string, redirect_uri: string, settings = configured(), scope = 'applications:read') => (await request('/oauth/authorize?' + new URLSearchParams({
    response_type: 'code', client_id, redirect_uri, resource: RESOURCE, scope, state: 'state',
    code_challenge_method: 'S256', code_challenge: await challengeFor('v'.repeat(43)),
  }), settings));
  expect((await ask(claude, 'https://claude.ai/api/mcp/auth_callback')).headers.get('Location')).toMatch(/^\/auth\?return_to=/u);
  for (const [client, redirect] of [
    [claude, 'https://claude.ai/api/mcp/auth_callback?next=x'], [claude, 'https://claude.ai:8443/api/mcp/auth_callback'], [claude, 'http://localhost:3118/callback'],
    [code, 'http://localhost:3118/other'], [code, 'http://localhost:3118/callback?x=1'], [code, 'https://localhost:3118/callback'],
    [code, 'http://user@localhost:3118/callback'], [code, 'http://localhost.example:3118/callback'], [code, 'http://192.168.0.2:3118/callback'],
    [code, 'https://claude.ai/api/mcp/auth_callback'], ['chatgpt', 'http://localhost:3118/callback'],
  ] as const) {
    const refused = await ask(client, redirect);
    expect(refused.status, redirect).toBe(400); expect(refused.headers.has('Location')).toBe(false);
  }
  const base = JSON.parse(configured().OAUTH_CONFIG_JSON!);
  const without = configured({ OAUTH_CONFIG_JSON: JSON.stringify({ ...base, claudeClients: false }) });
  expect((await ask(claude, 'https://claude.ai/api/mcp/auth_callback', without)).status).toBe(400);
  expect((await oauthConfig(without))!.clients.map(client => client.id)).toEqual(['chatgpt']);
  const own = configured({ OAUTH_CONFIG_JSON: JSON.stringify({ ...base, clients: [...base.clients,
    { id: claude, name: 'Claude', metadataDocument: true, redirectUris: ['https://claude.ai/api/mcp/auth_callback'], scopes: ['applications:read'], allowRefresh: false }] }) });
  const registered = (await oauthConfig(own))!.clients.filter(client => client.id === claude);
  expect(registered).toEqual([expect.objectContaining({ scopes: ['applications:read'], allowRefresh: false })]);
  const wider = await ask(claude, 'https://claude.ai/api/mcp/auth_callback', own, 'applications:write');
  expect(new URL(wider.headers.get('Location')!).searchParams.get('error')).toBe('invalid_scope');
  // An entry for Claude Code can name its loopback callbacks; no other client's can, and it can name no others
  const local = (id: string, redirectUris: string[]) => configured({ OAUTH_CONFIG_JSON: JSON.stringify({ ...base, clients: [...base.clients,
    { id, name: 'Claude Code', metadataDocument: true, redirectUris, scopes: ['applications:read'] }] }) });
  const callbacks = ['http://localhost/callback', 'http://127.0.0.1/callback'];
  expect((await ask(code, 'http://localhost:3118/callback', local(code, callbacks))).headers.get('Location')).toMatch(/^\/auth\?return_to=/u);
  for (const settings of [local(claude, callbacks), local(code, ['http://localhost/other']), local(code, ['http://localhost.example/callback']), local('https://example.com/client.json', callbacks)])
    expect((await request('/oauth/jwks', settings)).status).toBe(503);
  expect((await request('/oauth/jwks', configured({ OAUTH_CONFIG_JSON: JSON.stringify({ ...base, claudeClients: 'no' }) }))).status).toBe(503);
});

it('supports Google Antigravity CIMD OAuth and exposes the Tendriller Inbox MCP App', async () => {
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
  const meta = await metaRes.json() as Record<string, unknown>;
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
    return await res.json() as McpRpcBody;
  };

  const toolList = await rpc('tools/list');
  const inboxTool = toolList.result?.tools?.find(t => t.name === 'open_tendriller_inbox');
  expect(inboxTool).toBeTruthy();
  const resourceRead = await rpc('resources/read', { uri: 'ui://tendriller/inbox.html' });
  const content = resourceRead.result!.contents![0]!;
  expect(content.text).toContain(ISSUER);
  expect(content.text).toContain('com.google.antigravity/message');
});

it('the tools that replaced a mixed one keep to their half, and a refused argument is named', async () => {
  const f = await hostFixture(), issued = await tokens(f), call = (name: string, args: Record<string, unknown> = {}) => mcpCall(f.settings, issued.access_token, name, args);
  const actions = await call('account_actions_read');
  expect(actions.value).toMatchObject({ delegation: 'scoped', mode: 'review' });
  const asked = await call('account_action_run', { action: 'page.archive', params: { pageId: f.page.id } });
  expect(asked.value.reviewUrl, JSON.stringify(asked.body)).toContain(ISSUER);
  expect((await call('account_actions_read', { request_id: asked.value.request_id ?? asked.value.id })).result.isError, JSON.stringify(asked.value)).not.toBe(true);
  // Legacy combined `account_action` is removed; `account_action_run` requires an action
  expect((await call('account_action')).result.isError).toBe(true);
  expect((await call('account_action_run', { params: {} })).value.message).toContain('action is missing');
  expect((await call('list_pages', { limit: 'many' })).value.message).toContain('--limit needs a number');
  expect((await call('list_tendrils', { cursor: '' })).value).toMatchObject({ code: 'invalid_arguments' });
  expect((await call('archive_page', { page: 'aaaaaaaaaaaa' })).value).toMatchObject({ code: 'not_found', message: 'No such page' });
  expect((await call('list_pages', { colour: 'red' })).value.message).toContain('colour');
  expect((await call('no_such_tool')).value.message).toContain('tools/list');
});

it('tells a connection that may only write nothing of the data a page holds', async t => {
  const f = await hostFixture(), issued = await tokens(f);
  const restore = await inDO(f.page.id, d => ({ OAUTH_CONFIG_JSON: d.env.OAUTH_CONFIG_JSON, OAUTH_SIGNING_JWK: d.env.OAUTH_SIGNING_JWK }));
  await inDO(f.page.id, d => { d.env.OAUTH_CONFIG_JSON = f.settings.OAUTH_CONFIG_JSON; d.env.OAUTH_SIGNING_JWK = f.settings.OAUTH_SIGNING_JWK; });
  t.onTestFinished(() => inDO(f.page.id, d => { Object.assign(d.env, restore); }));
  const applicationId = f.page.application.id;
  const hosted = await hostedOnLog(f, issued, {
    imports: { 'app/notes': "export default { reduce(state) { return { ok: true, state }; }, query(state, asked) { return asked?.query === 'schema' ? { tables: [{ name: 'secrets' }] } : state; } };" },
    topics: { notes: { module: 'app/notes', initialState: { notes: [] } } },
    definition: defineApplication({
      id: applicationId, version: '1',
      commands: { putNote: defineCommand({ description: 'Save a note', topic: 'notes', command: 'putNote', input: { type: 'object', properties: {} } }) },
      queries: { notes: defineQuery({ description: 'List notes', input: { type: 'null' }, topic: 'notes', query: 'notes' }) },
    }),
    capabilities: { read: false, write: true },
  });
  t.onTestFinished(() => hosted.close());
  const described = await mcpCall(f.settings, issued.access_token, 'describe_application', { applicationId });
  const { sqlSchemas, tools, queries } = described.value;
  expect({ sqlSchemas, tools, queries }, JSON.stringify(described.body)).toEqual({ sqlSchemas: {}, tools: [], queries: [] });
  expect(described.value.commands.map((c: { name: string }) => c.name)).toEqual(['putNote']);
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
    { command: 'tendril os ps', route: 'inspect', topic: 'procs' },
    { command: 'tendril os deliver', route: 'send', topic: 'procs' },
  ]);
  expect(described.value.tendrilCommands).toEqual(expect.arrayContaining(['os ps', 'os deliver', 'chat read']));
  await hosted.keyHosted();
  const input = { pid: 'watcher', data: 'ping' };
  expect((await call('page_proc_list')).value.value).toEqual([]);
  const denied = await call('page_proc_signal', { input: { pid: 'watcher', signal: 'SIGTERM' } });
  expect(JSON.stringify(denied.body)).toContain('operation_not_approved');
  // A tool that names its own topic, command or SQL reaches past the approved routes: refused,
  // and `page show` does not offer it
  for (const name of ['os signal', 'os tool', 'data sql', 'data conflicts', 'data events', 'source refs', 'source commit'])
    expect(described.value.tendrilCommands, name).not.toContain(name);
  const raw: [string, Record<string, unknown>][] = [
    ['page_tool_run', { topic: 'procs', command: 'deliver', input: { pid: 'raw', data: 'unapproved' }, preview: false }],
    ['page_tool_run', { topic: 'procs', command: 'signal', input: { pid: 'watcher', signal: 'SIGTERM' } }],
    ['query_sql', { sql: 'SELECT 1' }],
    ['list_conflicts', {}],
    ['read_application_events', {}],
    ['source_refs', {}],
  ];
  for (const [name, rawArgs] of raw) {
    const refused = await call(name, rawArgs);
    expect(JSON.stringify(refused.body), name).toContain('operation_not_approved');
  }
  expect((await call('page_proc_list')).value.value).toEqual([]);
  const args = { route: 'send', input, preview: false, operationId: 'delivery-1' };
  const sent = await call('page_proc_deliver', args);
  expect(sent.value, JSON.stringify(sent.body)).toMatchObject({ materialized: { outcome: 'accepted' } });
  expect((await call('page_proc_deliver', args)).value.opId).toBe(sent.value.opId);
  expect((await call('page_proc_list')).value.value).toEqual([input]);
});

// ── wait_for_messages as an MCP task and live long-poll (server/src/mcp-wait.ts) ──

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
    const body = response.status === 401 ? null : await response.json() as McpRpcBody;
    return { response, body, result: body?.result!, error: body?.error };
  };
  const wait = (args: Record<string, unknown> = {}, options: { tasks?: boolean } = {}) => rpc('tools/call', { name: 'wait_for_messages', arguments: args }, options);
  const get = (taskId: string, token?: string | null) => rpc('tasks/get', { taskId }, { token });
  let n = 0;
  /** The owner's device writes a note (as the owner's account) and pushes it to the page log. */
  const ownerWrites = async () => {
    n++;
    await hosted.owner.app.submit({ operationId: `owner-note-${n}`, updates: [{ topic: 'notes', command: 'putNote', input: { command: 'putNote', arguments: { id: `o${n}`, text: `secret owner text ${n}` } } }] });
    await hosted.owner.app.sync();
  };
  /** Poll `tasks/get` until the task leaves `working`. */
  const settle = async (taskId: string, token?: string | null) => {
    for (let i = 0; i < 100; i++) {
      const polled = await get(taskId, token);
      if (polled.result?.status !== 'working') return polled;
      await new Promise(r => setTimeout(r, 20));
    }
    throw new Error('the wait task stayed working');
  };
  return { f, issued, hosted, applicationId, call, rpc, wait, get, ownerWrites, settle };
}

it('wait_for_messages live long-polls without MCP tasks, and runs as a task with them that completes only on a human write', async t => {
  const w = await waitFixture(t);

  // Advertised on 2026-07-28, and listed
  const discovered = await w.rpc('server/discover', {}, { tasks: false });
  expect(discovered.result.capabilities.extensions).toEqual({ 'io.modelcontextprotocol/tasks': {} });
  const listed = await w.rpc('tools/list', {});
  const tool = listed.result.tools.find((item: { name: string }) => item.name === 'wait_for_messages')!;
  expect(tool.inputSchema.required).toEqual([]);

  // Without the tasks extension: timeoutSeconds: 0 checks immediately and returns a clear continuation nudge
  const legacy = await mcpCall(w.f.settings, w.issued.access_token, 'wait_for_messages', { timeoutSeconds: 0 });
  expect(legacy.result.isError).toBe(false);
  expect(legacy.result.content[0].text).toContain('wait_for_messages');
  expect(legacy.result.structuredContent).toMatchObject({ status: 'timeout', timedOut: true, pageId: w.f.page.id, ownerWrote: false });
  const start = legacy.result.structuredContent.after as string;
  const plain = await w.wait({ timeoutSeconds: 0 }, { tasks: false });
  expect(plain.result).toMatchObject({ resultType: 'complete', isError: false, structuredContent: { status: 'timeout', timedOut: true, ownerWrote: false, after: start } });

  // Live long-poll without MCP tasks wakes up as soon as the owner writes
  const longPollPromise = mcpCall(w.f.settings, w.issued.access_token, 'wait_for_messages', { after: start, timeoutSeconds: 5 });
  await new Promise(resolve => setTimeout(resolve, 60));
  await w.ownerWrites();
  const woke = await longPollPromise;
  expect(woke.result.isError).toBe(false);
  expect(woke.result.structuredContent).toMatchObject({ pageId: w.f.page.id, ownerWrote: true });
  const afterFirst = woke.result.structuredContent.after as string;
  expect(afterFirst).not.toBe(start);

  // With MCP tasks: a working task, no content
  const made = await w.wait({ page: w.f.page.id, after: afterFirst });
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
  // The page now has entries after afterFirst, none the owner's
  expect((await w.wait({ after: afterFirst, timeoutSeconds: 0 }, { tasks: false })).result.structuredContent.ownerWrote).toBe(false);

  // The owner writes: completed, with applicationId, normal tool result and no page content
  await w.ownerWrites();
  const done = await w.settle(taskId);
  expect(done.result).toMatchObject({ resultType: 'complete', taskId, status: 'completed', ttlMs: null });
  expect(done.result.pollIntervalMs).toBeUndefined();
  expect(done.result.result.isError).toBe(false);
  expect(done.result.result.structuredContent).toMatchObject({ pageId: w.f.page.id, ownerWrote: true });
  const text = done.result.result.content[0].text as string;
  expect(text).toContain(`(${w.f.page.id})`);
  expect(text).toContain(`page: "${w.f.page.id}"`);
  expect(text).toContain('tendril chat read');
  expect(text).toContain('wait_for_messages');
  expect(text).not.toContain('secret owner text');
  expect(text).not.toContain('from hosted MCP');
  const next = done.result.result.structuredContent.after as string;
  expect(next).not.toBe(afterFirst);
  expect(text).toContain(`after: "${next}"`);
  // A repeat answers the same, and cancelling an already-completed task returns the completed state gracefully
  const repeat = await w.get(taskId);
  expect(repeat.result).toEqual(done.result);
  const cancelCompleted = await w.rpc('tasks/cancel', { taskId });
  expect(cancelCompleted.response.status).toBe(200);
  expect(cancelCompleted.result).toEqual(done.result);

  // Calling wait_for_messages with an older cursor after the owner already wrote completes immediately without creating a task
  const caughtUp = await w.wait({ after: afterFirst });
  expect(caughtUp.result).toMatchObject({ resultType: 'complete', isError: false, structuredContent: { pageId: w.f.page.id, ownerWrote: true, after: next } });
  expect(caughtUp.result.content[0].text).toContain(`page: "${w.f.page.id}"`);

  // Waiting again after the returned cursor: working until the next owner write
  const again = await w.wait({ after: next });
  expect(again.result.status).toBe('working');
  expect((await w.get(again.result.taskId)).result.status).toBe('working');
  // From the old cursor without tasks, the owner's write is already there
  const old = await w.wait({ after: afterFirst, timeoutSeconds: 0 }, { tasks: false });
  expect(old.result.structuredContent).toMatchObject({ pageId: w.f.page.id, ownerWrote: true });
  expect(old.result.content[0].text).toContain('tendril chat read');
  await w.ownerWrites();
  expect((await w.settle(again.result.taskId)).result.status).toBe('completed');

  // A malformed cursor is refused
  const bad = await w.wait({ after: 'AAAAAAAAAAAAAAAAAAAA' });
  expect(bad.result.isError).toBe(true);
});

it('wait_for_messages works even before the page owner first opens a new page log', async t => {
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
    const body = await response.json() as McpRpcBody;
    return { response, result: body?.result, error: body?.error };
  };

  // Before the owner opens the page (no log yet): wait_for_messages returns a working task, not a 409 error
  const started = await rpc('tools/call', { name: 'wait_for_messages', arguments: {} });
  expect(started.result).toMatchObject({ resultType: 'task', status: 'working' });
  const taskId = started.result!.taskId as string;
  expect((await rpc('tasks/get', { taskId })).result!.status).toBe('working');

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
    privateLog: true, builtins, fetch: ownerFetch, syncIntervalMs: 0,
  });
  t.onTestFinished(() => owner.app.close());
  await owner.background;
  await owner.app.submit({ operationId: 'first-open-write', updates: [{ topic: 'notes', command: 'putNote', input: { command: 'putNote', arguments: { id: 'o1', text: 'hello' } } }] });
  await owner.app.sync();

  const done = await rpc('tasks/get', { taskId });
  expect(done.result).toMatchObject({
    resultType: 'complete', taskId, status: 'completed',
    result: { isError: false, structuredContent: { pageId: f.page.id, ownerWrote: true } },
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

// ── MCP Events: waking a connected assistant (server/src/mcp-events.ts) ──

const HOOK = 'https://chatgpt.com/mcp-events/callback_1', FINAL_META = { 'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/events': {} } } };
const hookSecret = (start: number) => 'whsec_' + btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => start + i)));

/** A private page with the kit's agent chat and a connected assistant, and a receiver for its events. */
async function eventsFixture(t: { onTestFinished(fn: () => unknown): void }) {
  const f = await hostFixture();
  const settings = { ...f.settings, MCP_EVENT_CALLBACK_ORIGINS: 'https://chatgpt.com' }; f.settings = settings;
  const issued = await tokens(f), applicationId = f.page.application.id;
  const names = ['OAUTH_CONFIG_JSON', 'OAUTH_SIGNING_JWK', 'MCP_EVENT_CALLBACK_ORIGINS'] as const;
  const restore = await inDO(f.page.id, d => Object.fromEntries(names.map(name => [name, d.env[name]])));
  await inDO(f.page.id, d => { for (const name of names) d.env[name] = settings[name]; });
  const pipe = agentPipe();
  const hosted = await hostedOnLog(f, issued, {
    imports: { ...pipe.imports, 'app/notes': WAIT_NOTES_MODULE },
    topics: { ...pipe.topics, notes: { module: 'app/notes', initialState: { notes: [] } } },
    definition: defineApplication({ id: applicationId, version: '1', commands: pipe.commands, queries: pipe.queries }),
  });
  type Hook = { headers: Headers; raw: string; body: Record<string, unknown> };
  const received: Hook[] = [], answers: (number | 'echo-wrong')[] = [];
  const passThrough = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).startsWith('https://chatgpt.com/mcp-events/')) return passThrough(input, init);
    const raw = String(init!.body), body = JSON.parse(raw) as Record<string, unknown>;
    received.push({ headers: new Headers(init!.headers), raw, body });
    const answer = answers.shift() ?? 200;
    return new Response(body.type === 'verification' ? JSON.stringify({ challenge: answer === 'echo-wrong' ? 'no' : body.challenge }) : '', { status: answer === 'echo-wrong' ? 200 : answer });
  }) as typeof fetch;
  t.onTestFinished(async () => {
    globalThis.fetch = passThrough;
    await inDO(f.page.id, d => { Object.assign(d.env, restore); });
    await hosted.close();
  });
  const rpc = async (method: string, params: Record<string, unknown> = {}, meta?: object) => {
    const response = await request('/mcp', settings, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + issued.access_token, 'Content-Type': 'application/json', 'Mcp-Protocol-Version': '2026-07-28', 'Mcp-Method': method,
        ...(typeof params.name === 'string' ? { 'Mcp-Name': params.name } : {}) },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { ...params, ...(meta ? { _meta: meta } : {}) } }),
    });
    return await response.json() as McpRpcBody;
  };
  const subscription = (delivery: object = {}) => ({ name: 'page.message', arguments: { applicationId }, delivery: { mode: 'webhook', url: HOOK, secret: hookSecret(0), ...delivery } });
  let n = 0;
  const write = async (topic: string, command: string, args: object) => {
    await hosted.owner.app.submit({ operationId: `owner-${++n}`, updates: [{ topic, command, input: { command, arguments: args } }] });
    await hosted.owner.app.sync();
  };
  const say = (args: object = {}) => write('agent/message', 'agentMessage', { channel: 'chat', to: [], text: 'secret question', ...args });
  /** Let the page's alarm do what is due `ms` from now. Its events, without the challenges. */
  const events = async (ms = 2_000) => {
    // The commit tells the page's object of a write after it has answered, and the object looks at it a second later:
    // wait until it has looked at all there is
    const looked = () => inDO(f.page.id, async d => {
      const logId = pageLogId(d)!, scan = d.db.get<{ logId: string; cursors: Record<string, string> } | null>('mcp_event_scan', null);
      if (scan === null || !d.db.one('SELECT 1 FROM mcp_event_subscriptions WHERE expires_at>? LIMIT 1', d.now())) return true;
      const domains = await logDomains(d, logId), ends = await lastEntryCursors(d, logId, domains);
      return domains.every((domain, i) => scan.cursors[domain] === ends[i]);
    });
    await vi.waitFor(async () => { if (!await looked()) throw new Error('The page has not looked at the last write yet'); }, { timeout: 30_000, interval: 50 });
    await advance(f.page.id, ms);
    await runAlarm(f.page.id);
    return received.filter(hook => hook.body.type !== 'verification');
  };
  /** Which agent answers messages that name nobody: the agent that made the page, until the owner chooses. */
  const makePrimary = () => inDO(f.page.id, d => d.db.set('primary_agent_id', `mcp:${issued.grantId}`));
  await hosted.keyHosted();
  return { f, issued, hosted, applicationId, makePrimary, received, answers, rpc, subscription, say, write, events };
}

async function verifies(hook: { headers: Headers; raw: string }, secret: string): Promise<boolean> {
  const key = await crypto.subtle.importKey('raw', Uint8Array.from(atob(secret.slice(6)), c => c.charCodeAt(0)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${hook.headers.get('webhook-id')}.${hook.headers.get('webhook-timestamp')}.${hook.raw}`));
  return hook.headers.get('webhook-signature')!.split(' ').includes('v1,' + btoa(String.fromCharCode(...new Uint8Array(mac))));
}

it('MCP Events: a message for the assistant on a private page posts one signed event without its text; other writes post none', { timeout: 180_000 }, async t => {
  const e = await eventsFixture(t);
  const discovered = await e.rpc('server/discover');
  expect(discovered.result.capabilities).toMatchObject({ events: {}, extensions: { 'io.modelcontextprotocol/events': {} } });
  expect((await e.rpc('events/list')).result.events).toMatchObject([{ name: 'page.message', delivery: ['webhook'] }]);

  // Written before the subscription: not an event
  await e.say();
  const made = await e.rpc('events/subscribe', { ...e.subscription(), cursor: null });
  expect(made.result, JSON.stringify(made)).toMatchObject({ resultType: 'complete', id: expect.stringMatching(/^sub_[0-9a-f]{32}$/u), cursor: null, truncated: false });
  expect(Date.parse(made.result.refreshBefore)).toBeGreaterThan(Date.now() + 23 * 3_600_000);
  expect(e.received).toHaveLength(1);
  expect(e.received[0]!.body).toEqual({ type: 'verification', challenge: expect.any(String) });
  expect(await verifies(e.received[0]!, hookSecret(0))).toBe(true);
  expect(await e.events()).toEqual([]);

  // Not for this assistant: nobody named while another agent is the primary one, another agent
  // named, the agents' backchannel, a message that wants no reply, app data
  await e.say();
  await e.say({ toHandles: ['somebody-else'] });
  await e.say({ channel: 'agents' });
  await e.say({ expectReply: false });
  await e.write('notes', 'putNote', { id: 'n1', text: 'secret note' });
  expect(await e.events()).toEqual([]);

  // Named, or nobody named on a page where it is the primary agent; close together they are one event
  await e.makePrimary();
  await e.say({ toHandles: ['chatgpt'] });
  await e.say();
  const [first, ...rest] = await e.events();
  expect(rest).toEqual([]);
  expect(first!.body).toEqual({
    eventId: expect.stringMatching(/^evt_[0-9a-f]{32}$/u), name: 'page.message', timestamp: expect.any(String),
    data: { applicationId: e.applicationId, page: e.f.page.id, kind: 'message' }, cursor: null,
  });
  expect(first!.headers.get('webhook-id')).toBe(first!.body.eventId);
  expect(first!.headers.get('x-mcp-subscription-id')).toBe(made.result.id);
  expect(first!.raw).not.toContain('secret');
  expect(await verifies(first!, hookSecret(0))).toBe(true);

  // The assistant's own answer does not wake it, and a later message does
  const answered = await mcpCall(e.f.settings, e.issued.access_token, 'call_application_command', { applicationId: e.applicationId, operationId: 'answer-1',
    command: 'agentMessage', input: { channel: 'chat', to: [], text: 'an answer' } });
  expect(answered.value, JSON.stringify(answered.body)).toMatchObject({ materialized: { outcome: 'accepted' } });
  expect(await e.events()).toHaveLength(1);
  await e.say();
  const second = (await e.events())[1]!;
  expect(second.body.eventId).not.toBe(first!.body.eventId);

  // Unsubscribed: nothing more
  expect((await e.rpc('events/unsubscribe', { name: 'page.message', arguments: { applicationId: e.applicationId }, delivery: { mode: 'webhook', url: HOOK } })).result).toEqual({ resultType: 'complete' });
  await e.say();
  expect(await e.events()).toHaveLength(2);
  expect(await env.ACCOUNTS.prepare('SELECT event_watch_until FROM tendrils WHERE id=?').bind(e.f.page.id).first('event_watch_until')).toBeNull();
});

it('MCP Events: with central access off, any write by a person wakes the assistant', { timeout: 180_000 }, async t => {
  const e = await eventsFixture(t);
  await inDO(e.f.page.id, d => d.db.set('central_access', { state: 'off' }));
  expect((await e.rpc('events/subscribe', e.subscription())).result).toBeDefined();
  await e.write('notes', 'putNote', { id: 'n1', text: 'secret note' });
  expect((await e.events()).map(hook => hook.body.data)).toEqual([{ applicationId: e.applicationId, page: e.f.page.id, kind: 'write' }]);
  const answer = () => mcpCall(e.f.settings, e.issued.access_token, 'call_application_command', { applicationId: e.applicationId, operationId: 'answer-1',
    command: 'agentMessage', input: { channel: 'chat', to: [], text: 'an answer' } });
  // With central access off its keys come from a device of the owner; without them nothing it writes would leave the call
  expect((await answer()).value).toMatchObject({ code: 'page_not_open_yet' });
  await e.hosted.owner.app.sync();
  const answered = await answer();
  expect(answered.value).toMatchObject({ materialized: { outcome: 'accepted' } });
  expect(await e.events()).toHaveLength(1);
});

it('MCP Events: failed deliveries are repeated and then given up, and a new secret signs beside the old one', { timeout: 180_000 }, async t => {
  const e = await eventsFixture(t);
  await e.makePrimary();
  await e.rpc('events/subscribe', e.subscription());
  e.answers.push(500, 500);
  await e.say();
  const [first] = await e.events();
  expect((await e.events(1_000))).toHaveLength(1);
  const again = (await e.events(5_000))[1]!;
  expect(again.body).toEqual(first!.body);
  expect(again.headers.get('webhook-id')).toBe(first!.headers.get('webhook-id'));

  // A message after an attempt gets its own ids: a receiver that took the first would drop a repeat
  await e.say();
  await e.events(1_000);
  expect((await e.rpc('events/subscribe', e.subscription({ secret: hookSecret(64) }))).result).toBeDefined();
  // A renewal does not ask the callback again
  expect(e.received.filter(hook => hook.body.type === 'verification')).toHaveLength(1);
  const next = (await e.events(30_000))[2]!;
  expect(next.body.eventId).not.toBe(first!.body.eventId);
  expect(await verifies(next, hookSecret(0))).toBe(true);
  expect(await verifies(next, hookSecret(64))).toBe(true);

  // Five attempts at most; 410 refuses one event, not the subscription
  e.answers.push(500, 500, 500, 500, 500);
  await e.say();
  for (const ms of [2_000, 6_000, 31_000, 121_000, 481_000, 600_000]) await e.events(ms);
  expect(await e.events()).toHaveLength(8);
  e.answers.push(410);
  await e.say();
  await e.events();
  expect(await e.events(600_000)).toHaveLength(9);
  await e.say();
  expect(await e.events()).toHaveLength(10);
});

it('MCP Events: the final protocol gets its own message id, its error codes and a last word when access ends', { timeout: 180_000 }, async t => {
  const e = await eventsFixture(t);
  const refusals: [object, object | undefined, number][] = [
    [e.subscription({ url: 'https://elsewhere.example/hook' }), FINAL_META, -32024],
    [e.subscription({ url: 'http://chatgpt.com/hook' }), FINAL_META, -32602],
    [e.subscription({ secret: 'whsec_short' }), FINAL_META, -32602],
    [e.subscription({ mode: 'poll' }), FINAL_META, -32026],
    [{ ...e.subscription(), name: 'page.other' }, FINAL_META, -32023],
    [{ ...e.subscription(), arguments: { applicationId: 'f'.repeat(64) } }, FINAL_META, -32024],
    [{ ...e.subscription(), arguments: {} }, undefined, -32602],
  ];
  for (const [params, meta, code] of refusals) expect((await e.rpc('events/subscribe', params as Record<string, unknown>, meta)).error?.code, JSON.stringify(params)).toBe(code);
  expect(e.received).toEqual([]);
  e.answers.push('echo-wrong', 'echo-wrong');
  expect((await e.rpc('events/subscribe', e.subscription())).error).toMatchObject({ code: -32015, data: { reason: 'challenge_failed' } });
  expect((await e.rpc('events/subscribe', e.subscription(), FINAL_META)).error).toMatchObject({ code: -32027, data: { reason: 'challenge_failed' } });

  await e.makePrimary();
  expect((await e.rpc('events/subscribe', e.subscription(), FINAL_META)).result).toBeDefined();
  await e.say();
  const [event] = await e.events();
  expect(event!.headers.get('webhook-id')).toMatch(/^msg_[0-9a-f]{32}$/u);
  expect(event!.headers.get('webhook-id')!.slice(4)).not.toBe((event!.body.eventId as string).slice(4));

  // The owner disconnects the assistant
  const gone = await request(e.f.page.page_url + `_tendril/mcp/${e.issued.grantId}`, e.f.settings, { method: 'DELETE', headers: e.hosted.pageOwner });
  expect(gone.status).toBe(200);
  await e.say();
  const all = await e.events();
  expect(all.slice(1).map(hook => hook.body)).toEqual([{ type: 'terminated', error: { code: -32024, message: 'Forbidden', data: { reason: 'access_ended' } } }]);
  expect(await inDO(e.f.page.id, d => d.db.one('SELECT COUNT(*) AS n FROM mcp_event_subscriptions'))).toEqual({ n: 0 });
});

it('MCP Events are not offered until the operator names callback origins', async t => {
  const f = await hostFixture(), issued = await tokens(f);
  const call = async (method: string) => (await (await jsonPost('/mcp', { jsonrpc: '2.0', id: 1, method, params: {} }, f.settings, issued.access_token)).json()) as McpRpcBody;
  expect((await call('initialize')).result!.capabilities).toEqual({ tools: {}, resources: {} });
  expect((await call('events/list')).error).toBeDefined();
});

it('a linked connection waits on any page the account owns, with no per-page connection and no content', async t => {
  const w = await waitFixture(t), page = w.f.page.id;
  // Another connection of the same account, which no page was ever connected to
  const linked = await tokens(w.f), token = linked.access_token;
  const call = (name: string, args: Record<string, unknown>, options: { tasks?: boolean } = {}) => w.rpc('tools/call', { name, arguments: args }, { token, ...options });
  const wait = (args: Record<string, unknown>, options?: { tasks?: boolean }) => call('wait_for_messages', args, options);
  expect((await wait({})).result.content[0].text).toContain('Pass `page`');

  const made = await wait({ page });
  expect(made.result).toMatchObject({ resultType: 'task', status: 'working', pollIntervalMs: 5000 });
  const taskId = made.result.taskId as string;
  expect(taskId.length).toBeLessThanOrEqual(128);
  // An agent's write is not a person's
  await w.call('call_application_command', { command: 'putNote', input: { id: 'h1', text: 'from hosted MCP' }, operationId: 'hosted-1' });
  expect((await w.get(taskId, token)).result.status).toBe('working');
  await w.ownerWrites();
  const done = await w.settle(taskId, token);
  expect(done.result).toMatchObject({ status: 'completed', result: { isError: false, structuredContent: { status: 'activity', pageId: page, ownerWrote: true, access: 'activity-only' } } });
  expect(done.result.result.content[0].text).toContain(`tendril listen ${page}`);
  expect(JSON.stringify(done.body)).not.toContain('secret owner text');
  const after = done.result.result.structuredContent.after as string;
  expect(done.result.result.content[0].text).toContain(`wait_for_messages(page: "${page}", after: "${after}")`);
  expect((await w.get(taskId, token)).result).toEqual(done.result);

  // Clients without tasks long-poll the same way
  const idle = await wait({ page, after, timeoutSeconds: 0 }, { tasks: false });
  expect(idle.result.structuredContent).toMatchObject({ status: 'timeout', timedOut: true, pageId: page, ownerWrote: false, access: 'activity-only', after });
  await w.ownerWrites();
  expect((await wait({ page, after, timeoutSeconds: 0 }, { tasks: false })).result.structuredContent).toMatchObject({ status: 'activity', ownerWrote: true });
  // The connection that takes part in the page keeps its full wait when it names the page
  expect((await w.wait({ page, timeoutSeconds: 0 }, { tasks: false })).result.structuredContent).toMatchObject({ pageId: page, messages: expect.any(Array) });

  // It learned nothing else: it is no participant and holds no keys
  expect((await call('read', { page, command: 'tendril chat read' })).result.isError).toBe(true);
  expect((await call('change', { page, command: 'tendril chat send hello' })).result.isError).toBe(true);
  expect(await inDO(page, d => d.db.all('SELECT grant_id FROM mcp_connections').length)).toBe(1);

  // The task belongs to its grant and cannot pass for a connected one
  const next = (await wait({ page })).result.taskId as string;
  expect((await w.get(next)).error?.code).toBe(-32602);
  expect((await w.get(next.replace(/^tw2/u, 'tw1'), token)).error?.code).toBe(-32602);
  // Somebody else's page is not there; a page that changes hands ends the wait
  const foreign = await create();
  expect((await wait({ page: foreign.id })).result.content[0].text).toContain('page_not_owned');
  await env.ACCOUNTS.prepare('UPDATE tendrils SET owner_account=? WHERE id=?').bind(foreign.account!, page).run();
  expect((await w.get(next, token)).result).toMatchObject({ status: 'failed', error: { data: { code: 'page_not_owned' } } });
});

it('a token narrowed after a wait began no longer follows it', async t => {
  const w = await waitFixture(t), linked = await tokens(w.f);
  const made = await w.rpc('tools/call', { name: 'wait_for_messages', arguments: { page: w.f.page.id } }, { token: linked.access_token });
  const taskId = made.result.taskId as string;
  let refresh = linked.refresh_token;
  for (const scope of ['tendrils:list', 'tendrils:list']) {
    const answer = await serviceForm('/oauth/token', { grant_type: 'refresh_token', refresh_token: refresh, client_id: 'chatgpt', resource: RESOURCE, scope }, w.f.settings);
    expect(answer.status, await answer.clone().text()).toBe(200);
    const narrow = await answer.json() as { access_token: string; refresh_token: string };
    refresh = narrow.refresh_token;
    expect((await w.get(taskId, narrow.access_token)).result).toMatchObject({ status: 'failed', error: { data: { code: 'insufficient_scope' } } });
  }
});

it('a long-poll on an owned page tells nothing once its grant is revoked', async t => {
  const w = await waitFixture(t), linked = await tokens(w.f), page = w.f.page.id;
  const args = { page, after: (await inDO(page, d => startOwnerWait(d, {}))).after, timeoutSeconds: 20 };
  const waiting = w.rpc('tools/call', { name: 'wait_for_messages', arguments: args }, { token: linked.access_token, tasks: false });
  await new Promise(resolve => setTimeout(resolve, 500));
  expect((await serviceForm('/oauth/revoke', { client_id: 'chatgpt', token: linked.refresh_token, token_type_hint: 'refresh_token' }, w.f.settings)).status).toBe(200);
  await w.ownerWrites();
  const answer = JSON.stringify((await waiting).body);
  expect(answer).toContain('authorization_revoked');
  expect(answer).not.toContain('ownerWrote');
});

it('a wait leaves the page idle, ends on the write, and uses no hosted calls', async t => {
  const w = await waitFixture(t), page = w.f.page.id;
  // The month's calls are spent
  const period = new Date().toISOString().slice(0, 7), spent = PLANS.free.quotas.mcpCallsPerMonth!;
  await env.ACCOUNTS.prepare(`INSERT INTO usage_periods (account_id, period, mcp_calls, media_bytes, updated_at) VALUES (?1, ?2, ?3, 0, 0)
    ON CONFLICT(account_id, period) DO UPDATE SET mcp_calls=?3`).bind(w.f.subject, period, spent).run();
  expect(JSON.stringify((await w.call('agents_list')).body)).toContain('quota_exceeded');

  // Count what the page's object reads and writes in R2 while a wait is open
  const files = { used: 0 };
  const real = await inDO(page, d => { const held = d.env.FILES; d.env.FILES = new Proxy(held, { get(target, name) {
    const value = Reflect.get(target, name); return typeof value === 'function' ? (...args: unknown[]) => { files.used++; return value.apply(target, args); } : value;
  } }); return held; });
  t.onTestFinished(() => inDO(page, d => { d.env.FILES = real; }));
  const sockets = () => inDO(page, d => d.ctx.getWebSockets('mcp-wait').filter(ws => ws.readyState === WebSocket.OPEN).length);
  for (const args of [{ timeoutSeconds: 40 }, { page, timeoutSeconds: 40 }]) {
    const waiting = w.wait(args, { tasks: false });
    await expect.poll(sockets, { timeout: 5_000 }).toBe(1);
    // Once the anchoring that follows a write is done, nothing runs
    await expect.poll(async () => {
      const before = files.used;
      await new Promise(resolve => setTimeout(resolve, 3_000));
      return files.used - before;
    }, { timeout: 20_000 }).toBe(0);
    const wrote = Date.now();
    await w.ownerWrites();
    expect((await waiting).result.structuredContent).toMatchObject({ pageId: page, ownerWrote: true });
    expect(Date.now() - wrote).toBeLessThan(5_000);
    await expect.poll(sockets, { timeout: 5_000 }).toBe(0);
  }
  expect((await w.wait()).result).toMatchObject({ resultType: 'task', status: 'working' });
  expect(await env.ACCOUNTS.prepare('SELECT mcp_calls FROM usage_periods WHERE account_id=? AND period=?').bind(w.f.subject, period).first('mcp_calls')).toBe(spent);
});

it('a wait goes on past more agent writes than one scan reads', async t => {
  const w = await waitFixture(t), page = w.f.page.id;
  const start = (await inDO(page, d => startOwnerWait(d, {}))).after;
  for (const id of ['h1', 'h2', 'h3']) await w.call('call_application_command', { command: 'putNote', input: { id, text: 'from hosted MCP' }, operationId: `hosted-${id}` });
  await w.ownerWrites();
  let after = start, seen: Awaited<ReturnType<typeof startOwnerWait>> | null = null;
  for (let i = 0; i < 40 && !seen?.ownerWrote; i++) { seen = await inDO(page, d => startOwnerWait(d, { after }, 1)); after = seen.after; }
  expect(seen).toMatchObject({ ownerWrote: true });
  expect(after).not.toBe(start);
});

it('a wait on an owned page needs the scope that lists pages, and a cancel holds', async t => {
  const w = await waitFixture(t), page = w.f.page.id;
  const reader = await tokens(w.f, 'applications:read');
  const refused = await w.rpc('tools/call', { name: 'wait_for_messages', arguments: { page } }, { token: reader.access_token });
  expect(JSON.stringify(refused.body)).toContain('insufficient_scope');
  const linked = await tokens(w.f), options = { token: linked.access_token };
  const task = (await w.rpc('tools/call', { name: 'wait_for_messages', arguments: { page } }, options)).result.taskId as string;
  expect((await w.rpc('tasks/cancel', { taskId: task }, options)).result.status).toBe('cancelled');
  await w.ownerWrites();
  expect((await w.get(task, linked.access_token)).result.status).toBe('cancelled');
  // Paranoid mode turns hosted MCP off, this wait included
  await w.hosted.owner.app.setAdmissionMode('approval');
  expect(JSON.stringify((await w.rpc('tools/call', { name: 'wait_for_messages', arguments: { page } }, options)).body)).toContain('paranoid_hosted_mcp');
});

it('narrow OAuth tokens reach account commands without applications:* scopes, while page operations still enforce theirs', async () => {
  const f = await hostFixture();
  const listOnly = await tokens(f, 'tendrils:list');
  const listTools = ((await (await jsonPost('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }, f.settings, listOnly.access_token)).json() as { result: { tools: { name: string }[] } }).result.tools).map(t => t.name);
  expect(listTools).toEqual(['read', 'tendril_guide', 'get_profile', 'open_tendriller_inbox']);
  const listedPages = await mcpCall(f.settings, listOnly.access_token, 'list_pages', {});
  expect(listedPages.result.isError).not.toBe(true);
  expect(Array.isArray(listedPages.value.pages)).toBe(true);
  const deniedManage = await jsonPost('/mcp', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'manage', arguments: { command: 'tendril page archive aaaaaaaaaaaa' } } }, f.settings, listOnly.access_token);
  expect(JSON.stringify(await deniedManage.json())).toContain('insufficient_scope');

  // A token with only tendrils:create + tendrils:list (as in first-app registration) runs manage/change account commands,
  // but still cannot run page operations requiring applications:read / applications:write.
  const createOnly = await tokens(f, 'tendrils:create tendrils:list');
  const createTools = ((await (await jsonPost('/mcp', { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} }, f.settings, createOnly.access_token)).json() as { result: { tools: { name: string }[] } }).result.tools).map(t => t.name);
  expect(createTools).toEqual(['read', 'change', 'manage', 'tendril_guide', 'get_profile', 'open_tendriller_inbox']);
  const created = await mcpCall(f.settings, createOnly.access_token, 'create_page', { name: 'Narrow Scope Page' });
  expect(created.result.isError, JSON.stringify(created.body)).not.toBe(true);
  expect(created.value.id).toMatch(/^[a-z2-7]{12}$/u);
  const archived = await mcpCall(f.settings, createOnly.access_token, 'archive_page', { page: created.value.id });
  expect(archived.result.isError, JSON.stringify(archived.body)).not.toBe(true);
  const kp = await createSigningIdentity();
  const reg = await mcpCall(f.settings, createOnly.access_token, 'register_agent', { handle: 'narrow-agent', publicKey: base64url(hexToBytes(kp.publicKey)), wrapKey: '1a'.repeat(1184) });
  expect(reg.result.isError, JSON.stringify(reg.body)).not.toBe(true);
  expect(reg.value.agent.handle).toBe('narrow-agent');
  const deniedPageRead = await jsonPost('/mcp', { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'read', arguments: { command: 'tendril data query notes', page: created.value.id } } }, f.settings, createOnly.access_token);
  expect(JSON.stringify(await deniedPageRead.json())).toMatch(/application_not_connected|insufficient_scope/u);
});
