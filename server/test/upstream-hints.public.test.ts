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
import { handleApplication } from '../src/application';
import type { Tendril } from '../src/tendril';
import { collectUpstreamHints } from '../src/upstream-hints';
import { publicBase } from '../src/urls';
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
  it('serves upstream hints separately from bootstrap, blocks SSRF, and removes watches cleanly', async () => {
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

    // 3. Optional upstream lookups never sit on the genesis/control bootstrap.
    const bootRes = await req(`${pageOrigin}/_tendril/application?bootstrap=1`, {
      headers: { Cookie: pageCookie },
    });
    expect(bootRes.status).toBe(200);
    const bootJson = await bootRes.json() as { upstream_hints?: Array<{ sourceId: string }> };
    expect(bootJson.upstream_hints).toBeUndefined();
    const optionalReads = await inDO(home.id, async t => {
      let reads = 0;
      // Real page session and metadata, with only the optional ASSETS dependency
      // observed. A bootstrap that silently polls and drops its answer fails too.
      const session = t.db.one<{hash:string;account_id:string;role:'owner'}>('SELECT hash,account_id,role FROM page_sessions WHERE account_id=?', owner.accountId)!;
      const link = t.db.one<{id:string}>("SELECT id FROM links WHERE role='owner'")!;
      const wrapped = Object.create(t) as Tendril;
      Object.defineProperty(wrapped, 'env', {value:{...t.env, ASSETS:{fetch:async()=>{
        reads++;
        return Response.json({version:'unrelated',bundleHash:'1'.repeat(64)});
      }}}});
      const watches = t.db.get('upstream_watches_v1', []);
      try {
        t.db.set('upstream_watches_v1', [{id:'slow-optional-source',url:publicBase(t.env)+'/_tendril/home-bundle/manifest.json',branch:'main'}]);
        await collectUpstreamHints(wrapped);
        expect(reads).toBe(1); // The observer must witness an actual optional lookup.
        reads = 0;
        const response = await handleApplication(wrapped, new Request(pageOrigin+'/_tendril/application?bootstrap=1'), {
          kind:'page',name:owner.accountId,role:'owner',accountId:session.account_id,sessionHash:session.hash,linkId:link.id,
        });
        expect(response.status).toBe(200);
        await response.body?.cancel();
        return reads;
      } finally { t.db.set('upstream_watches_v1', watches); }
    });
    expect(optionalReads).toBe(0);

    // 4. Delete watch cleanly
    const delRes = await req(`${pageOrigin}/_tendril/upstream/watch`, {
      method: 'DELETE',
      headers: { Cookie: pageCookie, Origin: pageOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'template' }),
    });
    expect(delRes.status).toBe(200);
    const afterDel = await (await req(`${pageOrigin}/_tendril/upstream/hints`, { headers: { Cookie: pageCookie } })).json() as { hints: Array<{ sourceId: string }> };
    expect(afterDel.hints.some(h => h.sourceId === 'template')).toBe(false);
  });

  it('fans out same-host live upstream push notifications to non-Paranoid watchers, surfaces hasUpdate in /account/summary, and rejects Paranoid notify', async () => {
    const owner = await createAccountSession('push-hints@example.test');
    const template = await createOwnerPage(env, owner.accountId, { name: 'Live Push Template' });
    const child = await createOwnerPage(env, owner.accountId, { name: 'Watched Child' });
    await inDO(template.id, t => {
      t.db.set('open_readers', true);
      t.db.set('current', 1);
    });

    const { pageCookie, pageOrigin, pageBase } = await openOwnerPageSession(owner.cookie, child.open_url ?? `/auth/page?tendril=${child.id}&bare=1`);
    const templateUrl = `${new URL(template.page_url).origin}/`;
    const addRes = await req(`${pageBase}_tendril/upstream/watch`, {
      method: 'POST',
      headers: { Cookie: pageCookie, Origin: pageOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'upstream', url: templateUrl, branch: 'main', baseReleaseRev: 1 }),
    });
    expect(addRes.status).toBe(200);

    // Simulate template advancing to revision 2 and pushing an untrusted wake-up hint to the child DO.
    await inDO(template.id, t => { t.db.set('current', 2); });
    const notifyRes = await env.TENDRIL.get(env.TENDRIL.idFromName(child.id)).fetch(new Request('https://tendril.internal/upstream/notify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceTendrilId: template.id, branch: 'main', latestRev: 2, version: 'v2', observedAtMs: Date.now() }),
    }));
    expect(notifyRes.status).toBe(200);
    const notifyJson = await notifyRes.json() as { matched: boolean; sourceId: string };
    expect(notifyJson.matched).toBe(true);
    expect(notifyJson.sourceId).toBe('upstream');

    // Home's /account/summary aggregation now immediately sees upstream.hasUpdate === true!
    const summaryRes = await env.TENDRIL.get(env.TENDRIL.idFromName(child.id)).fetch(new Request('https://tendril.internal/account/summary', {
      headers: { 'x-account-id': owner.accountId },
    }));
    expect(summaryRes.status).toBe(200);
    const summaryJson = await summaryRes.json() as { upstream?: { paranoid: boolean; hasUpdate: boolean; latestRev: number } };
    expect(summaryJson.upstream?.paranoid).toBe(false);
    expect(summaryJson.upstream?.hasUpdate).toBe(true);
    expect(summaryJson.upstream?.latestRev).toBe(2);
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
      admission: { mode: 'paranoid' },
    });
    await inDO(page.id, async t => {
      const { authorityRecord } = await import('../../contract/authority.mjs');
      const { GENESIS_KEY } = await import('../src/control/state');
      const { replayBlindHostControl, commitControlState } = await import('../src/control/replay');
      t.db.set(GENESIS_KEY, authorityRecord(created.genesisBytes));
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

    // Paranoid DOs also strictly reject internal /upstream/notify pushes and suppress /account/summary hints!
    const pushRes = await env.TENDRIL.get(env.TENDRIL.idFromName(page.id)).fetch(new Request('https://tendril.internal/upstream/notify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sourceTendrilId: 'aaaaaaaaaaaa', branch: 'main', latestRev: 9 }),
    }));
    expect(pushRes.status).toBe(403);
    const sumRes = await env.TENDRIL.get(env.TENDRIL.idFromName(page.id)).fetch(new Request('https://tendril.internal/account/summary', {
      headers: { 'x-account-id': owner.accountId },
    }));
    const sumJson = await sumRes.json() as { upstream?: { paranoid: boolean; hasUpdate: boolean } };
    expect(sumJson.upstream?.paranoid).toBe(true);
    expect(sumJson.upstream?.hasUpdate).toBe(false);
  });
});
