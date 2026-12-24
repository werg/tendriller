/**
 * End-to-end Worker tests for:
 * 1. First-class Teams (zero GitHub/Google org required), Team Home provisioning, last-admin protection,
 *    page transfer (`owner_team_id`), and `accountCanManageTeamPage`
 * 2. Directory-tree URLs (`/@<team>`, `/@<team>/<path>`, `/templates`, `/templates/<name>[/_publications/...]`)
 *    preserving strict per-Tendril browser origin isolation.
 */
import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { sha256Hex } from '../src/ids';
import { createOwnerPage } from '../src/owner-pages';
import { accountCanManageTeamPage, registerOfficialTemplate } from '../src/teams';
import { inDO, req } from './helpers';
import { createVersion, storeContent } from '../src/files';
import { connectLogService, createLog, createLogIdentity, signerId } from '@chronolog/peer-session/log-service';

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

describe('Teams and Directory-Tree URLs', () => {
  it('creates first-class Teams with Team Home, manages members/last-admin, transfers pages, and resolves /@team & /templates directory URLs', async () => {
    const alice = await createAccountSession('alice-team@example.test');
    const bob = await createAccountSession('bob-team@example.test');

    // 1. Create a first-class Team (zero GitHub/Google org required!)
    const createRes = await req('/api/teams', {
      method: 'POST',
      headers: { Cookie: alice.cookie, Origin: 'https://tendriller.dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'acme-studio', name: 'Acme Studio', description: 'Independent product team' }),
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json() as { team: { id: string; slug: string; home_tendril_id: string; home_log_id: string | null; directory_url: string; home_open_url: string } };
    expect(created.team.slug).toBe('acme-studio');
    expect(created.team.home_tendril_id).toMatch(/^[a-z2-7]{12}$/);
    expect(created.team.home_log_id).toBeNull();
    expect(created.team.directory_url).toContain('/@acme-studio');

    // Team Home opens on its own origin with the organization setup its owner's first browser uses.
    const opened = await req(created.team.home_open_url, { headers: { Cookie: alice.cookie }, redirect: 'manual' });
    const sessionUrl = opened.headers.get('Location')!;
    const pageAuth = await req(sessionUrl, { redirect: 'manual' });
    const pageCookie = pageAuth.headers.get('Set-Cookie')!.split(';')[0]!;
    const pageOrigin = new URL(sessionUrl).origin;
    const cfg = await (await req(`${pageOrigin}/configuration.json`, { headers: { Cookie: pageCookie } })).json() as { homeSetup: { kind: string; scope: string; organizationGroup?: unknown }; groups: { access: { members: string[]; agents: boolean } } };
    expect(cfg.homeSetup).toMatchObject({ kind: 'organization', scope: 'team:acme-studio' });
    expect(cfg.homeSetup.organizationGroup).toBeUndefined();
    expect(cfg.groups.access).toMatchObject({ members: ['role:admin'], agents: false });

    // The owner's first browser opens Team Home's page log; the team records it
    const fetcher = (input: string | URL | Request, init?: RequestInit) => req(String(input), { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), Cookie: pageCookie, Origin: pageOrigin } });
    const device = createLogIdentity();
    const genesis = await createLog(connectLogService(pageOrigin + '/_tendril/log', { fetch: fetcher }), { creator: device, creatorAccountId: alice.accountId, signers: { list: [signerId(device.publicKeyHex)] } });
    const teamsAfterLog = await (await req('/api/teams', { headers: { Cookie: alice.cookie, Origin: 'https://tendriller.dev' } })).json() as { teams: Array<{ slug: string; home_log_id: string | null }> };
    expect(teamsAfterLog.teams.find(team => team.slug === 'acme-studio')?.home_log_id).toBe(genesis.logId);
    const overview = await req(`${pageOrigin}/_tendril/team/overview`, { headers: { Cookie: pageCookie, Origin: pageOrigin } });
    expect(overview.status, await overview.clone().text()).toBe(200);
    expect(((await overview.json()) as { team: { home_log_id: string | null } }).team.home_log_id).toBe(genesis.logId);

    // 2. Last-admin protection prevents Alice from removing herself while sole owner
    const lastAdminRes = await req(`/api/teams/acme-studio/members/${encodeURIComponent(alice.accountId)}`, {
      method: 'DELETE',
      headers: { Cookie: alice.cookie, Origin: 'https://tendriller.dev' },
    });
    expect(lastAdminRes.status).toBe(409);

    // 3. Direct email add is blocked (zero email enumeration / consent required); invite Bob via Team Invite Link!
    const blockedDirectAdd = await req('/api/teams/acme-studio/members', {
      method: 'POST',
      headers: { Cookie: alice.cookie, Origin: 'https://tendriller.dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: bob.email, role: 'admin' }),
    });
    expect(blockedDirectAdd.status).toBe(400);
    const bobInvRes = await req('/api/teams/acme-studio/invites', {
      method: 'POST',
      headers: { Cookie: alice.cookie, Origin: 'https://tendriller.dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'admin', email: bob.email, label: 'Bob Admin' }),
    });
    expect(bobInvRes.status).toBe(201);
    const bobInv = await bobInvRes.json() as { invite: { invite_url: string } };
    const bobJoin = await req(new URL(bobInv.invite.invite_url).pathname, {
      method: 'POST',
      headers: { Cookie: bob.cookie, Origin: 'https://tendriller.dev', Accept: 'application/json' },
    });
    expect(bobJoin.status).toBe(200);
    const setBobHomeLog = await req('/api/teams/acme-studio/members', {
      method: 'POST',
      headers: { Cookie: alice.cookie, Origin: 'https://tendriller.dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: bob.accountId, role: 'admin', homeLogId: 'a'.repeat(64) }),
    });
    expect(setBobHomeLog.status).toBe(200);

    // 4. Create a personal page for Alice and transfer it into Acme Studio mounted at /@acme-studio/roadmap
    const roadmap = await createOwnerPage(env, alice.accountId, { name: 'Q4 Roadmap' });
    const transferRes = await req('/api/teams/acme-studio/transfer', {
      method: 'POST',
      headers: { Cookie: alice.cookie, Origin: 'https://tendriller.dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ pageId: roadmap.id, path: 'roadmap' }),
    });
    expect(transferRes.status).toBe(200);
    const transferred = await transferRes.json() as { transferred: boolean; route?: { directory_url: string } };
    expect(transferred.transferred).toBe(true);
    expect(transferred.route?.directory_url).toContain('/@acme-studio/roadmap');

    // Bob (team admin, not original creator!) can now manage the team-owned page!
    expect(await accountCanManageTeamPage(env, bob.accountId, roadmap.id)).toBe(true);

    // 5. Directory URLs `/@acme-studio` and `/@acme-studio/roadmap` 302-redirect to isolated page origins!
    const teamDirRes = await req('/@acme-studio', { redirect: 'manual' });
    expect(teamDirRes.status).toBe(302);
    expect(teamDirRes.headers.get('Location')).toContain(created.team.home_tendril_id);

    const routeDirRes = await req('/@acme-studio/roadmap', { redirect: 'manual' });
    expect(routeDirRes.status).toBe(302);
    expect(routeDirRes.headers.get('Location')).toContain(roadmap.id);

    // 6. Official Template Directory `/templates` + `/templates/hub-starter` + CORS release proxy
    const tplPage = await createOwnerPage(env, alice.accountId, { name: 'Hub Starter Template' });
    await inDO(tplPage.id, t => { t.db.set('open_readers', true); t.db.set('current', 1); });
    await registerOfficialTemplate(env, {
      name: 'hub-starter',
      tendrilId: tplPage.id,
      logId: 'b'.repeat(64),
      title: 'Hub Starter',
      description: 'Official Project Hub template',
    });

    const listTplRes = await req('/templates');
    expect(listTplRes.status).toBe(200);
    expect(listTplRes.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const listTpl = await listTplRes.json() as { templates: Array<{ name: string }> };
    expect(listTpl.templates.some(t => t.name === 'hub-starter')).toBe(true);

    const openTplRes = await req('/templates/hub-starter', { redirect: 'manual' });
    expect(openTplRes.status).toBe(302);
    expect(openTplRes.headers.get('Location')).toContain(tplPage.id);

    // The directory proxies only published files
    expect((await req('/templates/hub-starter/_tendril/upstream/release')).status).toBe(404);
    // Tenant bytes served from the service origin can neither run nor carry a cookie
    const version = await inDO(tplPage.id, async t => {
      const stored = await storeContent(t, new TextEncoder().encode('<script>1</script>').buffer as ArrayBuffer, 'text/html');
      await createVersion(t, new Map([['index.html', { path: 'index.html', type: 'text/html', ...stored }]]), null, null,
        { entry: 'index.html', beforeCommit: async () => {}, commit: () => {} });
      return t.db.get<number>('current', 0);
    });
    const file = await req(`/templates/hub-starter/_publications/${version}/index.html`, { anonymous: true });
    expect(file.status).toBe(200);
    expect(file.headers.get('Content-Security-Policy')).toMatch(/^sandbox;.*script-src 'none'/);
    expect(file.headers.get('Content-Type')).toBe('application/octet-stream');
    expect(file.headers.get('Content-Disposition')).toBe('attachment');
    expect(file.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(file.headers.get('Set-Cookie')).toBeNull();

    // 7. P0 Security: private team route MUST return 404 with ZERO wildcard CORS & ZERO internal access header leak!
    const privProxyRes = await req('/@acme-studio/roadmap/_publications/1/index.html', { anonymous: true });
    expect(privProxyRes.status).toBe(404);
    expect(privProxyRes.headers.get('Access-Control-Allow-Origin')).toBeNull();
    expect(privProxyRes.headers.get('x-tendril-page-access')).toBeNull();

    // 8. P0 Access: teammate Bob (not personal owner!) can sign into bare Team Home & call /_tendril/team/overview!
    const bobAuthRes = await req(created.team.home_open_url, { headers: { Cookie: bob.cookie }, redirect: 'manual' });
    expect(bobAuthRes.status).toBe(303);
    const bobSessionUrl = bobAuthRes.headers.get('Location')!;
    const bobPageAuth = await req(bobSessionUrl, { redirect: 'manual' });
    const bobPageCookie = bobPageAuth.headers.get('Set-Cookie')!.split(';')[0]!;
    const bobOverviewRes = await req(`${pageOrigin}/_tendril/team/overview`, { headers: { Cookie: bobPageCookie } });
    expect(bobOverviewRes.status).toBe(200);
    const bobOverview = await bobOverviewRes.json() as { team: { slug: string; my_role: string }; routes: Array<{ path: string }> };
    expect(bobOverview.team.slug).toBe('acme-studio');
    expect(bobOverview.team.my_role).toBe('admin');
    expect(bobOverview.routes.some(r => r.path === 'roadmap')).toBe(true);

    // 9. Owner vs Admin role boundary: Admin Bob cannot demote Owner Alice or promote himself to owner
    const bobDemoteAlice = await req('/api/teams/acme-studio/members', {
      method: 'POST',
      headers: { Cookie: bob.cookie, Origin: 'https://tendriller.dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: alice.accountId, role: 'member' }),
    });
    expect(bobDemoteAlice.status).toBe(403);
    const bobPromoteSelf = await req('/api/teams/acme-studio/members', {
      method: 'POST',
      headers: { Cookie: bob.cookie, Origin: 'https://tendriller.dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ accountId: bob.accountId, role: 'owner' }),
    });
    expect(bobPromoteSelf.status).toBe(403);

    // 10. Consent-based Team Invite Link (zero email enumeration + explicit acceptance + revocation)
    const carol = await createAccountSession('carol-team@example.test');
    const createInvRes = await req('/api/teams/acme-studio/invites', {
      method: 'POST',
      headers: { Cookie: alice.cookie, Origin: 'https://tendriller.dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'member', email: 'carol-team@example.test', label: 'Carol' }),
    });
    expect(createInvRes.status).toBe(201);
    const createdInv = await createInvRes.json() as { invite: { id: string; invite_url: string } };
    const invPath = new URL(createdInv.invite.invite_url).pathname;

    // Wrong email cannot accept an email-restricted invite
    const dave = await createAccountSession('dave-team@example.test');
    const wrongAccept = await req(invPath, {
      method: 'POST',
      headers: { Cookie: dave.cookie, Origin: 'https://tendriller.dev', Accept: 'application/json' },
    });
    expect(wrongAccept.status).toBe(403);

    // Carol accepts explicitly and joins @acme-studio
    const carolAccept = await req(invPath, {
      method: 'POST',
      headers: { Cookie: carol.cookie, Origin: 'https://tendriller.dev', Accept: 'application/json' },
    });
    expect(carolAccept.status).toBe(200);
    const carolJoined = await carolAccept.json() as { joined: boolean; role: string };
    expect(carolJoined.joined).toBe(true);
    expect(carolJoined.role).toBe('member');

    // Removing Carol immediately revokes her Team Home access
    const removeCarol = await req(`/api/teams/acme-studio/members/${encodeURIComponent(carol.accountId)}`, {
      method: 'DELETE',
      headers: { Cookie: alice.cookie, Origin: 'https://tendriller.dev' },
    });
    expect(removeCarol.status).toBe(200);
    const carolAfterRemove = await req(created.team.home_open_url, { headers: { Cookie: carol.cookie }, redirect: 'manual' });
    expect(carolAfterRemove.status).toBe(403);

    // 11. Block transferring a Team Home into another team
    const secondTeamRes = await req('/api/teams', {
      method: 'POST',
      headers: { Cookie: alice.cookie, Origin: 'https://tendriller.dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'beta-labs', name: 'Beta Labs' }),
    });
    expect(secondTeamRes.status).toBe(201);
    const transferHomeRes = await req('/api/teams/beta-labs/transfer', {
      method: 'POST',
      headers: { Cookie: alice.cookie, Origin: 'https://tendriller.dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ pageId: created.team.home_tendril_id }),
    });
    expect(transferHomeRes.status).toBe(409);

    // 12. P0 Bus-Factor Durability: sole admin cannot delete personal account; once Bob is co-admin,
    // deleting Alice's personal account hands off Acme Studio & Roadmap to Bob without deleting them!
    const { deleteAccountWithChecks } = await import('../src/accounts/data');
    await expect(deleteAccountWithChecks(env, alice.accountId, 'DELETE')).rejects.toThrow(/only admin of team @beta-labs/i);
    const delBeta = await req('/api/teams/beta-labs', {
      method: 'DELETE',
      headers: { Cookie: alice.cookie, Origin: 'https://tendriller.dev' },
    });
    expect(delBeta.status).toBe(200);
    await deleteAccountWithChecks(env, alice.accountId, 'DELETE');
    const survivingTeam = await env.ACCOUNTS.prepare('SELECT id, created_by_account FROM teams WHERE slug = ?')
      .bind('acme-studio').first<{ id: string; created_by_account: string }>();
    expect(survivingTeam?.created_by_account).toBe(bob.accountId);
    expect(await env.ACCOUNTS.prepare('SELECT role, expires_at FROM team_members WHERE team_id=? AND account_id=?').bind(created.team.id,bob.accountId).first()).toEqual({role:'owner',expires_at:null});
    const survivingRoadmap = await env.ACCOUNTS.prepare('SELECT owner_account, owner_team_id FROM tendrils WHERE id = ?')
      .bind(roadmap.id).first<{ owner_account: string; owner_team_id: string }>();
    expect(survivingRoadmap?.owner_account).toBe(bob.accountId);
    expect(survivingRoadmap?.owner_team_id).toBe(created.team.id);

    // 13. Concurrent single-use Team Invite race MUST admit strictly 1 winner (never 2!)
    const { acceptTeamInvite } = await import('../src/teams');
    const raceInvRes = await req('/api/teams/acme-studio/invites', {
      method: 'POST',
      headers: { Cookie: bob.cookie, Origin: 'https://tendriller.dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'member', label: 'Race test' }),
    });
    expect(raceInvRes.status).toBe(201);
    const raceInv = await raceInvRes.json() as { invite: { invite_url: string } };
    const raceToken = new URL(raceInv.invite.invite_url).pathname.split('/').pop()!;
    const [racerA, racerB] = await Promise.all([
      createAccountSession('racer-a@example.test'),
      createAccountSession('racer-b@example.test'),
    ]);
    const raceResults = await Promise.allSettled([
      acceptTeamInvite(env, racerA.accountId, racerA.email, 'acme-studio', raceToken),
      acceptTeamInvite(env, racerB.accountId, racerB.email, 'acme-studio', raceToken),
    ]);
    expect(raceResults.filter(r => r.status === 'fulfilled')).toHaveLength(1);
    expect(raceResults.filter(r => r.status === 'rejected')).toHaveLength(1);

    // 14. Removing a former personal owner from a Team MUST revoke their page access immediately!
    const eve = await createAccountSession('eve-team@example.test');
    const eveInvRes = await req('/api/teams/acme-studio/invites', {
      method: 'POST',
      headers: { Cookie: bob.cookie, Origin: 'https://tendriller.dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'admin', email: eve.email, label: 'Eve' }),
    });
    expect(eveInvRes.status).toBe(201);
    const eveInv = await eveInvRes.json() as { invite: { invite_url: string } };
    const eveJoin = await req(new URL(eveInv.invite.invite_url).pathname, {
      method: 'POST',
      headers: { Cookie: eve.cookie, Origin: 'https://tendriller.dev', Accept: 'application/json' },
    });
    expect(eveJoin.status).toBe(200);
    const evePage = await createOwnerPage(env, eve.accountId, { name: 'Eve Transferred Page' });
    const xferEve = await req('/api/teams/acme-studio/transfer', {
      method: 'POST',
      headers: { Cookie: eve.cookie, Origin: 'https://tendriller.dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ pageId: evePage.id }),
    });
    expect(xferEve.status).toBe(200);
    const rmEve = await req(`/api/teams/acme-studio/members/${encodeURIComponent(eve.accountId)}`, {
      method: 'DELETE',
      headers: { Cookie: bob.cookie, Origin: 'https://tendriller.dev' },
    });
    expect(rmEve.status).toBe(200);
    expect(await accountCanManageTeamPage(env, eve.accountId, evePage.id)).toBe(false);
    const eveBlocked = await req(`/auth/page?tendril=${evePage.id}&bare=1`, { headers: { Cookie: eve.cookie }, redirect: 'manual' });
    expect(eveBlocked.status).toBe(403);
    // And Bob (surviving admin) can STILL open Eve's transferred page cleanly!
    const bobOpensEvePage = await req(`/auth/page?tendril=${evePage.id}&bare=1`, { headers: { Cookie: bob.cookie }, redirect: 'manual' });
    expect(bobOpensEvePage.status).toBe(303);

    // 15. Deleting a Team revokes former teammates' active page_sessions & cleans child rows
    const delTeamRes = await req('/api/teams', {
      method: 'POST',
      headers: { Cookie: bob.cookie, Origin: 'https://tendriller.dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'del-team', name: 'Disposable Team' }),
    });
    expect(delTeamRes.status).toBe(201);
    const delTeam = await delTeamRes.json() as { team: { id: string; home_tendril_id: string; home_open_url: string } };
    const delInvRes = await req('/api/teams/del-team/invites', {
      method: 'POST',
      headers: { Cookie: bob.cookie, Origin: 'https://tendriller.dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ role: 'admin', email: eve.email, label: 'Eve Temp' }),
    });
    expect(delInvRes.status).toBe(201);
    const delInv = await delInvRes.json() as { invite: { invite_url: string } };
    expect((await req(new URL(delInv.invite.invite_url).pathname, {
      method: 'POST',
      headers: { Cookie: eve.cookie, Origin: 'https://tendriller.dev', Accept: 'application/json' },
    })).status).toBe(200);
    // Eve signs into del-team's Home and holds a live page session cookie
    const eveDelAuth = await req(delTeam.team.home_open_url, { headers: { Cookie: eve.cookie }, redirect: 'manual' });
    expect(eveDelAuth.status).toBe(303);
    const eveDelSession = await req(eveDelAuth.headers.get('Location')!, { redirect: 'manual' });
    const eveDelCookie = eveDelSession.headers.get('Set-Cookie')!.split(';')[0]!;
    const delHomeOrigin = new URL(eveDelAuth.headers.get('Location')!).origin;
    expect((await req(`${delHomeOrigin}/_tendril/team/overview`, { headers: { Cookie: eveDelCookie } })).status).toBe(200);
    // Bob deletes @del-team -> Eve's live page_session MUST be revoked immediately & child rows deleted!
    const deleteRes = await req('/api/teams/del-team', {
      method: 'DELETE',
      headers: { Cookie: bob.cookie, Origin: 'https://tendriller.dev' },
    });
    expect(deleteRes.status).toBe(200);
    const eveAfterDelete = await req(`${delHomeOrigin}/_tendril/service`, {
      headers: { Cookie: eveDelCookie },
      redirect: 'manual',
    });
    expect(eveAfterDelete.status).toBe(302);
    expect(eveAfterDelete.headers.get('Location')).toContain('/auth/page?');
    const eveReauthAfterDelete = await req(delTeam.team.home_open_url, {
      headers: { Cookie: eve.cookie },
      redirect: 'manual',
    });
    expect(eveReauthAfterDelete.status).toBe(403);
    const leftoverMembers = await env.ACCOUNTS.prepare('SELECT COUNT(*) as n FROM team_members WHERE team_id = ?').bind(delTeam.team.id).first<{ n: number }>();
    const leftoverInvites = await env.ACCOUNTS.prepare('SELECT COUNT(*) as n FROM team_invites WHERE team_id = ?').bind(delTeam.team.id).first<{ n: number }>();
    expect(leftoverMembers?.n).toBe(0);
    expect(leftoverInvites?.n).toBe(0);

    // 16. Deleting a page cleans up dangling team_routes and official_templates entries
    const doomedPage = await createOwnerPage(env, bob.accountId, { name: 'Doomed Page' });
    expect((await req('/api/teams/acme-studio/routes', {
      method: 'POST',
      headers: { Cookie: bob.cookie, Origin: 'https://tendriller.dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'doomed', tendrilId: doomedPage.id, kind: 'page' }),
    })).status).toBe(200);
    await registerOfficialTemplate(env, { name: 'doomed-tpl', tendrilId: doomedPage.id, title: 'Doomed' });
    await inDO(doomedPage.id, async t => { await t.destroy(); });
    expect((await req('/@acme-studio/doomed', { anonymous: true })).status).toBe(404);
    expect((await req('/templates/doomed-tpl', { anonymous: true })).status).toBe(404);

    // 17. Rate limits return 429 across /templates, /@team, /team/invite, and /api/teams
    const { handleTeamsApiRoute, routeDirectoryUrl, routeTeamInvite } = await import('../src/teams');
    const denyRate = { limit: async () => ({ success: false }) } as RateLimit;
    const rateLimitedEnv = { ...env, AUTH_RATE: denyRate, ACCOUNT_RATE: denyRate, PAGE_RATE: denyRate, CREATE_RATE: denyRate };
    const dirLimited = await routeDirectoryUrl(new Request('https://tendriller.dev/templates'), rateLimitedEnv, new URL('https://tendriller.dev/templates'));
    expect(dirLimited?.status).toBe(429);
    const invLimited = await routeTeamInvite(
      new Request('https://tendriller.dev/team/invite/acme-studio/aaaaaaaaaaaaaaaaaaaaaaaa', { headers: { Accept: 'application/json' } }),
      rateLimitedEnv,
      new URL('https://tendriller.dev/team/invite/acme-studio/aaaaaaaaaaaaaaaaaaaaaaaa'),
    );
    expect(invLimited?.status).toBe(429);
    const apiLimited = await handleTeamsApiRoute(
      new Request('https://tendriller.dev/api/teams', { headers: { Cookie: bob.cookie } }),
      rateLimitedEnv,
      new URL('https://tendriller.dev/api/teams'),
    );
    expect(apiLimited?.status).toBe(429);
  });
});
