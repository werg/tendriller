import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { advance, create, inDO, runAlarm } from './helpers';
import { createVersion, storeContent } from '../src/files';
import { sha256Hex } from '../src/ids';
import { storedFileObject } from '../src/shared-files';
import { allocateFork } from '../src/owner-pages';
import { archivePage } from '../src/page-lifecycle';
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

const row = (id: string) => env.ACCOUNTS.prepare('SELECT state FROM tendrils WHERE id = ?').bind(id).first<{ state: string }>();

describe('Public forks', () => {
  it('copies a public page into one of the visitor\'s own, which no expiry ever deletes', async () => {
    const h = await publicSource();
    const unauth = await route(new Request(`${publicBase(env)}/fork?from=${h.id}`), env, { waitUntil() {}, passThroughOnException() {} } as any);
    expect(unauth.status).toBe(302);
    expect(unauth.headers.get('Location')).toContain(`/auth?next=${encodeURIComponent(`/fork?from=${h.id}`)}`);

    const visitorId = await visitor('acct_visitor_fork_1');
    const fork = await allocateFork(env, h.id, { accountId: visitorId, name: 'Visitor copy' });
    expect(fork.id).not.toBe(h.id);
    expect(fork).toMatchObject({ lifetime: 'ad_hoc', expires_at: null });
    const configHash = await inDO(fork.id, t => t.db.one<{ hash: string }>('SELECT hash FROM version_files WHERE version = 1 AND path = ?', 'configuration.json')!.hash);
    // Files are read through the page (its stored_files row, then the host's one copy by hash)
    const cfg = JSON.parse(await (await storedFileObject(env, fork.id, configHash))!.text());
    expect(cfg).toMatchObject({ applicationId: fork.application.id, feature: 'kept' });
    expect(cfg.pageId).toBeUndefined();
    // The copied UI is the same content: the fork holds its own reference to the host's one copy,
    // and its fork-specific configuration is a file of its own, referenced by the fork alone.
    const html = await inDO(fork.id, t => t.db.one<{ hash: string }>('SELECT hash FROM version_files WHERE version = 1 AND path = ?', 'index.html'));
    expect(await (await storedFileObject(env, fork.id, html!.hash))!.text()).toContain('Public Starter');
    const refs = async (hash: string) => (await env.ACCOUNTS.prepare('SELECT page_id FROM shared_file_refs WHERE hash = ? ORDER BY page_id')
      .bind(hash).all<{ page_id: string }>()).results.map(r => r.page_id);
    expect(await refs(html!.hash)).toEqual([h.id, fork.id].sort());
    expect(await refs(configHash)).toEqual([fork.id]);

    await archivePage(env, visitorId, fork.id, { reason: 'owner', by: 'test' });
    await advance(fork.id, 400 * DAY);
    await runAlarm(fork.id);
    expect(await row(fork.id)).toMatchObject({ state: 'archived' });
  });

  it('keeps a held page of an account past ninety days, for its owner to appeal', async () => {
    const h = await create();
    await inDO(h.id, async t => { await t.hold('test'); });
    await advance(h.id, 100 * DAY);
    await runAlarm(h.id);
    expect(await row(h.id)).toMatchObject({ state: 'held' });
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
