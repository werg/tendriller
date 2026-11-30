import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { create, inDO } from './helpers';
import { createVersion, storeContent } from '../src/files';
import { sha256Hex } from '../src/ids';
import { remixExistingPage } from '../src/owner-pages';
import { route } from '../src/router';
import { publicBase } from '../src/urls';

describe('Public cross-account forking & 24h ephemeral tryout lifecycle', () => {
  it('allocates a 24h ephemeral fork for a visitor on an open_readers page, exposes ephemeralExpiresAt, and promotes to permanent via keep', async () => {
    const h = await create();
    const htmlBytes = new TextEncoder().encode('<!doctype html><h1>Public Starter</h1>');
    const cfgBytes = new TextEncoder().encode(JSON.stringify({ applicationId: h.application.id, page_url: h.page_url }));
    const htmlHash = await sha256Hex(htmlBytes);
    const cfgHash = await sha256Hex(cfgBytes);

    await inDO(h.id, async t => {
      await storeContent(t, htmlBytes.slice().buffer, 'text/html');
      await storeContent(t, cfgBytes.slice().buffer, 'application/json');
      await createVersion(t, new Map([
        ['index.html', { path: 'index.html', hash: htmlHash, type: 'text/html', size: htmlBytes.byteLength }],
        ['configuration.json', { path: 'configuration.json', hash: cfgHash, type: 'application/json', size: cfgBytes.byteLength }],
      ]), null, 'test', { entry: 'index.html', beforeCommit: async () => {}, commit() {} });
      t.db.set('open_readers', true);
    });

    // Unsigned-in GET /fork redirects cleanly through /auth?next=...
    const unauth = await route(new Request(`${publicBase(env)}/fork?from=${h.id}&ephemeral=1`), env, { waitUntil() {}, passThroughOnException() {} } as any);
    expect(unauth.status).toBe(302);
    expect(unauth.headers.get('Location')).toContain(`/auth?next=${encodeURIComponent(`/fork?from=${h.id}&ephemeral=1`)}`);

    // Visitor allocates a real private 24h ephemeral fork under their own account
    const visitorId = 'acct_visitor_fork_1';
    await env.ACCOUNTS.prepare('INSERT OR IGNORE INTO accounts (id, email, created_at) VALUES (?, ?, ?)').bind(visitorId, 'visitor@example.com', Date.now()).run();
    const before = Date.now();
    const ephemeralFork = await remixExistingPage(env, visitorId, h.id, {
      name: 'Visitor Tryout',
      ephemeral: true,
    });
    expect(ephemeralFork.id).not.toBe(h.id);
    expect(typeof ephemeralFork.ephemeral_expires_at).toBe('number');
    expect(ephemeralFork.ephemeral_expires_at!).toBeGreaterThan(before + 23 * 3_600_000);

    // Verify configuration.json carries ephemeralExpiresAt and DO expiresAt() matches
    const state = await inDO(ephemeralFork.id, t => ({
      owner: t.db.get<string>('owner_account', ''),
      expiresAt: t.expiresAt(),
      ephemeralMeta: t.db.get<number | null>('ephemeral_expires_at', null),
      cfgFile: t.db.one<{ hash: string }>('SELECT hash FROM version_files WHERE version = 1 AND path = ?', 'configuration.json'),
    }));
    expect(state.owner).toBe(visitorId);
    expect(state.ephemeralMeta).toBe(ephemeralFork.ephemeral_expires_at);
    expect(state.expiresAt).toBe(ephemeralFork.ephemeral_expires_at);

    const cfgObj = await env.FILES.get(`t/${ephemeralFork.id}/files/${state.cfgFile!.hash}`);
    const parsedCfg = JSON.parse(await cfgObj!.text()) as { ephemeralExpiresAt?: number; applicationId: string };
    expect(parsedCfg.ephemeralExpiresAt).toBe(ephemeralFork.ephemeral_expires_at);
    expect(parsedCfg.applicationId).toBe(ephemeralFork.application.id);

    // Non-owner cannot keep someone else's ephemeral fork
    const deniedKeep = await env.TENDRIL.get(env.TENDRIL.idFromName(ephemeralFork.id)).fetch(new Request('https://tendril.internal/account/keep', {
      method: 'POST',
      headers: { 'x-account-id': 'acct_other_user' },
    }));
    expect(deniedKeep.status).toBe(403);

    // Owner promotes ephemeral fork to permanent in place via keep
    const keptRes = await env.TENDRIL.get(env.TENDRIL.idFromName(ephemeralFork.id)).fetch(new Request('https://tendril.internal/account/keep', {
      method: 'POST',
      headers: { 'x-account-id': visitorId },
    }));
    expect(keptRes.status).toBe(200);
    expect(await keptRes.json()).toEqual({ ok: true, id: ephemeralFork.id, permanent: true, wasEphemeral: true });

    const afterKeep = await inDO(ephemeralFork.id, t => ({
      ephemeralMeta: t.db.get<number | null>('ephemeral_expires_at', null),
      expiresAt: t.expiresAt(),
    }));
    expect(afterKeep.ephemeralMeta).toBeNull();
    expect(afterKeep.expiresAt).toBeNull();

    // Idempotent second keep
    const secondKeep = await env.TENDRIL.get(env.TENDRIL.idFromName(ephemeralFork.id)).fetch(new Request('https://tendril.internal/account/keep', {
      method: 'POST',
      headers: { 'x-account-id': visitorId },
    }));
    expect(secondKeep.status).toBe(200);
    expect(await secondKeep.json()).toEqual({ ok: true, id: ephemeralFork.id, permanent: true, wasEphemeral: false });
  });

  it('advertises all 5 git-less source_* tools on Hosted MCP tools/list', async () => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
    const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey) as JsonWebKey;
    const mcpEnv = {
      ...env,
      OAUTH_CONFIG_JSON: JSON.stringify({
        resource: `${publicBase(env)}/mcp`,
        clients: [{ id: 'test-client', name: 'Test', redirectUris: ['https://example.com/cb'], scopes: ['applications:read'] }],
      }),
      OAUTH_SIGNING_JWK: JSON.stringify({ ...privateJwk, kid: 'signing-1', alg: 'ES256' }),
    };
    const res = await route(new Request(`${publicBase(env)}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }), mcpEnv, { waitUntil() {}, passThroughOnException() {} } as any);
    expect(res.status).toBe(200);
    const body = await res.json() as { result?: { tools?: { name: string }[] } };
    const names = (body.result?.tools ?? []).map(t => t.name);
    for (const expected of ['source_tree', 'source_read', 'source_log', 'source_diff', 'source_commit']) {
      expect(names).toContain(expected);
    }
  });
});
