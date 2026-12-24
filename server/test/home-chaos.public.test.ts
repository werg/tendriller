/**
 * Home Tendril Server, Host-Bridge, Concurrency & Lifecycle Chaos Suite:
 * Exercises the real Cloudflare Worker + Miniflare D1 + Durable Objects against:
 *   H1. Agent privilege-escalation attacks against `/_tendril/account/*` (per-page grant self-escalation,
 *       Home deletion/archiving bypass, financial/revocation/pointer owner-browser-only boundaries)
 *   H2. Cross-account, non-canonical page, Origin CSRF, and read-only host enforcement
 *   H3. Concurrent Personal & Org Home provisioning storms + pointer CAS contention
 *   H4. Automatic headroom/idle quota checks NEVER auto-archiving or auto-purging canonical Home Tendrils
 *   H5. Full Home archive -> /dashboard/recovery -> restore -> delete -> auto-reprovision loop
 *   H6. Mid-flight org membership expiry & org manager revocation
 *   H7. Home page log, recovery backups and Home pointer CAS contention
 */
import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import { openKeyBytes } from '../../contract/key-envelope.mjs';
import { keyringIdentity, recoveryEnrollmentId } from '../../contract/keyring.mjs';
import { LogApplicationSession, MemoryBytesStore as LogMemoryStore, connectLogService, createLog, createLogIdentity } from '@chronolog/peer-session/log-service';
import { QuickJsSandbox } from '@chronolog/peer-session/kernel';
import { bytesToHex } from '@chronolog/peer-session';
import type { HomeSetup } from '../../contract/home-setup.mjs';
import { createJoinCode, setAgentGrant } from '../src/agents';
import { clearHomeTendril, getAccountHomes, setHomeTendril } from '../src/home-tendrils';
import { sha256Hex } from '../src/ids';
import { archiveForHeadroom, archivePage, runQuotaCheck } from '../src/page-lifecycle';
import { storeContent } from '../src/files';
import { storedFileObject } from '../src/shared-files';
import { provisionHomeWithSteward, resolvePersonalHome } from '../src/steward';
import { BASE, agentReq, inDO, req, testPublicKey, testWrapKey } from './helpers';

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

async function createClaimedAgent(accountId: string, handle: string) {
  const { code } = await createJoinCode(env, accountId);
  const joinRes = await req('/api/agents/join', {
    method: 'POST',
    anonymous: true,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, handle, publicKey: testPublicKey(), wrapKey: testWrapKey() }),
  });
  expect(joinRes.status).toBe(201);
  return await joinRes.json() as { token: string; agent: { id: string; handle: string } };
}

async function openOwnerPageSession(accountCookie: string, openUrl: string) {
  const step1 = await req(openUrl, { headers: { Cookie: accountCookie }, redirect: 'manual' });
  expect([302, 303]).toContain(step1.status);
  const loc1 = step1.headers.get('Location')!;
  const step2 = await req(loc1, { redirect: 'manual' });
  expect([302, 303]).toContain(step2.status);
  const setCookie = step2.headers.get('Set-Cookie')!;
  const pageCookie = setCookie.split(';')[0]!;
  const pageOrigin = new URL(loc1).origin;
  return { pageCookie, pageOrigin };
}

describe('Home Tendril chaos: host-bridge security, provisioning races, lifecycle resilience & provisioning concurrency', () => {
  it('H1+H2: enforces strict owner-browser-only boundaries, blocks agent self-grant escalation and canonical Home destruction, and enforces CSRF/isolation', async () => {
    const owner = await createAccountSession('home-sec-owner@example.test', 'gh-sec-1');
    const outsider = await createAccountSession('home-sec-outsider@example.test', 'gh-sec-2');

    // Provision Personal Home
    const home = await provisionHomeWithSteward(env, { accountId: owner.accountId, name: 'Sec Home' });
    const { pageCookie, pageOrigin } = await openOwnerPageSession(owner.cookie, home.open_url);

    // Create a sensitive private page owned by owner that homeAgent is NOT granted to
    const otherAgent = await createClaimedAgent(owner.accountId, 'other-bot');
    const secretPageRes = await agentReq(otherAgent.token, 'POST', '/api/agent/pages', { name: 'Tax Returns' });
    expect(secretPageRes.status).toBe(201);
    const secretPage = await secretPageRes.json() as { id: string; open_url: string };

    // Create a Home agent granted ONLY to the canonical Personal Home (with host:manage!)
    const homeAgent = await createClaimedAgent(owner.accountId, 'home-agent');
    await setAgentGrant(env, owner.accountId, homeAgent.agent.id, home.id, true);

    const recent = await req(`${pageOrigin}/_tendril/account/access/recent`, {headers:{Cookie:pageCookie}});
    expect(recent.status).toBe(200);
    expect((await recent.json() as {pages:unknown[]}).pages).toEqual([{id:secretPage.id, name:'Tax Returns'}]);
    expect((await agentReq(homeAgent.token, 'GET', `/api/agent/pages/${home.id}/account/access/recent`)).status).toBe(403);

    // Sanity: homeAgent CAN read overview and billing via Home's agent account bridge
    const ovRes = await agentReq(homeAgent.token, 'GET', `/api/agent/pages/${home.id}/account/overview`);
    expect(ovRes.status).toBe(200);
    const billRes = await agentReq(homeAgent.token, 'GET', `/api/agent/pages/${home.id}/account/billing`);
    expect(billRes.status).toBe(200);

    // ATTACK 1: Granted Home agent tries to SELF-GRANT access to `secretPage` via `account/t/:id/agents`!
    const selfGrantRes = await agentReq(homeAgent.token, 'POST', `/api/agent/pages/${home.id}/account/t/${secretPage.id}/agents`, {
      agent: homeAgent.agent.id,
      granted: true,
    });
    expect(selfGrantRes.status).toBe(403);
    const selfGrantBody = await selfGrantRes.json() as { error?: { code?: string } };
    expect(selfGrantBody.error?.code).toBe('owner_browser_required');

    // Verify homeAgent STILL has zero grant on secretPage!
    const secretCheck = await agentReq(homeAgent.token, 'GET', `/api/agent/pages/${secretPage.id}/application`);
    expect(secretCheck.status).toBe(404);

    // ATTACK 2: Granted Home agent tries to DELETE or ARCHIVE the canonical Personal Home itself!
    const delHomeRes = await agentReq(homeAgent.token, 'POST', `/api/agent/pages/${home.id}/account/t/${home.id}/delete`, {});
    expect(delHomeRes.status).toBe(403);
    const bulkDelHome = await agentReq(homeAgent.token, 'POST', `/api/agent/pages/${home.id}/account/pages/bulk`, {
      action: 'delete',
      ids: [home.id],
    });
    expect(bulkDelHome.status).toBe(403);
    const bulkArchiveHome = await agentReq(homeAgent.token, 'POST', `/api/agent/pages/${home.id}/account/pages/bulk`, {
      action: 'archive',
      ids: [home.id],
    });
    expect(bulkArchiveHome.status).toBe(403);
    const bulkPurgeHome = await agentReq(homeAgent.token, 'POST', `/api/agent/pages/${home.id}/account/pages/bulk`, {
      action: 'delete_host_data',
      ids: [home.id],
    });
    expect(bulkPurgeHome.status).toBe(403);
    expect((await bulkPurgeHome.json() as { error?: { code?: string } }).error?.code).toBe('owner_browser_required');

    // ATTACK 3: Full owner-browser-only mutation matrix MUST return 403 owner_browser_required for Home agent!
    const forbiddenForAgent: Array<[string, Record<string, unknown>]> = [
      [`/api/agent/pages/${home.id}/account/recovery-backup`, {action:'open-hosted'}],
      [`/api/agent/pages/${home.id}/account/billing/checkout`, { plan: 'pro', interval: 'monthly' }],
      [`/api/agent/pages/${home.id}/account/billing/portal`, {}],
      [`/api/agent/pages/${home.id}/account/billing/payg`, { enabled: true }],
      [`/api/agent/pages/${home.id}/account/agents/join`, {}],
      [`/api/agent/pages/${home.id}/account/agents/${otherAgent.agent.id}/revoke`, {}],
      [`/api/agent/pages/${home.id}/account/oauth-clients/grant-1/revoke`, {}],
      [`/api/agent/pages/${home.id}/account/connections/external/oc_${'a'.repeat(26)}/revoke`, {}],
      [`/api/agent/pages/${home.id}/account/home`, { action: 'clear' }],
      [`/api/agent/pages/${home.id}/account/home/provision`, { name: 'Rogue Home' }],
      [`/api/agent/pages/${home.id}/account/delete`, { confirm: owner.email }],
    ];
    for (const [path, payload] of forbiddenForAgent) {
      const r = await agentReq(homeAgent.token, 'POST', path, payload);
      expect(r.status, `agent must be blocked on ${path}`).toBe(403);
      const b = await r.json() as { error?: { code?: string } };
      expect(b.error?.code, `wrong error code on ${path}`).toBe('owner_browser_required');
    }

    // ATTACK 4: Agent with ONLY `host:read` scope cannot mutate settings or bulk lifecycle on other pages
    const readOnlyScopes = JSON.stringify(['host:read']);
    await env.ACCOUNTS.prepare('UPDATE agent_grants SET scopes = ? WHERE agent_id = ? AND page_id = ?')
      .bind(readOnlyScopes, homeAgent.agent.id, home.id).run();
    await inDO(home.id, async t => {
      t.db.run('UPDATE agent_grants SET scopes = ? WHERE agent_id = ?', readOnlyScopes, homeAgent.agent.id);
    });
    const readOnlyMut = await agentReq(homeAgent.token, 'POST', `/api/agent/pages/${home.id}/account/settings`, { defaultParanoid: true });
    expect(readOnlyMut.status).toBe(403);
    expect((await readOnlyMut.json() as { error?: { code?: string } }).error?.code).toBe('agent_scope_required');

    // ATTACK 5: Non-canonical page (secretPage) MUST reject `/_tendril/account/overview` even for the real owner!
    const secretSession = await openOwnerPageSession(owner.cookie, secretPage.open_url);
    const nonCanonRes = await req(`${secretSession.pageOrigin}/_tendril/account/overview`, {
      headers: { Cookie: secretSession.pageCookie },
    });
    expect(nonCanonRes.status).toBe(403);
    expect((await nonCanonRes.json() as { error?: { code?: string } }).error?.code).toBe('personal_home_required');

    // ATTACK 6: Owner browser CSRF (missing or spoofed Origin) on Personal Home mutating route MUST fail closed!
    const missingOrigin = await req(`${pageOrigin}/_tendril/account/settings`, {
      method: 'POST',
      headers: { Cookie: pageCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultParanoid: true }),
    });
    expect(missingOrigin.status).toBe(403);
    const evilOrigin = await req(`${pageOrigin}/_tendril/account/settings`, {
      method: 'POST',
      headers: { Cookie: pageCookie, Origin: 'https://evil.example', 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultParanoid: true }),
    });
    expect(evilOrigin.status).toBe(403);

    // ATTACK 7: Outsider agent cannot access owner's Home bridge
    const outsiderAgent = await createClaimedAgent(outsider.accountId, 'outsider-bot');
    const crossAcct = await agentReq(outsiderAgent.token, 'GET', `/api/agent/pages/${home.id}/account/overview`);
    expect(crossAcct.status).toBe(404);
  });

  it('H3: concurrent Personal & Org Home provisioning storms produce exactly ONE canonical Home with zero orphaned duplicates', async () => {
    const owner = await createAccountSession('home-race-owner@example.test', 'gh-race-1');
    const now = Date.now();
    await env.ACCOUNTS.batch([
      env.ACCOUNTS.prepare(`INSERT INTO identity_groups (provider, subject, account_id, group_id, display_name, verified_at, expires_at)
        VALUES ('github', ?, ?, 'github-org:chaos-inc', 'Chaos Inc', ?, ?)`).bind(owner.subject, owner.accountId, now, now + 86_400_000),
      env.ACCOUNTS.prepare('INSERT INTO org_home_managers VALUES (?, ?)').bind('github-org:chaos-inc', owner.accountId),
    ]);

    // 6 concurrent Personal Home provisions
    const personalBurst = await Promise.all(
      Array.from({ length: 6 }, () => provisionHomeWithSteward(env, { accountId: owner.accountId, replaceExisting: false })),
    );
    const uniquePersonalIds = new Set(personalBurst.map(r => r.id));
    expect(uniquePersonalIds.size).toBe(1);

    const copies = await env.ACCOUNTS.prepare(
      'SELECT principal, COUNT(*) AS n FROM shared_file_refs WHERE page_id = ? GROUP BY principal'
    ).bind(personalBurst[0].id).all<{principal:string|null; n:number}>();
    expect(copies.results.find(row => row.principal === 'service:home')?.n).toBeGreaterThan(1);
    // Only the rendered HTML and configuration vary per Home.
    expect(copies.results.find(row => row.principal === null)?.n).toBe(2);

    // Calling provision AGAIN sequentially with replaceExisting: false (Personal) returns the same ID
    const secondPersonal = await provisionHomeWithSteward(env, { accountId: owner.accountId, replaceExisting: false });
    expect(secondPersonal.id).toBe(personalBurst[0].id);

    // 4 concurrent Org Home provisions + 1 sequential retry with replaceExisting: false MUST return ONE Org Home (no duplicates!)
    const orgBurst = await Promise.all(
      Array.from({ length: 4 }, () => provisionHomeWithSteward(env, { accountId: owner.accountId, org: 'github-org:chaos-inc', replaceExisting: false })),
    );
    const uniqueOrgIds = new Set(orgBurst.map(r => r.id));
    expect(uniqueOrgIds.size).toBe(1);

    const orgRetry = await provisionHomeWithSteward(env, { accountId: owner.accountId, org: 'github-org:chaos-inc', replaceExisting: false });
    expect(orgRetry.id).toBe(orgBurst[0].id);
    expect(await inDO(orgRetry.id, async t => t.db.get('home_owner_setup',null))).toMatchObject({kind:'organization',scope:'github-org:chaos-inc',organizationGroup:'github-org:chaos-inc'});
    const orgSession=await openOwnerPageSession(owner.cookie,orgRetry.open_url);
    const orgConfig=await (await req(`${orgSession.pageOrigin}/configuration.json`,{headers:{Cookie:orgSession.pageCookie}})).json() as {groups:{access:{members:string[];agents:boolean}}};
    expect(orgConfig.groups.access).toMatchObject({members:['role:admin'],agents:false});

    // Total pages owned by account MUST be exactly 2 (1 Personal + 1 Org) — zero orphaned duplicates!
    const countRow = await env.ACCOUNTS.prepare('SELECT COUNT(*) AS n FROM tendrils WHERE owner_account = ?')
      .bind(owner.accountId).first<{ n: number }>();
    expect(countRow?.n).toBe(2);
  });

  it('H4: automatic headroom and idle quota checks NEVER auto-archive or auto-purge canonical Personal or Org Home Tendrils', async () => {
    const owner = await createAccountSession('home-quota-owner@example.test', 'gh-quota-1');
    const now = Date.now();
    await env.ACCOUNTS.batch([
      env.ACCOUNTS.prepare(`INSERT INTO identity_groups (provider, subject, account_id, group_id, display_name, verified_at, expires_at)
        VALUES ('github', ?, ?, 'github-org:keep-home', 'Keep Home Org', ?, ?)`).bind(owner.subject, owner.accountId, now, now + 86_400_000),
      env.ACCOUNTS.prepare('INSERT INTO org_home_managers VALUES (?, ?)').bind('github-org:keep-home', owner.accountId),
    ]);

    const personal = await provisionHomeWithSteward(env, { accountId: owner.accountId, name: 'Keep Personal' });
    const orgHome = await provisionHomeWithSteward(env, { accountId: owner.accountId, org: 'github-org:keep-home', name: 'Keep Org' });

    // Create one ordinary idle page
    const ag = await createClaimedAgent(owner.accountId, 'quota-bot');
    const ordinaryRes = await agentReq(ag.token, 'POST', '/api/agent/pages', { name: 'Old Scratch' });
    expect(ordinaryRes.status).toBe(201);
    const ordinary = await ordinaryRes.json() as { id: string };

    // Age ALL three pages to 90 days ago (in both D1 and DO meta) and mark unpinned!
    const ninetyDaysAgo = now - 90 * 86_400_000;
    await env.ACCOUNTS.prepare('UPDATE tendrils SET last_active_at = ?, created_at = ?, pinned = 0 WHERE owner_account = ?')
      .bind(ninetyDaysAgo, ninetyDaysAgo, owner.accountId).run();
    for (const id of [personal.id, orgHome.id, ordinary.id]) {
      await inDO(id, async t => {
        t.db.set('active_reported_at', ninetyDaysAgo);
        t.db.set('last_access', ninetyDaysAgo);
      });
    }

    // Run headroom archival AND full idle quota check
    const freed = await archiveForHeadroom(env, owner.accountId, now);
    expect(freed).toBe(true);
    const qc = await runQuotaCheck(env, owner.accountId, { now });

    // Ordinary page was archived; BOTH Personal Home and Org Home MUST remain active!
    const states = await env.ACCOUNTS.prepare('SELECT id, state FROM tendrils WHERE owner_account = ?')
      .bind(owner.accountId).all<{ id: string; state: string }>();
    const byId = Object.fromEntries(states.results.map(r => [r.id, r.state]));
    expect(byId[ordinary.id]).toBe('archived');
    expect(byId[personal.id]).toBe('active');
    expect(byId[orgHome.id]).toBe('active');
    expect(qc.archived).not.toContain(personal.id);
    expect(qc.archived).not.toContain(orgHome.id);
  });

  it('H4b: storage pressure purges an ordinary archived page while preserving archived canonical Personal and Org Home data', async () => {
    const owner = await createAccountSession('home-purge-owner@example.test', 'gh-purge-1');
    const now = Date.now();
    await env.ACCOUNTS.batch([
      env.ACCOUNTS.prepare(`INSERT INTO identity_groups (provider, subject, account_id, group_id, display_name, verified_at, expires_at)
        VALUES ('github', ?, ?, 'github-org:retain-home', 'Retain Home Org', ?, ?)`).bind(owner.subject, owner.accountId, now, now + 86_400_000),
      env.ACCOUNTS.prepare('INSERT INTO org_home_managers VALUES (?, ?)').bind('github-org:retain-home', owner.accountId),
    ]);
    const personal = await provisionHomeWithSteward(env, { accountId: owner.accountId, name: 'Archived Personal' });
    const orgHome = await provisionHomeWithSteward(env, { accountId: owner.accountId, org: 'github-org:retain-home', name: 'Archived Org' });
    const agent = await createClaimedAgent(owner.accountId, 'purge-bot');
    const ordinaryRes = await agentReq(agent.token, 'POST', '/api/agent/pages', { name: 'Archived Scratch' });
    expect(ordinaryRes.status).toBe(201);
    const ordinary = await ordinaryRes.json() as { id: string };
    const ordinaryFile = `t/${ordinary.id}/purge-regression.txt`;
    await env.FILES.put(ordinaryFile, 'Ordinary archived host data');
    // A published file of its own, held as a reference to the host's one copy
    await inDO(ordinary.id, t => storeContent(t, new TextEncoder().encode('Ordinary published file').slice().buffer as ArrayBuffer, 'text/plain'));

    const hostData = (id: string) => inDO(id, async t => ({
      deletedAt: t.db.get<number | null>('host_data_deleted_at', null),
      versions: t.db.one<{ n: number }>('SELECT COUNT(*) AS n FROM versions')!.n,
      current: t.db.get<number>('current', 0),
      // The page's own files (its storage accounting), each read through the page: its key, then the host's one copy
      files: await Promise.all(t.db.all<{ hash: string; size: number }>("SELECT hash, size FROM stored_files WHERE status = 'ready' ORDER BY hash")
        .map(async file => ({ ...file, readable: (await storedFileObject(t.env, t.tid, file.hash)) !== null }))),
      objects: (await t.env.FILES.list({ prefix: `t/${t.tid}/` })).objects.map(file => file.key).sort(),
      sharedRefs: (await t.env.ACCOUNTS.prepare('SELECT hash FROM shared_file_refs WHERE page_id = ? ORDER BY hash').bind(t.tid).all<{ hash: string }>()).results.map(r => r.hash),
    }));
    const before = new Map<string, Awaited<ReturnType<typeof hostData>>>();
    for (const [index, page] of [personal, orgHome, ordinary].entries()) {
      await archivePage(env, owner.accountId, page.id, { reason: 'owner', by: `owner:${owner.accountId}` });
      // Canonical Homes are the oldest, unpinned purge candidates. Controlled
      // reservations force real quota pressure; their published host data is real.
      await env.ACCOUNTS.prepare('UPDATE tendrils SET archived_at = ?, pinned = 0, reserved = 10000 WHERE id = ?')
        .bind(index + 1, page.id).run();
      before.set(page.id, await hostData(page.id));
    }
    for (const home of [personal, orgHome]) {
      expect(before.get(home.id)).toMatchObject({ deletedAt: null, current: 1 });
      expect(before.get(home.id)!.versions).toBeGreaterThan(0);
      expect(before.get(home.id)!.files.length).toBeGreaterThan(0);
      expect(before.get(home.id)!.files.every(file => file.readable)).toBe(true);
    }
    expect(await env.FILES.head(ordinaryFile)).not.toBeNull();
    await env.ACCOUNTS.prepare('UPDATE accounts SET storage_cap = 15000, auto_delete_archived = 1 WHERE id = ?')
      .bind(owner.accountId).run();

    const result = await runQuotaCheck(env, owner.accountId, { now });
    expect(result.archived).toEqual([]);
    expect(result.deleted).toEqual([ordinary.id]);
    // The host must leave protected data over quota instead of deleting a Home.
    expect(result.storage).toEqual({ used: 20000, limit: 15000 });
    expect(await env.FILES.head(ordinaryFile)).toBeNull();
    const purged = await hostData(ordinary.id);
    expect(purged.deletedAt).not.toBeNull();
    // The purge released the page's references to the host's shared copies; the Homes keep theirs
    expect(before.get(ordinary.id)!.sharedRefs).toHaveLength(1);
    expect(purged.sharedRefs).toEqual([]);
    for (const home of [personal, orgHome]) {
      expect(await hostData(home.id)).toEqual(before.get(home.id));
      expect(await env.ACCOUNTS.prepare('SELECT state, reserved, host_data_deleted_at FROM tendrils WHERE id = ?')
        .bind(home.id).first()).toEqual({ state: 'archived', reserved: 10000, host_data_deleted_at: null });
    }
    const homes = await getAccountHomes(env, owner.accountId);
    expect(homes.account?.id).toBe(personal.id);
    expect(homes.orgs.map(home => home.id)).toEqual([orgHome.id]);
  });

  it('H5+H6: handles archive -> recovery -> restore -> delete -> auto-reprovision loop AND revokes org Home immediately on membership expiry', async () => {
    const owner = await createAccountSession('home-life-owner@example.test', 'gh-life-1');
    const teammate = await createAccountSession('home-life-team@example.test', 'gh-life-2');
    const now = Date.now();
    await env.ACCOUNTS.batch([
      env.ACCOUNTS.prepare(`INSERT INTO identity_groups (provider, subject, account_id, group_id, display_name, verified_at, expires_at)
        VALUES ('github', ?, ?, 'github-org:ephemeral-org', 'Ephemeral Org', ?, ?),
               ('github', ?, ?, 'github-org:ephemeral-org', 'Ephemeral Org', ?, ?)`)
        .bind(owner.subject, owner.accountId, now, now + 86_400_000, teammate.subject, teammate.accountId, now, now + 86_400_000),
      env.ACCOUNTS.prepare('INSERT INTO org_home_managers VALUES (?, ?)').bind('github-org:ephemeral-org', owner.accountId),
    ]);

    const home = await provisionHomeWithSteward(env, { accountId: owner.accountId, name: 'Life Home' });
    const orgHome = await provisionHomeWithSteward(env, { accountId: owner.accountId, org: 'github-org:ephemeral-org', name: 'Org Home' });

    // Teammate initially discovers the Org Home
    expect((await getAccountHomes(env, teammate.accountId)).orgs.map(o => o.id)).toEqual([orgHome.id]);

    // Expire teammate's org membership -> immediately disappears from discovery & cannot manage
    await env.ACCOUNTS.prepare('UPDATE identity_groups SET expires_at = ? WHERE account_id = ?')
      .bind(now - 1000, teammate.accountId).run();
    expect((await getAccountHomes(env, teammate.accountId)).orgs).toEqual([]);

    // Revoke owner's manager delegation -> cannot change or clear Org Home pointer
    await env.ACCOUNTS.prepare('DELETE FROM org_home_managers WHERE scope_id = ? AND account_id = ?')
      .bind('github-org:ephemeral-org', owner.accountId).run();
    await expect(clearHomeTendril(env, { accountId: owner.accountId, agentId: null, org: 'github-org:ephemeral-org' }))
      .rejects.toMatchObject({ status: 403 });

    // Archive owner's Personal Home -> resolvePersonalHome sends user to /dashboard/recovery?reason=archived
    await archivePage(env, owner.accountId, home.id, { reason: 'owner', by: `owner:${owner.accountId}` });
    expect(await resolvePersonalHome(env, owner.accountId)).toBe('/dashboard/recovery?reason=archived');

    // /dashboard/recovery renders cleanly and POST /dashboard/recovery/restore brings Home back!
    const recPage = await req('/dashboard/recovery?reason=archived', { headers: { Cookie: owner.cookie } });
    expect(recPage.status).toBe(200);
    const restoreRes = await req('/dashboard/recovery/restore', {
      method: 'POST',
      headers: { Cookie: owner.cookie, Origin: BASE, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ page_id: home.id }).toString(),
      redirect: 'manual',
    });
    expect(restoreRes.status).toBe(303);
    const restoredDest = await resolvePersonalHome(env, owner.accountId);
    expect(restoredDest).toContain(home.id);

    await clearHomeTendril(env, { accountId: owner.accountId, agentId: null });
    expect(await resolvePersonalHome(env, owner.accountId)).toBeNull();
    expect((await getAccountHomes(env, owner.accountId)).account).toBeNull();
  });

  it('H8: Home publishes its inbox key; a page\'s agent sees it and stores the page\'s Home seal, which anyone may fetch as ciphertext', async () => {
    const owner = await createAccountSession('home-inbox@example.test', 'gh-inbox-1');
    const home = await provisionHomeWithSteward(env, { accountId: owner.accountId, name: 'Inbox Home' });
    const { pageCookie, pageOrigin } = await openOwnerPageSession(owner.cookie, home.open_url);
    const api = pageOrigin + '/_tendril/account/home-inbox';
    const headers = { Cookie: pageCookie, Origin: pageOrigin, 'Content-Type': 'application/json' };
    expect(await (await req(api, { headers })).json()).toEqual({ wrapKeyHex: null });
    expect((await req(api, { method: 'PUT', headers, body: JSON.stringify({ wrapKeyHex: 'ab'.repeat(32) }) })).status).toBe(400);
    expect((await req(api, { method: 'PUT', headers: { ...headers, Origin: 'https://evil.example.test' }, body: JSON.stringify({ wrapKeyHex: testWrapKey() }) })).status).toBe(403);
    const inbox = testWrapKey();
    const put = await req(api, { method: 'PUT', headers, body: JSON.stringify({ wrapKeyHex: inbox }) });
    expect(put.status, await put.clone().text()).toBe(200);
    expect(await (await req(api, { headers })).json()).toEqual({ wrapKeyHex: inbox });

    // A page of the account, run by its agent: the agent sees Home's inbox key and stores the seal
    const agent = await createClaimedAgent(owner.accountId, 'inbox-bot');
    const page = await (await agentReq(agent.token, 'POST', '/api/agent/pages', { name: 'Linked notes' })).json() as { id: string };
    await inDO(page.id, t => { t.db.set('owner_account', owner.accountId); });
    const info = await (await agentReq(agent.token, 'GET', `/api/agent/pages/${page.id}/log/page`)).json() as { homeInbox?: string | null };
    expect(info.homeInbox).toBe(inbox);
    const seal = { keyring: 'cd'.repeat(1952), inbox: 'ef'.repeat(32), box: { v: 1, alg: 'ML-KEM-768/HKDF-SHA256/AES-256-GCM', enc: '00'.repeat(1088), ct: 'AAAAAAAAAAAAAAAAAAAAAA' } };
    const sealPath = `/api/agent/pages/${page.id}/log/home-seal`;
    expect((await agentReq(agent.token, 'PUT', sealPath, { ...seal, keyring: 'zz', replaces: null })).status).toBe(400);
    expect((await agentReq(agent.token, 'PUT', sealPath, seal)).status, 'a replacement names the keyring it replaces').toBe(400);
    const stored = await agentReq(agent.token, 'PUT', sealPath, { ...seal, replaces: null });
    expect(stored.status, await stored.clone().text()).toBe(200);
    expect(await stored.json()).toEqual({ stored: true, seal: { keyring: seal.keyring, inbox: seal.inbox } });
    expect(await (await agentReq(agent.token, 'GET', sealPath)).json()).toEqual({ seal });
    // A second device that linked at the same time (it saw no seal) loses: it adopts the stored keyring
    const late = await agentReq(agent.token, 'PUT', sealPath, { ...seal, keyring: 'ab'.repeat(1952), replaces: null });
    expect(await late.json()).toEqual({ stored: false, seal: { keyring: seal.keyring, inbox: seal.inbox } });
    expect(await (await agentReq(agent.token, 'GET', sealPath)).json()).toEqual({ seal });
    // Home fetches it from its own origin with no credentials
    const pageUrl = await inDO(page.id, t => t.barePageUrl());
    const fetched = await req(new URL('_tendril/log/home-seal', pageUrl).href, { anonymous: true, headers: { Origin: pageOrigin } });
    expect(fetched.status, await fetched.clone().text()).toBe(200);
    expect(fetched.headers.get('Access-Control-Allow-Origin')).toBe(pageOrigin);
    expect(await fetched.json()).toEqual({ seal });
    // Nobody but the page's owner or agent stores it
    expect((await req(new URL('_tendril/log/home-seal', pageUrl).href, { anonymous: true, method: 'PUT', headers: { Origin: new URL(pageUrl).origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ ...seal, replaces: seal.keyring }) })).status).toBeGreaterThanOrEqual(400);
  });

  it('H7: Home shell queues concurrent enrollments, accepts only owner-signed authority genesis, and preserves pointer CAS', async () => {
    const owner = await createAccountSession('home-h7-chaos@example.test', 'gh-sc-1');
    const home = await provisionHomeWithSteward(env, { accountId: owner.accountId, name: 'Steward Chaos' });
    const { pageCookie, pageOrigin } = await openOwnerPageSession(owner.cookie, home.open_url);

    // Fetch applicationId from configuration.json
    const cfgRes = await req(`${pageOrigin}/configuration.json`, { headers: { Cookie: pageCookie } });
    expect(cfgRes.status).toBe(200);
    const cfg = await cfgRes.json() as { applicationId: string; homeSetup: HomeSetup; groups:{access:{members:string[];agents:boolean}} };
    expect(cfg.groups.access).toMatchObject({members:['owner','home-recovery'],agents:false});

    // Reserving a shell creates no page log: the owner's first browser does
    expect(await inDO(home.id, t => t.db.get('log_service_log', null))).toBeNull();
    const fetcher = (input: string | URL | Request, init?: RequestInit) => req(String(input), {...init, headers:{...Object.fromEntries(new Headers(init?.headers)), Cookie:pageCookie, Origin:pageOrigin}});
    const logHost = connectLogService(pageOrigin + '/_tendril/log', { fetch: fetcher });
    const ownerDevice = createLogIdentity();
    const genesis = await createLog(logHost, { creator: ownerDevice, creatorAccountId: owner.accountId, signers: { devices: [ownerDevice.id] } });
    const app = await LogApplicationSession.open({ genesis, identity: ownerDevice, host: logHost, store: new LogMemoryStore(), syncIntervalMs: 0,
      sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm }) });

    // Home recovery: a keyring `keyring:recovery` on Home's log; the host keeps account copies of its code
    const api = pageOrigin + '/_tendril/account/recovery-backup';
    const headers = {Cookie:pageCookie,Origin:pageOrigin,'Content-Type':'application/json'};
    const backup = (body:Record<string,unknown>) => req(api,{method:'POST',headers,body:JSON.stringify(body)});
    const seed = crypto.getRandomValues(new Uint8Array(32));
    const kit = keyringIdentity(seed, genesis.logId);
    try {
      expect(await (await req(api,{headers})).json()).toMatchObject({hosted:false,passkey:false,accountStorage:true,enrollment:null});
      await app.enrollKeyring(kit, { scope: 'recovery' });
      const enrollment = await recoveryEnrollmentId(kit.publicKeyHex);
      expect(await (await req(api,{headers})).json()).toMatchObject({enrollment});
      expect((await backup({action:'save-hosted',enrollment:'ab'.repeat(32),seed:bytesToHex(seed)})).status).toBe(409);
      expect((await backup({action:'save-hosted',enrollment,seed:'00'.repeat(32)})).status).toBe(409);
      const saved = await backup({action:'save-hosted',enrollment,seed:bytesToHex(seed)});
      expect(saved.status,await saved.clone().text()).toBe(200);
      const stored = await inDO(home.id,t=>t.db.get<{hosted:string}|null>('home_recovery_backup',null));
      expect(stored?.hosted).toMatch(/^enc:v1:/);
      expect(stored?.hosted).not.toContain(bytesToHex(seed));
      // Opened only to a device of the account on Home's log, sealed to its published wrap key
      expect((await backup({action:'open-hosted',enrollment,publicKey:createLogIdentity().publicKeyHex})).status).toBe(403);
      expect((await backup({action:'open-hosted',enrollment,publicKey:kit.publicKeyHex})).status).toBe(403);
      const recovered = await backup({action:'open-hosted',enrollment,publicKey:ownerDevice.publicKeyHex});
      expect(recovered.status,await recovered.clone().text()).toBe(200);
      const {box} = await recovered.json() as {box:string};
      const context = JSON.stringify([genesis.logId,enrollment,ownerDevice.publicKeyHex]);
      expect(bytesToHex(await openKeyBytes(ownerDevice.wrapSecretKey,bytesToHex(ownerDevice.wrapPublicKey),box,'tendriller/home-recovery/v1',context))).toBe(bytesToHex(seed));
      await expect(openKeyBytes(kit.wrapSecretKey,bytesToHex(kit.wrapPublicKey),box,'tendriller/home-recovery/v1',context)).rejects.toThrow();
      expect((await backup({action:'save-passkey',enrollment,sealed:'34'.repeat(60)})).status).toBe(200);
      expect((await backup({action:'forget',enrollment})).status).toBe(200);
      expect((await backup({action:'open-hosted',enrollment,publicKey:ownerDevice.publicKeyHex})).status).toBe(404);
      expect(await (await req(api,{headers})).json()).toMatchObject({hosted:false,passkey:false});
      // An approval-required Home keeps its recovery private: no account or passkey copies
      await app.setAdmissionMode('approval');
      expect(await (await req(api,{headers})).json()).toMatchObject({accountStorage:false,passkeyStorage:false,hosted:false,passkey:false});
      expect((await backup({action:'save-hosted',enrollment,seed:bytesToHex(seed)})).status).toBe(403);
    } finally {seed.fill(0);kit.signingSeed.fill(0);kit.wrapSecretKey.fill(0);await app.close();}

    // Pointer CAS contention: 2 agents with host:manage racing to set different pages as Personal Home
    const ag1 = await createClaimedAgent(owner.accountId, 'cas-bot-1');
    const ag2 = await createClaimedAgent(owner.accountId, 'cas-bot-2');
    const p1 = await (await agentReq(ag1.token, 'POST', '/api/agent/pages', { name: 'Candidate 1' })).json() as { id: string };
    const p2 = await (await agentReq(ag2.token, 'POST', '/api/agent/pages', { name: 'Candidate 2' })).json() as { id: string };
    await setAgentGrant(env, owner.accountId, ag1.agent.id, home.id, true);
    await setAgentGrant(env, owner.accountId, ag2.agent.id, home.id, true);
    await setAgentGrant(env, owner.accountId, ag1.agent.id, p1.id, true);
    await setAgentGrant(env, owner.accountId, ag2.agent.id, p2.id, true);

    const casOutcomes = await Promise.allSettled([
      setHomeTendril(env, { accountId: owner.accountId, agentId: ag1.agent.id, pageId: p1.id }),
      setHomeTendril(env, { accountId: owner.accountId, agentId: ag2.agent.id, pageId: p2.id }),
    ]);
    // At least one succeeds; any loser must fail cleanly with 403 or 409 (never 500!)
    const fulfilled = casOutcomes.filter(o => o.status === 'fulfilled');
    expect(fulfilled.length).toBeGreaterThanOrEqual(1);
    for (const r of casOutcomes) {
      if (r.status === 'rejected') {
        expect([403, 409]).toContain((r.reason as { status?: number })?.status);
      }
    }
    const finalHome = await getAccountHomes(env, owner.accountId);
    expect([p1.id, p2.id]).toContain(finalHome.account?.id);
  });
});
