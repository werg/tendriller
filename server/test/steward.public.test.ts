import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { createSigningIdentity, encodeRecord, signRecord } from '@chronolog/authority';
import { authorityRecord } from '../../contract/authority.mjs';
import { ENROLLMENT_REQUEST_DOMAIN } from '../src/control/engine';
import { authorityPolicyOf, bytesToHex, createLogGenesis, encodeLogGenesis, encodeSignedOperation, genesisLogId, hexToBytes, signOperationCore, type JsonValue, type RuntimeManifest } from '@chronolog/peer-session';
import { HOME_INITIALIZATION_DOMAIN, homeInitializationPayload, type HomeSetup } from '../../contract/home-setup.mjs';
import { readControlState } from '../src/control/replay';
import { isAdministrator, rosterMembers, servedRelease } from '../src/control/state';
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

describe('Owner-founded Home and optional Cloud Steward', () => {
  it('reserves an owner-founded Home, verifies its signed genesis and publication, keeps HTTP enrollments pending, and preserves account recovery', async () => {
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
    expect(provisioned.stewardPublicKey).toBe('');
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

    // Reservation serves assets but creates neither crypto authority nor a host member.
    expect(await inDO(provisioned.id, async t => await readControlState(t))).toBeNull();

    // 3. Establish first-party page session on Home Tendril
    const { pageCookie, pageOrigin } = await openOwnerPageSession(owner.cookie, provisioned.open_url);

    // The optional Cloud Steward role remains available, but reservation does not attach it.
    const listPartRes = await req(`${pageOrigin}/_tendril/participants`, {
      headers: { Cookie: pageCookie },
    });
    expect(listPartRes.status).toBe(200);
    const listPart = await listPartRes.json() as {
      participants: Array<{ id: string; kind: string; onLog: boolean; publicKey: string }>;
      roles: Array<{ kind: string }>;
    };
    expect(listPart.roles.some(r => r.kind === 'steward')).toBe(true);
    expect(listPart.participants).toEqual([]);

    const statusRes = await req(`${pageOrigin}/_tendril/participants/steward`, {headers:{Cookie:pageCookie}});
    expect(statusRes.status).toBe(200);
    expect(await statusRes.json()).toEqual({id:'steward',attached:false,onLog:false});

    const removedAliasRes = await req(`${pageOrigin}/_tendril/steward/status`, {
      headers: { Cookie: pageCookie },
    });
    expect(removedAliasRes.status).toBe(404);

    // Confirm Home UI bundle files were published cleanly
    const htmlRes = await req(`${pageOrigin}/`, { headers: { Cookie: pageCookie } });
    expect(htmlRes.status).toBe(200);
    expect(await htmlRes.text()).toContain('<title>My Cloud Home</title>');

    // 4. HTTP enrollment supplies an attestation; only the owner device can found this Home.
    const cfgRes = await req(`${pageOrigin}/configuration.json`, { headers: { Cookie: pageCookie } });
    expect(cfgRes.status).toBe(200);
    const cfg = await cfgRes.json() as { applicationId: string; homeSetup:HomeSetup };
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

    expect(await inDO(provisioned.id, async t => await readControlState(t))).toBeNull();
    const metadata = await (await req(`${pageOrigin}/_tendril/application?bootstrap=1`, {headers:{Cookie:pageCookie}})).json() as {
      hostAttestationKey:string;admissionAccounts:string[];
      seededVersion:{version:number;entry:string;treeRoot:string;files:Array<{path:string;hash:string;size:number;type:string}>};
    };
    expect(metadata.seededVersion.entry).toBe('index.html');
    expect(metadata.seededVersion.treeRoot).toMatch(/^cas:sha256-[0-9a-f]{64}$/);
    expect(metadata.seededVersion.files.some(file=>file.path.endsWith('.wasm'))).toBe(false);
    const created=await createLogGenesis({privateLog:true,
      creator:{publicKey:dev1.identity.publicKey,wrapKey:dev1.wrap.publicKeyHex,subject:'device',reader:true,writer:true,administrator:true,publisher:true},
      admission:{hostKey:metadata.hostAttestationKey,mode:'attested',accounts:metadata.admissionAccounts,grant:{reader:true,writer:true,administrator:true,publisher:true}},
      authority:{format:'chronolog-authority/v1',controllers:[dev1.identity.publicKey],threshold:1},
      outbox:{format:'chronolog-outbox/v1',authority:'self',channels:['invitations','messages']},
    });
    const initialize=(initializationProof?:unknown,candidate=created)=>req(`${pageOrigin}/_tendril/peers/enrollment`,{
      method:'POST',headers:{Cookie:pageCookie,Origin:pageOrigin,'Content-Type':'application/json'},
      body:JSON.stringify({action:'initialize',genesis:authorityRecord(candidate.genesisBytes),
        casNodes:candidate.casNodes.filter(node=>node.partition!=='private').map(node=>({hash:node.hash,bytes:bytesToHex(node.bytes)})),initializationProof}),
    });
    const missing=await initialize();expect(missing.status).toBe(400);
    expect((await missing.json() as {error:{code:string}}).error.code).toBe('home_initialization_proof_invalid');
    const outsider=await createSigningIdentity();
    const alienProof=authorityRecord(encodeRecord(await signRecord(HOME_INITIALIZATION_DOMAIN,homeInitializationPayload(cfg.homeSetup,created.logId),outsider)));
    expect((await initialize(alienProof)).status).toBe(400);
    expect(await inDO(provisioned.id, async t => await readControlState(t))).toBeNull();
    const proof=authorityRecord(encodeRecord(await signRecord(HOME_INITIALIZATION_DOMAIN,homeInitializationPayload(cfg.homeSetup,created.logId),dev1.identity)));
    // A correctly signed Home requiring an unavailable runtime stays uninitialized
    // and retryable; malformed bytes are a permanent request validation failure.
    const reducers = created.genesis.initialTopics.$reducers as Record<string, JsonValue>;
    const runtime = reducers.runtime as unknown as RuntimeManifest;
    const unavailableBytes = encodeLogGenesis({ ...created.genesis, initialTopics: {
      ...created.genesis.initialTopics,
      $reducers: { ...reducers, runtime: { ...runtime, builtins: {
        ...runtime.builtins, 'chronolog:sqlite': 'sqlite-cas@1#sha256-' + '0'.repeat(64),
      } } as unknown as JsonValue },
    } });
    const unavailable = { ...created, genesisBytes: unavailableBytes, logId: bytesToHex(genesisLogId(unavailableBytes)) };
    const unavailableProof = authorityRecord(encodeRecord(await signRecord(HOME_INITIALIZATION_DOMAIN,
      homeInitializationPayload(cfg.homeSetup, unavailable.logId), dev1.identity)));
    const unavailableReply = await initialize(unavailableProof, unavailable);
    expect(unavailableReply.status, await unavailableReply.clone().text()).toBe(503);
    expect((await unavailableReply.json() as {error:{code:string}}).error.code).toBe('unsupported_reducer_runtime');
    expect(await inDO(provisioned.id, async t => await readControlState(t))).toBeNull();
    const malformedReply = await initialize(proof, { ...created, genesisBytes: new Uint8Array([0]) });
    expect(malformedReply.status).toBe(400);
    expect((await malformedReply.json() as {error:{code:string}}).error.code).toBe('home_initialization_proof_invalid');
    const initialized=await initialize(proof);
    expect(initialized.status,await initialized.clone().text()).toBe(200);
    expect((await initialize(proof)).status).toBe(200);

    // The owner signs the seeded release; the host never manufactures this operation.
    const seeded=metadata.seededVersion;
    const publication=await signOperationCore({version:1,logId:genesisLogId(created.genesisBytes),author:hexToBytes(dev1.identity.publicKey),
      authorTimestampMs:BigInt(Date.now()),operationId:`browser-first-v${seeded.version}`,nonce:crypto.getRandomValues(new Uint8Array(16)),visibility:'public',
      updates:[{topic:'$publications',input:{action:'publish',entry:seeded.entry,files:seeded.files,treeRoot:seeded.treeRoot}}]},dev1.identity.privateKey);
    const published=await req(`${pageOrigin}/_tendril/peers/publication`,{method:'POST',headers:{Cookie:pageCookie,Origin:pageOrigin,'Content-Type':'application/json'},
      body:JSON.stringify({action:'publish',op:authorityRecord(encodeSignedOperation(publication)),assets:[]})});
    expect(published.status,await published.clone().text()).toBe(200);
    const afterAdmit=await inDO(provisioned.id,async t=>{
      const state=(await readControlState(t))!;
      return {isAdmin:isAdministrator(state, dev1.identity.publicKey, t.now()),members:rosterMembers(state).map(member=>member.publicKey),
        authority:authorityPolicyOf(state.genesis),publication:servedRelease(state),authors:t.db.all<{author:string}>('SELECT DISTINCT author FROM control_ops').map(row=>row.author)};
    });
    expect(afterAdmit.isAdmin).toBe(true);
    expect(afterAdmit.members).toEqual([dev1.identity.publicKey]);
    expect(afterAdmit.authority).toEqual({format:'chronolog-authority/v1',controllers:[dev1.identity.publicKey],threshold:1});
    expect(afterAdmit.publication).toMatchObject({entry:seeded.entry,treeRoot:seeded.treeRoot});
    expect(afterAdmit.authors).toEqual([dev1.identity.publicKey]);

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

    // 6. Exiting an absent optional adapter is harmless; no host keys existed to remove.
    const exitRes = await req(`${pageOrigin}/_tendril/participants/steward/exit`, {
      method: 'POST',
      headers: { Cookie: pageCookie, Origin: pageOrigin, 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(exitRes.status).toBe(200);
    expect(await exitRes.json()).toEqual({ exited: true, removedKeys: false });

    const statusAfterExit = await (await req(`${pageOrigin}/_tendril/participants/steward`, { headers: { Cookie: pageCookie } })).json() as { id: string; attached: boolean; onLog: boolean };
    expect(statusAfterExit).toEqual({ id: 'steward', attached: false, onLog: false });

    // A second OAuth-authenticated browser remains pending without a device-authorized admission.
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

  it('provisions Personal Home on opt-in, exposes safe account APIs to Home-granted agents, and redirects OAuth cancel cleanly', async () => {
    const owner = await createAccountSession('autoprovision@example.test');

    const firstVisit = await req('/dashboard', { headers: { Cookie: owner.cookie }, redirect: 'manual' });
    expect(firstVisit.headers.get('Location')).toBe('/dashboard/access');
    const target = '/auth/page?tendril=abcdefghijkl&key=secret';
    const consent = await req('/dashboard/access', {method:'POST', headers:{Cookie:owner.cookie,Origin:BASE},
      body:new URLSearchParams({choice:'home',next:target}).toString(), redirect:'manual'});
    const home = new URL(consent.headers.get('Location')!);
    expect(home.href).not.toContain('secret');
    const finish = '/dashboard/access/finish?flow=' + new URLSearchParams(home.hash.slice(1)).get('access-setup');
    const setupCookie = consent.headers.get('Set-Cookie')!.split(';')[0];
    const returned = await req(finish,{headers:{Cookie:owner.cookie + '; ' + setupCookie}, redirect:'manual'});
    expect(returned.headers.get('Location')).toBe(target);
    expect(returned.headers.get('Set-Cookie')).toContain('Max-Age=0');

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

it('resumes the requested Tendril if the setup cookie is unavailable on the way back from Home', async () => {
  const owner = await createAccountSession('home-continuation@example.test');
  const target = '/auth/page?tendril=abcdefghijkl&key=synthetic-return-key';
  const consent = await req('/dashboard/access', {method:'POST', headers:{Cookie:owner.cookie,Origin:BASE},
    body:new URLSearchParams({choice:'home',next:target}).toString(), redirect:'manual'});
  expect(consent.status).toBe(303);
  const home = new URL(consent.headers.get('Location')!);
  const setup = new URLSearchParams(home.hash.slice(1));
  const continuation = new URLSearchParams({flow:setup.get('access-setup')!});
  if (setup.has('resume')) continuation.set('resume', setup.get('resume')!);
  expect(home.href).not.toContain('synthetic-return-key');
  const finish = '/dashboard/access/finish?' + continuation;
  const returned = await req(finish,{headers:{Cookie:owner.cookie},redirect:'manual'});
  expect(returned.headers.get('Location')).toBe(target);
  const other = await createAccountSession('home-other-continuation@example.test');
  const rejected = await req(finish,{headers:{Cookie:other.cookie},redirect:'manual'});
  expect(rejected.headers.get('Location')).toBe('/dashboard');
});

it('completed Home setup does not reopen a chooser whose separate-page action cannot apply', async () => {
  const owner = await createAccountSession('finished-home-setup@example.test');
  await env.ACCOUNTS.prepare("UPDATE accounts SET access_mode='unified' WHERE id=?").bind(owner.accountId).run();
  const response = await req('/dashboard/access', {headers:{Cookie:owner.cookie},redirect:'manual'});
  expect(response.status).toBe(303);
  expect(response.headers.get('Location')).toBe('/dashboard/recovery');
  const next = '/auth/page?tendril=abcdefghijkl&bare=1';
  const resumed = await req('/dashboard/access?next='+encodeURIComponent(next), {headers:{Cookie:owner.cookie},redirect:'manual'});
  expect(resumed.headers.get('Location')).toBe(next);
  const pages = await env.ACCOUNTS.prepare('SELECT COUNT(*) AS n FROM tendrils WHERE owner_account=?').bind(owner.accountId).first<{n:number}>();
  expect(pages?.n).toBe(0);
});

it('an explicit Home link opens the existing Home when the account normally opens its page list', async () => {
  const owner = await createAccountSession('home-with-page-list@example.test');
  const setup = await req('/dashboard/access', {method:'POST',headers:{Cookie:owner.cookie,Origin:BASE},
    body:new URLSearchParams({choice:'home'}).toString(),redirect:'manual'});
  expect(setup.status).toBe(303);
  const home = new URL(setup.headers.get('Location')!); home.hash = '';
  await env.ACCOUNTS.prepare("UPDATE accounts SET access_mode='separate' WHERE id=?").bind(owner.accountId).run();
  const dashboard = await req('/dashboard',{headers:{Cookie:owner.cookie},redirect:'manual'});
  expect(dashboard.headers.get('Location')).toBe('/dashboard/pages');
  const explicitHome = await req('/home',{headers:{Cookie:owner.cookie},redirect:'manual'});
  expect(explicitHome.headers.get('Location')).toBe(home.href);
});
