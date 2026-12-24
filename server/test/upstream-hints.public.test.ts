/**
 * Phase 2 server test: Untrusted host-assisted upstream hints vs Paranoid Mode isolation.
 */
import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import {
  LogApplicationSession, MemoryBytesStore, connectLogService, createLog, createLogIdentity,
} from '@chronolog/peer-session/log-service';
import { QuickJsSandbox } from '@chronolog/peer-session/kernel';
import { createVersion, storeContent } from '../src/files';
import { sha256Hex } from '../src/ids';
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

/** Publish one more version of the page's `main` branch (selected, as the default branch's release is). */
async function publishMain(id: string, body: string) {
  await inDO(id, async t => {
    const stored = await storeContent(t, new TextEncoder().encode(body).buffer as ArrayBuffer, 'text/html; charset=utf-8');
    const files = new Map([['index.html', { path: 'index.html', type: 'text/html; charset=utf-8', ...stored }]]);
    await createVersion(t, files, null, null, { entry: 'index.html', beforeCommit: async () => {}, commit: () => {} });
  });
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
  it('serves upstream hints, blocks SSRF, and removes watches cleanly', async () => {
    const owner = await createAccountSession('upstream-hints@example.test');
    const home = await provisionHomeWithSteward(env, { accountId: owner.accountId, name: 'Hints Home' });

    // Create a second page acting as a same-host openRead template Tendril
    const template = await createOwnerPage(env, owner.accountId, { name: 'Official Template' });
    await inDO(template.id, t => { t.db.set('open_readers', true); });

    const { pageCookie, pageOrigin } = await openOwnerPageSession(owner.cookie, `/auth/page?tendril=${home.id}&bare=1`);

    // 1. SSRF / private IP watches must be rejected with 400
    for (const badUrl of ['http://169.254.169.254/latest/meta-data/', 'https://10.0.0.1/', 'https://[fd00::1]/', 'javascript:alert(1)']) {
      const bad = await req(`${pageOrigin}/_tendril/upstream/watch`, {
        method: 'POST',
        headers: { Cookie: pageCookie, Origin: pageOrigin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'bad', url: badUrl }),
      });
      expect(bad.status).toBe(400);
    }

    // A name that starts like a private IPv6 address is a name
    const named = await req(`${pageOrigin}/_tendril/upstream/watch`, {
      method: 'POST',
      headers: { Cookie: pageCookie, Origin: pageOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'named', url: 'https://fdic.example.com/' }),
    });
    expect(named.status).toBe(200);
    expect((await req(`${pageOrigin}/_tendril/upstream/watch`, {
      method: 'DELETE',
      headers: { Cookie: pageCookie, Origin: pageOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'named' }),
    })).status).toBe(200);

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

    // 3. Delete watch cleanly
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
    await inDO(template.id, t => { t.db.set('open_readers', true); });
    await publishMain(template.id, '<!doctype html><title>Template</title>');

    const { pageCookie, pageOrigin, pageBase } = await openOwnerPageSession(owner.cookie, child.open_url ?? `/auth/page?tendril=${child.id}&bare=1`);
    const templateUrl = `${new URL(template.page_url).origin}/`;
    const addRes = await req(`${pageBase}_tendril/upstream/watch`, {
      method: 'POST',
      headers: { Cookie: pageCookie, Origin: pageOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: 'upstream', url: templateUrl, branch: 'main', baseReleaseRev: 1 }),
    });
    expect(addRes.status).toBe(200);

    // Simulate template advancing to revision 2 and pushing an untrusted wake-up hint to the child DO.
    await publishMain(template.id, '<!doctype html><title>Template 2</title>');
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

    const { pageCookie, pageOrigin, pageBase } = await openOwnerPageSession(owner.cookie, page.open_url ?? `/auth/page?tendril=${page.id}&bare=1`);
    // The owner's device opens the page log and makes it paranoid
    const host = connectLogService(`${pageBase}_tendril/log`, { fetch: (input, init) => req(String(input), {
      ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), Cookie: pageCookie, Origin: pageOrigin } }) });
    const device = createLogIdentity();
    const genesis = await createLog(host, { creator: device, creatorAccountId: owner.accountId });
    const app = await LogApplicationSession.open({ genesis, identity: device, host, store: new MemoryBytesStore(), syncIntervalMs: 0,
      sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm }) });
    try { await app.setAdmissionMode('approval'); } finally { await app.close(); }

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
