/**
 * Phase 2 server test: Untrusted host-assisted upstream hints vs Paranoid Mode isolation.
 */
import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { createLogGenesis, createSigningIdentity, exportSigningIdentity } from '@chronolog/peer-session';
import { sha256Hex } from '../src/ids';
import { generateWrapKeyPair } from '../src/mcp-crypto';
import { createOwnerPage } from '../src/owner-pages';
import { provisionHomeWithSteward } from '../src/steward';
import { inDO, req } from './helpers';

async function createAccountSession(email: string, subject = crypto.randomUUID()) {
  const accountId = crypto.randomUUID();
  const token = crypto.randomUUID();
  const now = Date.now();
  await env.ACCOUNTS.batch([
    env.ACCOUNTS.prepare('INSERT INTO accounts (id, created_at, email) VALUES (?, ?, ?)').bind(accountId, now, email),
    env.ACCOUNTS.prepare("INSERT INTO identities (provider, subject, account_id, login, email, created_at) VALUES ('github', ?, ?, ?, ?, ?)")
      .bind(subject, accountId, email.split('@')[0]!, email, now),
    env.ACCOUNTS.prepare("INSERT INTO identity_emails (provider, subject, email) VALUES ('github', ?, ?)").bind(subject, email),
    env.ACCOUNTS.prepare('INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .bind(await sha256Hex(token), accountId, now, now + 3600_000),
  ]);
  return { accountId, subject, email, cookie: `__Host-tendriller=${token}` };
}

async function openOwnerPageSession(accountCookie: string, openUrl: string) {
  const step1 = await req(openUrl, { headers: { Cookie: accountCookie }, redirect: 'manual' });
  expect([302, 303]).toContain(step1.status);
  const loc1 = step1.headers.get('Location')!;
  const step2 = await req(loc1, { redirect: 'manual' });
  expect([302, 303]).toContain(step2.status);
  const pageCookie = step2.headers.get('Set-Cookie')!.split(';')[0]!;
  const pageOrigin = new URL(loc1).origin;
  const pageBase = loc1.replace(/_tendril\/auth\/session.*$/u, '');
  return { pageCookie, pageOrigin, pageBase };
}

describe('Phase 2: Untrusted upstream watch hints & Paranoid isolation', () => {
  it('registers same-host openRead upstream watch, serves untrusted hints + bootstrap hints, blocks SSRF, and removes watches cleanly', async () => {
    const owner = await createAccountSession('upstream-hints@example.test');
    const home = await provisionHomeWithSteward(env, { accountId: owner.accountId, name: 'Hints Home', mode: 'stay' });

    // Create a second page acting as a same-host openRead template Tendril
    const template = await createOwnerPage(env, owner.accountId, { name: 'Official Template' });
    await inDO(template.id, t => { t.db.set('open_readers', true); });

    const { pageCookie, pageOrigin } = await openOwnerPageSession(owner.cookie, `/auth/page?tendril=${home.id}&bare=1`);

    // 1. SSRF / private IP watches must be rejected with 400
    for (const badUrl of ['http://169.254.169.254/latest/meta-data/', 'https://10.0.0.1/', 'javascript:alert(1)']) {
      const bad = await req(`${pageOrigin}/_tendril/upstream/watch`, {
        method: 'POST',
        headers: { Cookie: pageCookie, Origin: pageOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'bad', url: badUrl }),
      });
      expect(bad.status).toBe(400);
    }

    // 2. Register same-host openRead template watch -> succeeds and returns untrusted hint!
    const templateUrl = `${new URL(template.page_url).origin}/`;
    const addRes = await req(`${pageOrigin}/_tendril/upstream/watch`, {
      method: 'POST',
      headers: { Cookie: pageCookie, Origin: pageOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'template', url: templateUrl, branch: 'main' }),
    });
    expect(addRes.status).toBe(200);

    const hintsRes = await req(`${pageOrigin}/_tendril/upstream/hints`, {
      headers: { Cookie: pageCookie },
    });
    expect(hintsRes.status).toBe(200);
    const hintsJson = await hintsRes.json() as { paranoid: boolean; hints: Array<{ sourceId: string; url: string }> };
    expect(hintsJson.paranoid).toBe(false);
    expect(hintsJson.hints.some(h => h.sourceId === 'template' && h.url === templateUrl)).toBe(true);

    // 3. bootstrap=1 piggybacks upstream_hints for non-Paranoid pages
    const bootRes = await req(`${pageOrigin}/_tendril/application?bootstrap=1`, {
      headers: { Cookie: pageCookie },
    });
    expect(bootRes.status).toBe(200);
    const bootJson = await bootRes.json() as { upstream_hints?: Array<{ sourceId: string }> };
    expect(bootJson.upstream_hints?.some(h => h.sourceId === 'template')).toBe(true);

    // 4. Delete watch cleanly
    const delRes = await req(`${pageOrigin}/_tendril/upstream/watch`, {
      method: 'DELETE',
      headers: { Cookie: pageCookie, Origin: pageOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'template' }),
    });
    expect(delRes.status).toBe(200);
    const afterDel = await (await req(`${pageOrigin}/_tendril/upstream/hints`, { headers: { Cookie: pageCookie } })).json() as { hints: unknown[] };
    expect(afterDel.hints).toEqual([]);
  });

  it('rejects host upstream watches with 403 and emits zero hints when Paranoid Mode is active', async () => {
    const owner = await createAccountSession('paranoid-hints@example.test');
    const page = await createOwnerPage(env, owner.accountId, { name: 'Paranoid App' });

    const signer = await createSigningIdentity();
    const exported = await exportSigningIdentity(signer);
    const wrap = await generateWrapKeyPair();
    const created = await createLogGenesis({
      creator: { publicKey: exported.publicKey, wrapKey: wrap.publicKeyHex },
      privateLog: true,
      snapshotTrust: 'none',
    });
    await inDO(page.id, async t => {
      const { GENESIS_KEY } = await import('../src/control-state');
      const { replayBlindHostControl, commitControlState } = await import('../src/control-replay');
      t.db.set(GENESIS_KEY, Buffer.from(created.genesisBytes).toString('base64'));
      const replayed = await replayBlindHostControl({ genesisBytes: created.genesisBytes, publicCas: created.casNodes, publicOps: [], checkpoints: [] });
      commitControlState(t, replayed);
    });

    const { pageCookie, pageOrigin, pageBase } = await openOwnerPageSession(owner.cookie, page.open_url ?? `/auth/page?tendril=${page.id}&bare=1`);

    const watchRes = await req(`${pageBase}_tendril/upstream/watch`, {
      method: 'POST',
      headers: { Cookie: pageCookie, Origin: pageOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'upstream', url: 'https://tendriller.dev/_tendril/home-bundle/manifest.json' }),
    });
    expect(watchRes.status).toBe(403);
    const err = await watchRes.json() as { error?: { code?: string } };
    expect(err.error?.code).toBe('paranoid_mode_no_host_watches');

    const hintsRes = await req(`${pageBase}_tendril/upstream/hints`, { headers: { Cookie: pageCookie } });
    expect(hintsRes.status).toBe(200);
    expect(await hintsRes.json()).toEqual({ paranoid: true, hints: [] });
  });
});
