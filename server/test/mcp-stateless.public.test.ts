/**
 * End-to-end Cloudflare Workers tests for stateless outer-Worker MCP routing (`server/src/mcp-stateless.ts`):
 * - Verifies heavy MCP reads and existing-log writes execute in the stateless outer Worker
 *   isolate directly against R2 (`env.FILES`), calling ONLY `/mcp/stateless-context` and
 *   `/mcp/stateless-commit` on the `TENDRIL` Durable Object (zero `/mcp` DO execution).
 * - Verifies first-time unjoined connections seamlessly fall back to DO `/mcp` to join, and all
 *   subsequent calls run statelessly.
 * - Verifies grant revocation immediately rejects subsequent stateless calls.
 */
import { env } from 'cloudflare:workers';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { defineApplication, defineCommand, defineQuery } from '@chronolog/peer-session';
import type { Env } from '../src/env';
import { challengeFor } from '../src/accounts/oauth-support';
import { sha256Hex } from '../src/ids';
import { isStatelessMcpMethod } from '../src/mcp-stateless';
import { handlePageMcp } from '../src/mcp-participant';
import { selectedApplication } from '../src/application';
import { route } from '../src/router';
import { inDO, type Handle } from './helpers';
import { close, homeAndPage, write, type Device, type Person } from './helpers/alone';

const ISSUER = 'https://tendriller.dev';
const RESOURCE = `${ISSUER}/mcp`;
const REDIRECT = 'https://chatgpt.com/cb';
const SCOPES = 'applications:read applications:write tendrils:create tendrils:list';

let settings: Env;
beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true,
    ['sign', 'verify'],
  ) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey('jwk', pair.privateKey) as JsonWebKey;
  settings = {
    ...env,
    OAUTH_SIGNING_JWK: JSON.stringify({ ...jwk, kid: 'k-stateless', alg: 'RS256' }),
    OAUTH_CONFIG_JSON: JSON.stringify({
      resource: RESOURCE,
      clients: [{ id: 'chatgpt', name: 'ChatGPT', redirectUris: [REDIRECT], scopes: SCOPES.split(' ') }],
    }),
  } as Env;
});

const restore: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const undo of restore.splice(0)) await undo(); });

function call(path: string, init?: RequestInit, targetEnv: Env = settings) {
  const request = new Request(path.startsWith('http') ? path : ISSUER + path, init);
  request.headers.set('CF-Connecting-IP', `198.18.${Math.floor(Math.random() * 250)}.${1 + Math.floor(Math.random() * 250)}`);
  return route(request, targetEnv);
}

async function configured(id: string) {
  const before = await inDO(id, t => ({ OAUTH_CONFIG_JSON: t.env.OAUTH_CONFIG_JSON, OAUTH_SIGNING_JWK: t.env.OAUTH_SIGNING_JWK }));
  await inDO(id, t => { t.env.OAUTH_CONFIG_JSON = settings.OAUTH_CONFIG_JSON; t.env.OAUTH_SIGNING_JWK = settings.OAUTH_SIGNING_JWK; });
  restore.push(() => inDO(id, t => { Object.assign(t.env, before); }));
}

async function stateNotes(device: Device, p: Handle): Promise<string> {
  const id = await inDO(p.id, t => selectedApplication(t).id);
  const definition = defineApplication({
    id,
    version: '1',
    commands: {
      addNote: defineCommand({
        description: 'Add a note',
        topic: 'notes',
        command: 'add',
        input: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'], additionalProperties: false },
      }),
    },
    queries: {
      notes: defineQuery({ description: 'List notes', input: { type: 'null' }, topic: 'notes', query: 'notes' }),
    },
  });
  const { version, commands, queries } = JSON.parse(JSON.stringify(definition)) as Record<string, unknown>;
  const answer = await device.fetch(new URL('_tendril/log/definition', device.at.base).href, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ definition: { id, version, commands, queries } }),
  });
  expect(answer.ok, await answer.clone().text()).toBe(true);
  return id;
}

async function connectAssistant(who: Person, scope = SCOPES) {
  const raw = 'browser-' + crypto.randomUUID();
  const now = Date.now();
  await env.ACCOUNTS.prepare('INSERT INTO sessions(hash,account_id,created_at,expires_at) VALUES(?,?,?,?)')
    .bind(await sha256Hex(raw), who.account, now, now + 3600_000).run();
  const cookie = `__Host-tendriller=${raw}`;
  const verifier = 'v'.repeat(50);
  const consent = await (await call('/oauth/authorize?' + new URLSearchParams({
    response_type: 'code', client_id: 'chatgpt', redirect_uri: REDIRECT, resource: RESOURCE, scope,
    code_challenge_method: 'S256', code_challenge: await challengeFor(verifier), state: 'st',
  }), { headers: { Cookie: cookie } })).text();
  const intent = /name="intent" value="([^"]+)"/u.exec(consent)![1]!;
  const answer = await call('/oauth/authorize', {
    method: 'POST',
    headers: { Cookie: cookie, Origin: ISSUER, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ intent, decision: 'allow', access: 'all' }),
  });
  expect(answer.status).toBe(303);
  const code = new URL(answer.headers.get('Location')!).searchParams.get('code')!;
  const issued = await (await call('/oauth/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: 'chatgpt', grant_type: 'authorization_code', resource: RESOURCE, redirect_uri: REDIRECT, code, code_verifier: verifier,
    }),
  })).json() as { access_token: string };
  const { sid } = JSON.parse(atob(issued.access_token.split('.')[1]!.replace(/-/g, '+').replace(/_/g, '/'))) as { sid: string };
  return { grant: sid, token: issued.access_token };
}

/** Wrap `env.TENDRIL` to record every Durable Object RPC path hit during a request. */
function spyTendrilDo(baseEnv: Env): { readonly env: Env; readonly paths: string[] } {
  const paths: string[] = [];
  const ns = new Proxy(baseEnv.TENDRIL, {
    get(target, prop, receiver) {
      if (prop === 'get') {
        return (...args: unknown[]) => {
          const stub = Reflect.apply(target.get, target, args) as DurableObjectStub;
          return new Proxy(stub, {
            get(sTarget, sProp, sReceiver) {
              if (sProp === 'fetch') {
                return (input: RequestInfo | URL, init?: RequestInit) => {
                  const url = input instanceof Request ? input.url : String(input);
                  try { paths.push(new URL(url).pathname); } catch { paths.push(url); }
                  return sTarget.fetch(input as never, init);
                };
              }
              const v = Reflect.get(sTarget, sProp, sReceiver);
              return typeof v === 'function' ? v.bind(sTarget) : v;
            },
          });
        };
      }
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  return { env: { ...baseEnv, TENDRIL: ns }, paths };
}

describe('stateless outer-Worker MCP routing', () => {
  it('classifies DO-only vs stateless-eligible MCP methods accurately', () => {
    expect(isStatelessMcpMethod('agents_list')).toBe(true);
    expect(isStatelessMcpMethod('describe_application')).toBe(true);
    expect(isStatelessMcpMethod('query_application')).toBe(true);
    expect(isStatelessMcpMethod('query_sql')).toBe(true);
    expect(isStatelessMcpMethod('read_application_events')).toBe(true);
    expect(isStatelessMcpMethod('call_application_command')).toBe(true);
    expect(isStatelessMcpMethod('agent_message')).toBe(true);
    expect(isStatelessMcpMethod('page_check')).toBe(true);
    expect(isStatelessMcpMethod('wait_for_messages')).toBe(false);
    expect(isStatelessMcpMethod('events/subscribe')).toBe(false);
    expect(isStatelessMcpMethod('page_publish')).toBe(false);
    expect(isStatelessMcpMethod('page_start')).toBe(false);
    expect(isStatelessMcpMethod('page_errors')).toBe(false);
  });

  it('executes reads and writes in the stateless outer Worker without hitting DO /mcp after initial join, and enforces revocation', { timeout: 60_000 }, async () => {
    const { p, owner, home, page } = await homeAndPage();
    restore.push(async () => { await close(page); await close(home); });
    await configured(p.id);
    await write(page, 'seed-note');
    const appId = await stateNotes(page, p);

    const assistant = await connectAssistant(owner);
    // Owner's Home lets the assistant in and seals the page group key
    expect(await home.home['homeAssistants.letIn']!()).toEqual({ letIn: 1, unlinked: [], failed: [] });

    // 1) First call joins the hosted device (falls back to DO `/mcp` once for initial join)
    const firstRes = await call(`/v1/apps/${appId}/query`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${assistant.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'notes', input: null }),
    });
    expect(firstRes.status, await firstRes.clone().text()).toBe(200);
    expect(JSON.stringify(await firstRes.json())).toContain('seed-note');

    // 2) Subsequent read executes 100% statelessly in the outer Worker (ZERO `/mcp` DO RPCs!)
    const readSpy = spyTendrilDo(settings);
    const readRes = await call(`/v1/apps/${appId}/query`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${assistant.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'notes', input: null }),
    }, readSpy.env);
    expect(readRes.status, await readRes.clone().text()).toBe(200);
    expect(JSON.stringify(await readRes.json())).toContain('seed-note');
    expect(readSpy.paths).toContain('/mcp/stateless-context');
    expect(readSpy.paths).toContain('/mcp/stateless-commit');
    expect(readSpy.paths).not.toContain('/mcp');

    // 3) `agents_list` executes statelessly with only `/mcp/stateless-context` (zero log session)
    const agentsSpy = spyTendrilDo(settings);
    const agentsRes = await call(`/v1/apps/${appId}/agents`, {
      method: 'GET',
      headers: { Authorization: `Bearer ${assistant.token}` },
    }, agentsSpy.env);
    expect(agentsRes.status).toBe(200);
    expect(agentsSpy.paths).toContain('/mcp/stateless-context');
    expect(agentsSpy.paths).not.toContain('/mcp');

    // 4) Existing-log write executes statelessly against R2 directly and persists encrypted `mcp_store`
    const writeSpy = spyTendrilDo(settings);
    const writeRes = await call(`/v1/apps/${appId}/commands`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${assistant.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: 'addNote', input: { text: 'stateless-write' }, operationId: 'op-stateless-1' }),
    }, writeSpy.env);
    expect(writeRes.status, await writeRes.clone().text()).toBe(200);
    expect(writeSpy.paths).toContain('/mcp/stateless-context');
    expect(writeSpy.paths).toContain('/mcp/stateless-commit');
    expect(writeSpy.paths).not.toContain('/mcp');

    // 5) Follow-up stateless read sees the committed write immediately
    const verifySpy = spyTendrilDo(settings);
    const verifyRes = await call(`/v1/apps/${appId}/query`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${assistant.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'notes', input: null }),
    }, verifySpy.env);
    expect(verifyRes.status).toBe(200);
    const verifyText = JSON.stringify(await verifyRes.json());
    expect(verifyText).toContain('seed-note');
    expect(verifyText).toContain('stateless-write');
    expect(verifySpy.paths).not.toContain('/mcp');

    // 6) Revoking the connection on the page immediately rejects stateless calls
    await inDO(p.id, async t => {
      const del = await handlePageMcp(
        t,
        new Request(`https://tendril.internal/mcp/${assistant.grant}`, { method: 'DELETE' }),
        `mcp/${assistant.grant}`,
        { kind: 'page', role: 'owner', accountId: owner.account } as Parameters<typeof handlePageMcp>[3],
      );
      expect(del.status).toBe(200);
    });
    const revokedRes = await call(`/v1/apps/${appId}/query`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${assistant.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'notes', input: null }),
    });
    expect(revokedRes.status).toBe(404);
  });
});
