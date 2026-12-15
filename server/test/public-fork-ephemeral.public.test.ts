import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { advance, create, inDO, runAlarm } from './helpers';
import { createVersion, storeContent } from '../src/files';
import { sha256Hex } from '../src/ids';
import { storedFileObject } from '../src/shared-files';
import { allocateFork } from '../src/owner-pages';
import { archivePage, bulkLifecycle, keepPage, setPinned } from '../src/page-lifecycle';
import { route } from '../src/router';
import { publicBase } from '../src/urls';

const DAY = 24 * 3_600_000;

async function publicSource() {
  const h = await create();
  const htmlBytes = new TextEncoder().encode('<!doctype html><h1>Public Starter</h1>');
  const cfgBytes = new TextEncoder().encode(JSON.stringify({ applicationId: h.application.id, page_url: h.page_url, pageId: h.id, feature: 'kept' }));
  await inDO(h.id, async t => {
    await storeContent(t, htmlBytes.slice().buffer, 'text/html');
    await storeContent(t, cfgBytes.slice().buffer, 'application/json');
    await createVersion(t, new Map([
      ['index.html', { path: 'index.html', hash: await sha256Hex(htmlBytes), type: 'text/html', size: htmlBytes.byteLength }],
      ['configuration.json', { path: 'configuration.json', hash: await sha256Hex(cfgBytes), type: 'application/json', size: cfgBytes.byteLength }],
    ]), null, 'test', { entry: 'index.html', beforeCommit: async () => {}, commit() {} });
    t.db.set('open_readers', true);
  });
  return h;
}

async function visitor(id: string) {
  await env.ACCOUNTS.prepare('INSERT OR IGNORE INTO accounts (id, email, created_at) VALUES (?, ?, ?)').bind(id, `${id}@example.com`, Date.now()).run();
  return id;
}

const row = (id: string) => env.ACCOUNTS.prepare('SELECT state, lifetime, expires_at, pinned FROM tendrils WHERE id = ?').bind(id)
  .first<{ state: string; lifetime: string; expires_at: number | null; pinned: number }>();

async function withCaps<T>(pages: number | null, residents: number | null, fn: () => Promise<T>): Promise<T> {
  await env.ACCOUNTS.prepare('UPDATE service_state SET account_page_cap = ?, account_resident_cap = ? WHERE id = 1').bind(pages, residents).run();
  try { return await fn(); }
  finally { await env.ACCOUNTS.prepare('UPDATE service_state SET account_page_cap = 20, account_resident_cap = 20 WHERE id = 1').run(); }
}

describe('Public forks and ephemeral tryouts', () => {
  it('allocates a 24h ephemeral tryout and keeps it in place as one lifecycle action', async () => {
    const h = await publicSource();
    const unauth = await route(new Request(`${publicBase(env)}/fork?from=${h.id}&lifetime=ephemeral`), env, { waitUntil() {}, passThroughOnException() {} } as any);
    expect(unauth.status).toBe(302);
    expect(unauth.headers.get('Location')).toContain(`/auth?next=${encodeURIComponent(`/fork?from=${h.id}&lifetime=ephemeral`)}`);

    const visitorId = await visitor('acct_visitor_fork_1');
    const before = Date.now();
    const fork = await allocateFork(env, h.id, { accountId: visitorId, lifetime: 'ephemeral', name: 'Visitor Tryout' });
    expect(fork.id).not.toBe(h.id);
    expect(fork.lifetime).toBe('ephemeral');
    expect(fork.expires_at!).toBeGreaterThan(before + 23 * 3_600_000);
    expect(await row(fork.id)).toMatchObject({ lifetime: 'ad_hoc', expires_at: fork.expires_at });

    const state = await inDO(fork.id, t => ({
      lifetime: t.db.get<string>('lifetime', ''), expiresAt: t.expiresAt(),
      cfg: t.db.one<{ hash: string }>('SELECT hash FROM version_files WHERE version = 1 AND path = ?', 'configuration.json'),
    }));
    expect(state).toMatchObject({ lifetime: 'ephemeral', expiresAt: fork.expires_at });
    // Files are read through the page (its stored_files row, then the host's one copy by hash)
    const cfg = JSON.parse(await (await storedFileObject(env, fork.id, state.cfg!.hash))!.text());
    expect(cfg).toMatchObject({ expiresAt: fork.expires_at, applicationId: fork.application.id, feature: 'kept' });
    expect(cfg.pageId).toBeUndefined();
    // The copied UI is the same content: the fork holds its own reference to the host's one copy,
    // and its fork-specific configuration is a file of its own, referenced by the fork alone.
    const html = await inDO(fork.id, t => t.db.one<{ hash: string }>('SELECT hash FROM version_files WHERE version = 1 AND path = ?', 'index.html'));
    expect(await (await storedFileObject(env, fork.id, html!.hash))!.text()).toContain('Public Starter');
    const refs = async (hash: string) => (await env.ACCOUNTS.prepare('SELECT page_id FROM shared_file_refs WHERE hash = ? ORDER BY page_id')
      .bind(hash).all<{ page_id: string }>()).results.map(r => r.page_id);
    expect(await refs(html!.hash)).toEqual([h.id, fork.id].sort());
    expect(await refs(state.cfg!.hash)).toEqual([fork.id]);

    // Another account cannot keep it.
    expect((await bulkLifecycle(env, 'acct_other_user', 'keep', [fork.id], 'owner:acct_other_user', async () => {}))[0]).toMatchObject({ ok: false });
    const kept = await keepPage(env, visitorId, fork.id, `owner:${visitorId}`);
    expect(kept).toMatchObject({ lifetime: 'resident', expires_at: null });
    expect(await row(fork.id)).toMatchObject({ lifetime: 'resident', expires_at: null });
    expect(await inDO(fork.id, t => ({ lifetime: t.db.get('lifetime', ''), expiresAt: t.expiresAt() }))).toEqual({ lifetime: 'resident', expiresAt: null });
    // Idempotent.
    expect((await keepPage(env, visitorId, fork.id, `owner:${visitorId}`)).lifetime).toBe('resident');
  });

  it('deletes an archived ephemeral page at its expiry', async () => {
    const h = await publicSource();
    const visitorId = await visitor('acct_visitor_archived');
    const fork = await allocateFork(env, h.id, { accountId: visitorId, lifetime: 'ephemeral' });
    await archivePage(env, visitorId, fork.id, { reason: 'owner', by: 'test' });
    expect(await row(fork.id)).toMatchObject({ state: 'archived', expires_at: fork.expires_at });
    expect(await inDO(fork.id, t => t.expiresAt())).toBe(fork.expires_at);
    await advance(fork.id, DAY + 60_000);
    await runAlarm(fork.id);
    expect(await row(fork.id)).toBeNull();
  });

  it('pinning an ephemeral page keeps it', async () => {
    const h = await publicSource();
    const visitorId = await visitor('acct_visitor_pin');
    const fork = await allocateFork(env, h.id, { accountId: visitorId, lifetime: 'ephemeral' });
    const pinned = await setPinned(env, visitorId, fork.id, true);
    expect(pinned).toMatchObject({ pinned: true, lifetime: 'resident', expires_at: null });
    expect(await inDO(fork.id, t => t.expiresAt())).toBeNull();
  });

  it('a tryout never archives the visitor’s real pages, and keep works on a full active-page plan', async () => {
    const h = await publicSource();
    const visitorId = await visitor('acct_visitor_full');
    const real = await allocateFork(env, h.id, { accountId: visitorId, lifetime: 'ad_hoc', name: 'Real page' });
    // Idle long enough to be a headroom candidate for an ordinary new page.
    await env.ACCOUNTS.prepare('UPDATE tendrils SET last_active_at = ?, created_at = ? WHERE id = ?').bind(Date.now() - 2 * DAY, Date.now() - 2 * DAY, real.id).run();
    await withCaps(1, 20, async () => {
      await expect(allocateFork(env, h.id, { accountId: visitorId, lifetime: 'ephemeral' })).rejects.toMatchObject({ code: 'quota_exceeded' });
      expect(await row(real.id)).toMatchObject({ state: 'active' });
    });
    const tryout = await allocateFork(env, h.id, { accountId: visitorId, lifetime: 'ephemeral' });
    await withCaps(2, 20, async () => {
      // The plan is now full; keep converts the slot the tryout already holds.
      expect((await keepPage(env, visitorId, tryout.id, 'test')).lifetime).toBe('resident');
      expect(await row(real.id)).toMatchObject({ state: 'active' });
    });
  });

  it('keep is a plan error (not a rate limit) at the resident limit, and refused under hold or suspension', async () => {
    const h = await publicSource();
    const visitorId = await visitor('acct_visitor_refused');
    const fork = await allocateFork(env, h.id, { accountId: visitorId, lifetime: 'ephemeral' });
    await withCaps(20, 0, async () => {
      await expect(keepPage(env, visitorId, fork.id, 'test')).rejects.toMatchObject({ status: 409, code: 'quota_exceeded' });
    });
    expect(await row(fork.id)).toMatchObject({ lifetime: 'ad_hoc', expires_at: fork.expires_at });

    await env.ACCOUNTS.prepare('UPDATE accounts SET suspended_at = ? WHERE id = ?').bind(Date.now(), visitorId).run();
    try { await expect(keepPage(env, visitorId, fork.id, 'test')).rejects.toMatchObject({ status: 403, code: 'suspended' }); }
    finally { await env.ACCOUNTS.prepare('UPDATE accounts SET suspended_at = NULL WHERE id = ?').bind(visitorId).run(); }

    await inDO(fork.id, t => { t.db.set('disabled', true); });
    await expect(keepPage(env, visitorId, fork.id, 'test')).rejects.toMatchObject({ status: 409, code: 'held' });
    // No internal keep route remains outside the lifecycle handler.
    const legacy = await env.TENDRIL.get(env.TENDRIL.idFromName(fork.id)).fetch(new Request('https://tendril.internal/account/keep', {
      method: 'POST', headers: { 'x-account-id': visitorId } }));
    expect(legacy.ok).toBe(false);
    expect(await inDO(fork.id, t => t.db.get('lifetime', ''))).toBe('ephemeral');
  });

  it('advertises the source_* tools on Hosted MCP (the page log has a source topic)', async () => {
    const pair = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 3072, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']) as CryptoKeyPair;
    const privateJwk = await crypto.subtle.exportKey('jwk', pair.privateKey) as JsonWebKey;
    const mcpEnv = {
      ...env,
      OAUTH_CONFIG_JSON: JSON.stringify({
        resource: `${publicBase(env)}/mcp`,
        clients: [{ id: 'test-client', name: 'Test', redirectUris: ['https://example.com/cb'], scopes: ['applications:read'] }],
      }),
      OAUTH_SIGNING_JWK: JSON.stringify({ ...privateJwk, kid: 'signing-1', alg: 'RS256' }),
    };
    const res = await route(new Request(`${publicBase(env)}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
    }), mcpEnv, { waitUntil() {}, passThroughOnException() {} } as any);
    expect(res.status).toBe(200);
    const body = await res.json() as { result?: { tools?: { name: string }[] } };
    const names = (body.result?.tools ?? []).map(t => t.name);
    expect(names).toContain('call_application_command');
    for (const name of ['source_tree', 'source_read', 'source_log', 'source_diff']) expect(names).toContain(name);
  });
});
