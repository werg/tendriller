import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { createSigningIdentity, encodeRecord, signRecord } from '@chronolog/authority';
import { authorityRecord } from '../../contract/authority.mjs';
import { ENROLLMENT_REQUEST_DOMAIN } from '../src/authority';
import { runCloudParticipantSession } from '../src/cloud-participants';
import { readControlState } from '../src/control-replay';
import { isAdministrator, rosterMembers, servedRelease } from '../src/control-state';
import { sha256Hex } from '../src/ids';
import { generateWrapKeyPair } from '../src/mcp-crypto';
import { createOwnerPage } from '../src/owner-pages';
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
  return { accountId, subject, cookie: `__Host-tendriller=${token}` };
}

async function openOwnerPageSession(accountCookie: string, openUrl: string) {
  // Exchange the service cookie at `/auth/page` -> follow redirect to `_tendril/auth/session` -> capture page cookie.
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
  return {
    identity,
    wrap,
    proof: authorityRecord(encodeRecord(signed)),
  };
}

describe('Cloudflare-hosted Tendril Steward & Home-as-Dashboard', () => {
  it('provisions Home with Cloud Steward, admits new browsers over pure HTTP (no WebSockets), serves canonical Home Account API, redirects /dashboard, and exits cleanly', async () => {
    const owner = await createAccountSession('steward-owner@example.test', 'gh-steward-1');

    // 1. Provision Personal Home Tendril via POST /dashboard/home/provision
    const provRes = await req('/dashboard/home/provision', {
      method: 'POST',
      headers: {
        Cookie: owner.cookie,
        Origin: BASE,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ name: 'My Cloud Home', mode: 'stay' }),
    });
    expect(provRes.status).toBe(201);
    const provisioned = await provRes.json() as {
      id: string;
      name: string;
      bare_url: string;
      open_url: string;
      mode: string;
      stewardPublicKey: string;
      home: { account: { id: string } | null };
    };
    expect(provisioned.mode).toBe('stay');
    expect(provisioned.stewardPublicKey).toMatch(/^[0-9a-f]{3904}$/);
    expect(provisioned.home.account?.id).toBe(provisioned.id);

    // 2. GET / renders landing page with a prominent /home CTA (no cross-domain auto-redirect);
    //    GET /home and GET /dashboard redirect straight into Personal Home; /dashboard/recovery provides escape hatch.
    const rootLanding = await req('/', { headers: { Cookie: owner.cookie }, redirect: 'manual' });
    expect(rootLanding.status).toBe(200);
    const rootLandingHtml = await rootLanding.text();
    expect(rootLandingHtml).toContain('Open my Home');
    expect(rootLandingHtml).toContain('href="/home"');

    const homeRedirect = await req('/home', { headers: { Cookie: owner.cookie }, redirect: 'manual' });
    expect(homeRedirect.status).toBe(302);
    expect(homeRedirect.headers.get('Location')).toContain(provisioned.id);

    const landingRes = await req('/?home=1', { headers: { Cookie: owner.cookie } });
    expect(landingRes.status).toBe(200);
    const landingHtml = await landingRes.text();
    expect(landingHtml).toContain('href="/home"');
    expect(landingHtml).toContain('Open my Home');

    const dashRedirect = await req('/dashboard', { headers: { Cookie: owner.cookie }, redirect: 'manual' });
    expect(dashRedirect.status).toBe(302);
    expect(dashRedirect.headers.get('Location')).toContain(provisioned.id);

    const recoveryRes = await req('/dashboard/recovery', { headers: { Cookie: owner.cookie } });
    expect(recoveryRes.status).toBe(200);
    const recoveryHtml = await recoveryRes.text();
    expect(recoveryHtml).toContain('Recover or replace your Home Tendril');
    expect(recoveryHtml).not.toContain('classic=1');

    // ?classic=1 is deleted: /dashboard?classic=1 routes straight to Personal Home too.
    const classicRes = await req('/dashboard?classic=1', { headers: { Cookie: owner.cookie }, redirect: 'manual' });
    expect(classicRes.status).toBe(302);
    expect(classicRes.headers.get('Location')).toContain(provisioned.id);

    // Verify signed on-log `$publications` release exists immediately after Steward bootstrap,
    // references shared runtime WASM (zero duplicated .wasm files), and Cloud Steward itself
    // holds ZERO admin/writer/publisher privileges (only reader + scope:steward)!
    const initialCheck = await inDO(provisioned.id, async t => {
      const state = await readControlState(t);
      const rel = state ? servedRelease(state) : null;
      const stewardMember = state ? rosterMembers(state).find(m => m.publicKey === provisioned.stewardPublicKey) : null;
      let secondPublishCode: string | null = null;
      if (rel) {
        await runCloudParticipantSession(t, 'steward', async session => {
          const op = await session.submit({
            visibility: 'public',
            awaitMaterialized: true,
            updates: [{
              topic: '$publications',
              input: {
                action: 'publish',
                entry: rel.entry,
                files: rel.files.map(f => ({ path: f.path, hash: f.hash, size: f.size, type: f.type })),
                treeRoot: rel.treeRoot ?? '',
              },
            }],
          });
          secondPublishCode = (await op.materialized()).rejectionCode ?? null;
        }, { includeAppHistory: false });
      }
      return {
        pub: rel ? { entry: rel.entry, treeRoot: rel.treeRoot, files: rel.files.map(f => f.path) } : null,
        stewardMember,
        secondPublishCode,
      };
    });
    expect(initialCheck.pub).not.toBeNull();
    expect(initialCheck.pub?.entry).toBe('index.html');
    expect(initialCheck.pub?.treeRoot).toMatch(/^cas:sha256-[0-9a-f]{64}$/);
    expect(initialCheck.pub?.files.some(p => p.endsWith('.wasm'))).toBe(false);
    expect(initialCheck.stewardMember).toMatchObject({
      reader: true,
      writer: false,
      administrator: false,
      publisher: true,
    });
    expect(initialCheck.secondPublishCode).toBe('steward_bootstrap_publish_only');

    // 3. Establish first-party page session on Home Tendril
    const { pageCookie, pageOrigin } = await openOwnerPageSession(owner.cookie, provisioned.open_url);

    // Confirm generalized Cloud Participants API lists steward + available roles
    const listPartRes = await req(`${pageOrigin}/_tendril/participants`, {
      headers: { Cookie: pageCookie },
    });
    expect(listPartRes.status).toBe(200);
    const listPart = await listPartRes.json() as {
      participants: Array<{ id: string; kind: string; onLog: boolean; publicKey: string }>;
      roles: Array<{ kind: string }>;
    };
    expect(listPart.roles.some(r => r.kind === 'steward')).toBe(true);
    expect(listPart.participants).toEqual([
      expect.objectContaining({ id: 'steward', kind: 'steward', onLog: true, publicKey: provisioned.stewardPublicKey }),
    ]);

    // Confirm unified participant status endpoint reports attached + onLog (and legacy /_tendril/steward/* alias is gone)
    const statusRes = await req(`${pageOrigin}/_tendril/participants/steward`, {
      headers: { Cookie: pageCookie },
    });
    expect(statusRes.status).toBe(200);
    const status = await statusRes.json() as { attached: boolean; onLog: boolean; publicKey: string; config: { mode: string } };
    expect(status).toMatchObject({ attached: true, onLog: true, publicKey: provisioned.stewardPublicKey, config: { mode: 'stay' } });

    const removedAliasRes = await req(`${pageOrigin}/_tendril/steward/status`, {
      headers: { Cookie: pageCookie },
    });
    expect(removedAliasRes.status).toBe(404);

    // Confirm Home UI bundle files were published cleanly
    const htmlRes = await req(`${pageOrigin}/`, { headers: { Cookie: pageCookie } });
    expect(htmlRes.status).toBe(200);
    expect(await htmlRes.text()).toContain('<title>My Cloud Home</title>');

    // 4. Zero-WebSocket pure-HTTP 1-RTT device enrollment -> Cloud Steward admits browser immediately!
    const cfgRes = await req(`${pageOrigin}/configuration.json`, { headers: { Cookie: pageCookie } });
    expect(cfgRes.status).toBe(200);
    const cfg = await cfgRes.json() as { applicationId: string };
    const appId = cfg.applicationId;
    expect(appId).toMatch(/^[0-9a-f]{64}$/);
    const dev1 = await makeEnrollmentProof(appId);

    const enrollRes = await req(`${pageOrigin}/_tendril/peers/enrollment`, {
      method: 'POST',
      headers: {
        Cookie: pageCookie,
        Origin: pageOrigin,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ action: 'enroll', proof: dev1.proof }),
    });
    expect(enrollRes.status).toBe(200);

    // Verify in DO control state that dev1 was IMMEDIATELY admitted as administrator by Cloud Steward!
    const afterAdmit = await inDO(provisioned.id, async t => {
      const state = await readControlState(t);
      return state ? {
        isAdmin: isAdministrator(state, dev1.identity.publicKey),
        members: rosterMembers(state).map(m => m.publicKey),
      } : null;
    });
    expect(afterAdmit?.isAdmin).toBe(true);
    expect(afterAdmit?.members).toContain(dev1.identity.publicKey);
    expect(afterAdmit?.members).toContain(provisioned.stewardPublicKey);

    // 5. Same-origin canonical Home Account API works on Home, but returns 403 on any non-Home page!
    const overviewRes = await req(`${pageOrigin}/_tendril/account/overview`, {
      headers: { Cookie: pageCookie },
    });
    expect(overviewRes.status).toBe(200);
    const overview = await overviewRes.json() as {
      starterPrompt: string;
      account: { id: string; limits: { activePages: number | null }; usage: { active_pages: number } };
      pages: Array<{ id: string }>;
      homes: { account: { id: string } };
    };
    expect(overview.account.id).toBe(owner.accountId);
    expect(overview.homes.account.id).toBe(provisioned.id);
    expect(overview.pages.some(p => p.id === provisioned.id)).toBe(true);
    expect(overview.starterPrompt).toContain('/agent.md');

    // Canonical Home also serves Billing, Domains, and Connections JSON APIs directly.
    const [billRes, domRes, connRes] = await Promise.all([
      req(`${pageOrigin}/_tendril/account/billing`, { headers: { Cookie: pageCookie } }),
      req(`${pageOrigin}/_tendril/account/domains`, { headers: { Cookie: pageCookie } }),
      req(`${pageOrigin}/_tendril/account/connections`, { headers: { Cookie: pageCookie } }),
    ]);
    expect(billRes.status).toBe(200);
    expect((await billRes.json() as { plan: string }).plan).toBe('free');
    expect(domRes.status).toBe(200);
    expect(Array.isArray((await domRes.json() as { domains: unknown[] }).domains)).toBe(true);
    expect(connRes.status).toBe(200);
    expect(Array.isArray((await connRes.json() as { oauthClients: unknown[] }).oauthClients)).toBe(true);

    // Create a second non-Home page owned by the same account and verify `/_tendril/account/overview` is 403 there!
    const otherPage = await createOwnerPage(env, owner.accountId, { name: 'Ordinary Note' });
    const otherSess = await openOwnerPageSession(owner.cookie, otherPage.open_url!);
    const forbiddenOverview = await req(`${otherSess.pageOrigin}/_tendril/account/overview`, {
      headers: { Cookie: otherSess.pageCookie },
    });
    expect(forbiddenOverview.status).toBe(403);
    const forbiddenBody = await forbiddenOverview.json() as { error: { code: string } };
    expect(forbiddenBody.error.code).toBe('personal_home_required');

    // 6. Sovereign exit: calling POST /_tendril/participants/steward/exit wipes Steward keys so new devices are NOT host-admitted!
    const exitRes = await req(`${pageOrigin}/_tendril/participants/steward/exit`, {
      method: 'POST',
      headers: { Cookie: pageCookie, Origin: pageOrigin, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(exitRes.status).toBe(200);
    expect(await exitRes.json()).toEqual({ exited: true, removedKeys: true });

    const statusAfterExit = await (await req(`${pageOrigin}/_tendril/participants/steward`, { headers: { Cookie: pageCookie } })).json() as { id: string; attached: boolean; onLog: boolean };
    expect(statusAfterExit).toEqual({ id: 'steward', attached: false, onLog: false });

    // A second device enrolling after Steward exit is NOT auto-admitted by the host!
    const dev2 = await makeEnrollmentProof(appId);
    const enroll2 = await req(`${pageOrigin}/_tendril/peers/enrollment`, {
      method: 'POST',
      headers: { Cookie: pageCookie, Origin: pageOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'enroll', proof: dev2.proof }),
    });
    expect(enroll2.status).toBe(200);

    const afterExitEnroll = await inDO(provisioned.id, async t => {
      const state = await readControlState(t);
      return state ? rosterMembers(state).some(m => m.publicKey === dev2.identity.publicKey) : false;
    });
    expect(afterExitEnroll).toBe(false);

    // 7. Recovery escape hatch routes:
    //    - `/_tendril/recovery?reason=locked` on Home redirects straight to `/dashboard/recovery?reason=locked`.
    const pageRecoveryRes = await req(`${pageOrigin}/_tendril/recovery?reason=locked`, {
      headers: { Cookie: pageCookie },
      redirect: 'manual',
    });
    expect(pageRecoveryRes.status).toBe(302);
    expect(pageRecoveryRes.headers.get('Location')).toBe(`${BASE}/dashboard/recovery?reason=locked`);

    //    - When Personal Home is archived, GET / and GET /dashboard automatically route to `/dashboard/recovery?reason=archived`!
    const archRes = await req('/dashboard/pages/bulk', {
      method: 'POST',
      headers: {
        Cookie: owner.cookie,
        Origin: BASE,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: `action=archive&ids=${provisioned.id}`,
      redirect: 'manual',
    });
    expect(archRes.status).toBe(303);
    const archivedHome = await req('/home', { headers: { Cookie: owner.cookie }, redirect: 'manual' });
    expect(archivedHome.status).toBe(302);
    expect(archivedHome.headers.get('Location')).toBe('/dashboard/recovery?reason=archived');

    const archivedDash = await req('/dashboard', { headers: { Cookie: owner.cookie }, redirect: 'manual' });
    expect(archivedDash.status).toBe(302);
    expect(archivedDash.headers.get('Location')).toBe('/dashboard/recovery?reason=archived');

    const archivedRecoveryHtml = await (await req('/dashboard/recovery?reason=archived', { headers: { Cookie: owner.cookie } })).text();
    expect(archivedRecoveryHtml).toContain('Your Personal Home Tendril is currently archived');
    expect(archivedRecoveryHtml).toContain('Restore my archived Home');
  });

  it('auto-provisions Personal Home on first /dashboard visit, exposes safe account APIs to Home-granted agents, and redirects OAuth cancel cleanly', async () => {
    const owner = await createAccountSession('autoprovision@example.test');

    // First GET /dashboard auto-provisions Personal Home and redirects straight into it.
    const firstVisit = await req('/dashboard', { headers: { Cookie: owner.cookie }, redirect: 'manual' });
    expect(firstVisit.status).toBe(302);
    const firstDest = firstVisit.headers.get('Location') ?? '';
    expect(firstDest).toContain('/auth/page?tendril=');

    const homeInfo = await (await req('/dashboard/home', { headers: { Cookie: owner.cookie } })).json() as {
      home: { account: { id: string } | null };
    };
    expect(homeInfo.home.account?.id).toMatch(/^[a-z2-7]{12}$/);
    const homeId = homeInfo.home.account!.id;

    // Join an account agent and grant it access to Personal Home.
    const joinIssued = await (await req('/dashboard/agents/join', {
      method: 'POST',
      headers: { Cookie: owner.cookie, Origin: BASE },
    })).json() as { code: string };
    const joined = await (await req('/api/agents/join', {
      method: 'POST',
      anonymous: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: joinIssued.code, handle: 'home-ops', publicKey: testPublicKey(), wrapKey: testWrapKey() }),
    })).json() as { token: string; agent: { id: string } };
    const grantRes = await req(`/dashboard/t/${homeId}/agents`, {
      method: 'POST',
      headers: { Cookie: owner.cookie, Origin: BASE, 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent: joined.agent.id, granted: true }),
    });
    expect(grantRes.status).toBe(200);

    // Granted Home agent can READ billing/quotas and domains through Home.
    const agentBill = await agentReq(joined.token, 'GET', `/api/agent/pages/${homeId}/account/billing`);
    expect(agentBill.status).toBe(200);
    expect((await agentBill.json() as { plan: string }).plan).toBe('free');

    const agentDoms = await agentReq(joined.token, 'GET', `/api/agent/pages/${homeId}/account/domains`);
    expect(agentDoms.status).toBe(200);
    expect(Array.isArray((await agentDoms.json() as { domains: unknown[] }).domains)).toBe(true);

    // Financial & account-destructive endpoints stay strictly owner-browser-only!
    const agentCheckout = await agentReq(joined.token, 'POST', `/api/agent/pages/${homeId}/account/billing/checkout`, { plan: 'pro', interval: 'month' });
    expect(agentCheckout.status).toBe(403);
    expect((await agentCheckout.json() as { error: { code: string } }).error.code).toBe('owner_browser_required');

    const agentDelete = await agentReq(joined.token, 'POST', `/api/agent/pages/${homeId}/account/delete`, { confirm: 'DELETE' });
    expect(agentDelete.status).toBe(403);
    expect((await agentDelete.json() as { error: { code: string } }).error.code).toBe('owner_browser_required');

    // Canceling OAuth redirects smoothly to /auth?error=cancelled instead of a raw 400 error.
    const cancelRes = await req('/auth/callback/github?error=access_denied', { anonymous: true, redirect: 'manual' });
    expect(cancelRes.status).toBe(302);
    expect(cancelRes.headers.get('Location')).toContain('/auth?error=cancelled');
  });
});
