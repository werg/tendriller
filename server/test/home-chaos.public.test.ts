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
 *   H7. Cloud Steward concurrent 5-device enrollment storm, unauthorized admit/mode, and clean exit
 */
import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { createSigningIdentity, encodeRecord, signRecord } from '@chronolog/authority';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import sqliteCasWasm from '@chronolog/peer-session/sqlite-cas.wasm';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { openKeyBytes } from '../../contract/key-envelope.mjs';
import { synchronizeHost } from '../../session/host-sync.mjs';
import { deriveKeyringKeys } from '../../session/keyring.mjs';
import { bytesToHex, createApplicationSession, openApplicationDevice, createLogGenesis } from '@chronolog/peer-session';
import { HOME_INITIALIZATION_DOMAIN, homeInitializationPayload, type HomeSetup } from '../../contract/home-setup.mjs';
import { authorityRecord } from '../../contract/authority.mjs';
import { createJoinCode, setAgentGrant } from '../src/agents';
import { ENROLLMENT_REQUEST_DOMAIN } from '../src/authority';
import { readControlState } from '../src/control-replay';
import { rosterMembers } from '../src/control-state';
import { clearHomeTendril, getAccountHomes, setHomeTendril } from '../src/home-tendrils';
import { sha256Hex } from '../src/ids';
import { generateWrapKeyPair } from '../src/mcp-crypto';
import { archiveForHeadroom, archivePage, runQuotaCheck } from '../src/page-lifecycle';
import { provisionHomeWithSteward, resolveOrProvisionPersonalHome } from '../src/steward';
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

async function makeEnrollmentProof(applicationId: string) {
  const identity = await createSigningIdentity();
  const wrap = await generateWrapKeyPair();
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
  const signed = await signRecord(ENROLLMENT_REQUEST_DOMAIN, {
    applicationId,
    publicKey: identity.publicKey,
    wrapKey: wrap.publicKeyHex,
    issuedAt: Date.now(),
    nonce,
  }, identity);
  return { identity, wrap, proof: authorityRecord(encodeRecord(signed)) };
}

describe('Home Tendril chaos: host-bridge security, provisioning races, lifecycle resilience & Steward concurrency', () => {
  it('H1+H2: enforces strict owner-browser-only boundaries, blocks agent self-grant escalation and canonical Home destruction, and enforces CSRF/isolation', async () => {
    const owner = await createAccountSession('home-sec-owner@example.test', 'gh-sec-1');
    const outsider = await createAccountSession('home-sec-outsider@example.test', 'gh-sec-2');

    // Provision Personal Home
    const home = await provisionHomeWithSteward(env, { accountId: owner.accountId, name: 'Sec Home', mode: 'stay' });
    const { pageCookie, pageOrigin } = await openOwnerPageSession(owner.cookie, home.open_url);

    // Create a sensitive private page owned by owner that homeAgent is NOT granted to
    const otherAgent = await createClaimedAgent(owner.accountId, 'other-bot');
    const secretPageRes = await agentReq(otherAgent.token, 'POST', '/api/agent/pages', { name: 'Tax Returns' });
    expect(secretPageRes.status).toBe(201);
    const secretPage = await secretPageRes.json() as { id: string; open_url: string };

    // Create a Home agent granted ONLY to the canonical Personal Home (with host:manage!)
    const homeAgent = await createClaimedAgent(owner.accountId, 'home-agent');
    await setAgentGrant(env, owner.accountId, homeAgent.agent.id, home.id, true);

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
      Array.from({ length: 6 }, () => provisionHomeWithSteward(env, { accountId: owner.accountId, mode: 'stay', replaceExisting: false })),
    );
    const uniquePersonalIds = new Set(personalBurst.map(r => r.id));
    expect(uniquePersonalIds.size).toBe(1);

    // Calling provision AGAIN sequentially with replaceExisting: false (Personal) returns the same ID
    const secondPersonal = await provisionHomeWithSteward(env, { accountId: owner.accountId, mode: 'stay', replaceExisting: false });
    expect(secondPersonal.id).toBe(personalBurst[0].id);

    // 4 concurrent Org Home provisions + 1 sequential retry with replaceExisting: false MUST return ONE Org Home (no duplicates!)
    const orgBurst = await Promise.all(
      Array.from({ length: 4 }, () => provisionHomeWithSteward(env, { accountId: owner.accountId, org: 'github-org:chaos-inc', mode: 'stay', replaceExisting: false })),
    );
    const uniqueOrgIds = new Set(orgBurst.map(r => r.id));
    expect(uniqueOrgIds.size).toBe(1);

    const orgRetry = await provisionHomeWithSteward(env, { accountId: owner.accountId, org: 'github-org:chaos-inc', mode: 'stay', replaceExisting: false });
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

    const personal = await provisionHomeWithSteward(env, { accountId: owner.accountId, name: 'Keep Personal', mode: 'stay' });
    const orgHome = await provisionHomeWithSteward(env, { accountId: owner.accountId, org: 'github-org:keep-home', name: 'Keep Org', mode: 'stay' });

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

    const home = await provisionHomeWithSteward(env, { accountId: owner.accountId, name: 'Life Home', mode: 'stay' });
    const orgHome = await provisionHomeWithSteward(env, { accountId: owner.accountId, org: 'github-org:ephemeral-org', name: 'Org Home', mode: 'stay' });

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

    // Archive owner's Personal Home -> resolveOrProvisionPersonalHome sends user to /dashboard/recovery?reason=archived
    await archivePage(env, owner.accountId, home.id, { reason: 'owner', by: `owner:${owner.accountId}` });
    expect(await resolveOrProvisionPersonalHome(env, owner.accountId)).toBe('/dashboard/recovery?reason=archived');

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
    const restoredDest = await resolveOrProvisionPersonalHome(env, owner.accountId);
    expect(restoredDest).toContain(home.id);

    // Clear Personal Home pointer -> next resolveOrProvisionPersonalHome auto-provisions a fresh Home!
    await clearHomeTendril(env, { accountId: owner.accountId, agentId: null });
    const freshDest = await resolveOrProvisionPersonalHome(env, owner.accountId);
    expect(freshDest).toContain('/auth/page?tendril=');
    const afterHomes = await getAccountHomes(env, owner.accountId);
    expect(afterHomes.account).not.toBeNull();
    expect(afterHomes.account!.id).not.toBe(home.id);
  });

  it('H7: Home shell queues concurrent enrollments, accepts only owner-signed authority genesis, and preserves pointer CAS', async () => {
    const owner = await createAccountSession('home-steward-chaos@example.test', 'gh-sc-1');
    const intruder = await createAccountSession('home-steward-intruder@example.test', 'gh-sc-2');
    const home = await provisionHomeWithSteward(env, { accountId: owner.accountId, name: 'Steward Chaos', mode: 'stay' });
    const { pageCookie, pageOrigin } = await openOwnerPageSession(owner.cookie, home.open_url);

    // Fetch applicationId from configuration.json
    const cfgRes = await req(`${pageOrigin}/configuration.json`, { headers: { Cookie: pageCookie } });
    expect(cfgRes.status).toBe(200);
    const cfg = await cfgRes.json() as { applicationId: string; homeSetup: HomeSetup; groups:{access:{members:string[];agents:boolean}} };
    expect(cfg.groups.access).toMatchObject({members:['owner','home-recovery'],agents:false});

    // Fire 5 concurrent browser enrollments simultaneously!
    const proofs = await Promise.all(Array.from({ length: 5 }, () => makeEnrollmentProof(cfg.applicationId)));
    const enrollResponses = await Promise.all(proofs.map(pr => req(`${pageOrigin}/_tendril/peers/enrollment`, {
      method: 'POST',
      headers: { Cookie: pageCookie, Origin: pageOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'enroll', proof: pr.proof }),
    })));
    for (const r of enrollResponses) expect(r.status).toBe(200);

    // Reserving a shell never manufactures host-controlled genesis or admits its queued devices.
    expect(await inDO(home.id, async t => await readControlState(t))).toBeNull();
    const metadata = await (await req(`${pageOrigin}/_tendril/application?bootstrap=1`, { headers:{Cookie:pageCookie} })).json() as {hostAttestationKey:string;admissionAccounts:string[]};
    const initializer = proofs[0]!;
    const created = await createLogGenesis({creator:{publicKey:initializer.identity.publicKey,wrapKey:initializer.wrap.publicKeyHex,
      subject:'device',reader:true,writer:true,administrator:true,publisher:true}, privateLog:true,
      admission:{hostKey:metadata.hostAttestationKey,mode:'attested',accounts:metadata.admissionAccounts,grant:{reader:true,writer:true,administrator:true,publisher:true}},
      authority:{format:'chronolog-authority/v1',controllers:[initializer.identity.publicKey],threshold:1},
      outbox:{format:'chronolog-outbox/v1',authority:'self',channels:['invitations','messages']}});
    const initialize = (initializationProof?:unknown) => req(`${pageOrigin}/_tendril/peers/enrollment`, {
      method:'POST', headers:{Cookie:pageCookie,Origin:pageOrigin,'Content-Type':'application/json'},
      body:JSON.stringify({action:'initialize',genesis:authorityRecord(created.genesisBytes),
        casNodes:created.casNodes.filter(n=>n.partition!=='private').map(n=>({hash:n.hash,bytes:bytesToHex(n.bytes)})),initializationProof}),
    });
    const missing = await initialize();
    expect(missing.status).toBe(400);
    expect((await missing.json() as {error:{code:string}}).error.code).toBe('home_initialization_proof_invalid');
    const wrongPage = await signRecord(HOME_INITIALIZATION_DOMAIN,{...homeInitializationPayload(cfg.homeSetup,created.logId),pageId:'another-page'},initializer.identity);
    const wrong = await initialize(authorityRecord(encodeRecord(wrongPage)));
    expect(wrong.status).toBe(400);
    expect((await wrong.json() as {error:{code:string}}).error.code).toBe('home_initialization_proof_invalid');
    const otherSigner = await signRecord(HOME_INITIALIZATION_DOMAIN,homeInitializationPayload(cfg.homeSetup,created.logId),proofs[1]!.identity);
    expect((await initialize(authorityRecord(encodeRecord(otherSigner)))).status).toBe(400);
    const correct = authorityRecord(encodeRecord(await signRecord(HOME_INITIALIZATION_DOMAIN,homeInitializationPayload(cfg.homeSetup,created.logId),initializer.identity)));
    const initialized = await initialize(correct);
    expect(initialized.status, await initialized.clone().text()).toBe(200);
    expect((await initialize(correct)).status).toBe(200);
    const admittedKeys = await inDO(home.id, async t => rosterMembers((await readControlState(t))!).map(m=>m.publicKey));
    expect(admittedKeys).toEqual([initializer.identity.publicKey]);

    const api = pageOrigin + '/_tendril/account/recovery-backup';
    const headers = {Cookie:pageCookie,Origin:pageOrigin,'Content-Type':'application/json'};
    const backup = (body:Record<string,unknown>) => req(api,{method:'POST',headers,body:JSON.stringify(body)});
    const device = await openApplicationDevice({store:new MemoryBytesStore(),create:true,managedSigner:initializer.identity,
      managedWrapKey:{publicKey:initializer.wrap.publicKeyHex,privateKey:initializer.wrap.privateKeyBytes}});
    const session = await createApplicationSession({device,genesis:created.genesisBytes,casNodes:created.casNodes,epochKeys:new Map([[0,created.epoch0Key!]]),
      wasmModule:quickJsWasm,sqliteWasmModule:sqliteCasWasm});
    const seed = crypto.getRandomValues(new Uint8Array(32));
    const kit = await deriveKeyringKeys(seed,created.logId);
    try {
      const {id:enrollment} = await session.authority.endorse({operationId:'store-kit',command:{action:'setRecovery',epoch:'root',nonce:'ad'.repeat(16),key:kit.publicKey}});
      const member = await session.admitMember({publicKey:kit.publicKey,wrapKey:kit.wrapKey.publicKey,subject:'keyring',scopes:['keyring:recovery'],reader:true});
      expect((await member.materialized()).outcome).toBe('accepted');
      const fetcher = (url:string|URL|Request,init?:RequestInit) => req(String(url),{...init,headers:{...Object.fromEntries(new Headers(init?.headers)),Cookie:pageCookie,Origin:pageOrigin}});
      await synchronizeHost(session,{syncEndpoint:{baseUrl:pageOrigin + '/_tendril',fetch:fetcher}});
      expect(await (await req(api,{headers})).json()).toMatchObject({hosted:false,passkey:false,accountStorage:true});
      expect((await backup({action:'save-hosted',enrollment,seed:'00'.repeat(32)})).status).toBe(409);
      const saved = await backup({action:'save-hosted',enrollment,seed:bytesToHex(seed)});
      expect(saved.status,await saved.clone().text()).toBe(200);
      const stored = await inDO(home.id,t=>t.db.get<{hosted:string}|null>('home_recovery_backup',null));
      expect(stored?.hosted).toMatch(/^enc:v1:/);
      expect(stored?.hosted).not.toContain(bytesToHex(seed));
      const newDevice = await makeEnrollmentProof(cfg.applicationId);
      const res = await req(pageOrigin + '/_tendril/peers/enrollment',{method:'POST',headers,body:JSON.stringify({action:'enroll',proof:newDevice.proof})});
      const {attestation} = await res.json() as {attestation:string};
      const recovered = await backup({action:'open-hosted',enrollment,attestation});
      expect(recovered.status,await recovered.clone().text()).toBe(200);
      const {box} = await recovered.json() as {box:string};
      const context = JSON.stringify([created.logId,enrollment,newDevice.identity.publicKey]);
      const open = (d:typeof newDevice) => openKeyBytes(d.wrap.privateKeyBytes,d.wrap.publicKeyHex,box,'tendriller/home-recovery/v1',context);
      expect(bytesToHex(await open(newDevice))).toBe(bytesToHex(seed));
      await expect(open(initializer)).rejects.toThrow();
      expect((await backup({action:'save-passkey',enrollment,sealed:'34'.repeat(60)})).status).toBe(200);
      expect((await backup({action:'remove-hosted',enrollment})).status).toBe(200);
      expect((await backup({action:'open-hosted',enrollment,attestation})).status).toBe(404);
      expect(await (await req(api,{headers})).json()).toMatchObject({hosted:false,passkey:true});
      expect((await backup({action:'save-hosted',enrollment,seed:bytesToHex(seed)})).status).toBe(200);
      const strict = await session.submit({visibility:'public',updates:[{topic:'$admission',input:{action:'setMode',mode:'paranoid'}}]});
      expect((await strict.materialized()).outcome).toBe('accepted');
      await synchronizeHost(session,{syncEndpoint:{baseUrl:pageOrigin + '/_tendril',fetch:fetcher}});
      expect(await inDO(home.id,t=>t.db.get('home_recovery_backup',null))).toBeNull();
      expect(await (await req(api,{headers})).json()).toMatchObject({accountStorage:false,passkeyStorage:false,hosted:false,passkey:false});
    } finally {kit.wipe();seed.fill(0);await session.close();}

    // Intruder cannot toggle Steward mode
    const intruderMode = await req(`${pageOrigin}/_tendril/participants/steward/mode`, {
      method: 'POST',
      anonymous: true,
      headers: { Cookie: intruder.cookie, Origin: pageOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'exit-after-first' }),
    });
    expect([401, 403]).toContain(intruderMode.status);

    // No implicit host participant exists; a future one requires explicit device authorization.
    const modeRes = await req(`${pageOrigin}/_tendril/participants/steward/mode`, {
      method: 'POST',
      headers: { Cookie: pageCookie, Origin: pageOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'exit-after-first' }),
    });
    expect(modeRes.status).toBe(404);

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
