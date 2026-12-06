/**
 * End-to-end Worker tests for:
 * 1. Public `openRead` CORS + signed `GET _tendril/upstream/release` (and private 403 isolation)
 * 2. First-class Teams (zero GitHub/Google org required), Team Home provisioning, last-admin protection,
 *    page transfer (`owner_team_id`), and `accountCanManageTeamPage`
 * 3. Directory-tree URLs (`/@<team>`, `/@<team>/<path>`, `/templates`, `/templates/<name>[/_tendril/upstream/release]`)
 *    preserving strict per-Tendril browser origin isolation.
 */
import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import { authorityPolicyOf, bytesToHex, hexToBytes, createLogGenesis, createSigningIdentity, encodeRecord, exportSigningIdentity, signRecord } from '@chronolog/peer-session';
import { encodeSignedOperation, signOperationCore, verifySignedOperation } from '@chronolog/peer-session/kernel';
import { blob } from '../src/bytes';
import { authorityRecord } from '../../contract/authority.mjs';
import { HOME_INITIALIZATION_DOMAIN, homeInitializationPayload, type HomeSetup } from '../../contract/home-setup.mjs';
import { sha256Hex } from '../src/ids';
import { generateWrapKeyPair } from '../src/mcp-crypto';
import { createOwnerPage } from '../src/owner-pages';
import { createVersion, storeContent } from '../src/files';
import { accountCanManageTeamPage, registerOfficialTemplate } from '../src/teams';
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

describe('Teams, Directory-Tree URLs, & Public Signed Upstream Release CORS', () => {
  it('serves CORS-enabled signed _tendril/upstream/release on openRead pages and blocks private pages', async () => {
    const owner = await createAccountSession('cors-template@example.test');
    const pubPage = await createOwnerPage(env, owner.accountId, { name: 'Public Template' });
    const privPage = await createOwnerPage(env, owner.accountId, { name: 'Private App' });

    const signer = await createSigningIdentity();
    const exported = await exportSigningIdentity(signer);
    const wrap = await generateWrapKeyPair();
    const created = await createLogGenesis({
      creator: { publicKey: exported.publicKey, wrapKey: wrap.publicKeyHex },
      privateLog: false,
      admission: { mode: 'open', openRead: true, openWrite: false } as any,
    });
    const signed = await signOperationCore({ version: 1, logId: hexToBytes(created.logId), author: hexToBytes(signer.publicKey),
      authorTimestampMs: 1n, operationId: 'published-upstream', nonce: new Uint8Array(16), visibility: 'public',
      updates: [{ topic: '$publications', input: { action: 'publish', branch: 'main', entry: 'index.html',
        treeRoot: 'cas:sha256-' + '3'.repeat(64), files: [{ path: 'index.html', hash: '4'.repeat(64), size: 10, type: 'text/html' }] } }],
    }, signer.privateKey);
    const verified = await verifySignedOperation(signed), raw = encodeSignedOperation(signed);
    await inDO(pubPage.id, async t => {
      const { GENESIS_KEY } = await import('../src/control/state');
      const { replayBlindHostControl, commitControlState } = await import('../src/control/replay');
      t.db.set('open_readers', true);
      t.db.set('current', 2);
      t.db.set(GENESIS_KEY, authorityRecord(created.genesisBytes));
      for (const node of created.casNodes) t.db.run('INSERT OR IGNORE INTO control_cas(hash,bytes) VALUES(?,?)', node.hash, blob(node.bytes));
      t.db.run('INSERT INTO control_ops(op_id,author,author_ts,raw) VALUES(?,?,?,?)', bytesToHex(verified.opId), signer.publicKey, 1, blob(raw));
      const replayed = await replayBlindHostControl({ genesisBytes: created.genesisBytes, publicCas: created.casNodes, publicOps: [verified], checkpoints: [] });
      expect(replayed.control.outcomes[0]?.outcome).toBe('accepted');
      commitControlState(t, replayed);
    });

    const pubOrigin = new URL(pubPage.page_url).origin;
    const preflight = await req(`${pubOrigin}/_tendril/upstream/release?branch=main`, { method: 'OPTIONS', anonymous: true });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('Access-Control-Allow-Origin')).toBe('*');

    const relRes = await req(`${pubOrigin}/_tendril/upstream/release?branch=main`, { anonymous: true });
    expect(relRes.status).toBe(200);
    expect(relRes.headers.get('Access-Control-Allow-Origin')).toBe('*');
    const relJson = await relRes.json() as { format: string; logId: string; genesis?: unknown; servedVersion: number; witness: { format: string; operations: unknown[] } };
    expect(relJson.format).toBe('tendriller-upstream-release/v1');
    expect(relJson.logId).toBe(created.logId);
    expect(relJson.servedVersion).toBe(2);
    expect(relJson.genesis).toBeTruthy();
    expect(relJson.witness.format).toBe('tendriller-publication-witness/v1');
    expect(relJson.witness.operations).toEqual([authorityRecord(raw)]);

    // Private page MUST NOT expose _tendril/upstream/release or wildcard CORS!
    const privOrigin = new URL(privPage.page_url).origin;
    const privRes = await req(`${privOrigin}/_tendril/upstream/release?branch=main`, { anonymous: true });
    expect([401, 403]).toContain(privRes.status);
    expect(privRes.headers.get('Access-Control-Allow-Origin')).toBeNull();

    // P0 Security Regression: directory-tree proxied `_publications/*` and `_tendril/upstream/release`
    // on the main service origin MUST NEVER serve executable HTML/JS same-origin with tendriller.dev!
    const xssHtml = '<!doctype html><script>window.__xss=location.origin;fetch("/api/teams")</script>';
    const xssJs = 'window.__xss_script=location.origin;';
    await inDO(pubPage.id, async t => {
      const map = new Map();
      for (const [path, type, text] of [['index.html', 'text/html', xssHtml], ['evil.js', 'text/javascript', xssJs]] as const) {
        const stored = await storeContent(t, new TextEncoder().encode(text).buffer as ArrayBuffer, type);
        map.set(path, { path, type, ...stored });
      }
      await createVersion(t, map, null, null, { entry: 'index.html', beforeCommit: async () => {}, commit: () => {} });
    });
    const xssTeamRes = await req('/api/teams', {
      method: 'POST',
      headers: { Cookie: owner.cookie, Origin: 'https://tendriller.dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ slug: 'xss-review', name: 'XSS Review' }),
    });
    expect(xssTeamRes.status).toBe(201);
    const mountXssRes = await req('/api/teams/xss-review/routes', {
      method: 'POST',
      headers: { Cookie: owner.cookie, Origin: 'https://tendriller.dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: 'demo', tendrilId: pubPage.id, kind: 'template' }),
    });
    expect(mountXssRes.status).toBe(200);
    await registerOfficialTemplate(env, { name: 'xss-demo', tendrilId: pubPage.id, logId: created.logId, title: 'XSS Demo' });

    for (const proxyPath of ['/@xss-review/demo/_publications/1/index.html', '/@xss-review/demo/_publications/1/evil.js', '/templates/xss-demo/_publications/1/index.html']) {
      const res = await req(proxyPath, { anonymous: true });
      expect(res.status).toBe(200);
      expect(res.headers.get('Content-Type')).toBe('application/octet-stream');
      expect(res.headers.get('Content-Disposition')).toBe('attachment');
      expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(res.headers.get('Access-Control-Allow-Origin')).toBe('*');
      expect(res.headers.get('Cross-Origin-Resource-Policy')).toBe('cross-origin');
      expect(res.headers.get('Set-Cookie')).toBeNull();
      const csp = res.headers.get('Content-Security-Policy') || '';
      expect(csp).toContain('sandbox');
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("script-src 'none'");
      expect(csp).toContain("frame-ancestors 'none'");
      // Raw bytes are served verbatim (zero __TENDRIL_BOOT__ injection!) so upstream SHA-256 verification matches bit-for-bit.
      const body = new TextDecoder().decode(await res.arrayBuffer());
      expect(body).toBe(proxyPath.endsWith('evil.js') ? xssJs : xssHtml);
      expect(body).not.toContain('__TENDRIL_BOOT__');
    }

    const dirRelRes = await req('/@xss-review/demo/_tendril/upstream/release?branch=main', { anonymous: true });
    expect(dirRelRes.status).toBe(200);
    expect(dirRelRes.headers.get('Content-Type')).toBe('application/json; charset=utf-8');
    expect(dirRelRes.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(dirRelRes.headers.get('Content-Security-Policy')).toContain('sandbox');
    expect(dirRelRes.headers.get('Access-Control-Allow-Origin')).toBe('*');
  });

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

    // Team reservation is not authority: the owner chooses and signs a two-controller root.
    const opened = await req(created.team.home_open_url, { headers: { Cookie: alice.cookie }, redirect: 'manual' });
    const sessionUrl = opened.headers.get('Location')!;
    const pageAuth = await req(sessionUrl, { redirect: 'manual' });
    const pageCookie = pageAuth.headers.get('Set-Cookie')!.split(';')[0]!;
    const pageOrigin = new URL(sessionUrl).origin;
    const cfg = await (await req(`${pageOrigin}/configuration.json`, { headers: { Cookie: pageCookie } })).json() as { homeSetup: HomeSetup; groups: { access: { members: string[]; agents: boolean } } };
    expect(cfg.homeSetup).toMatchObject({ kind: 'organization', scope: 'team:acme-studio' });
    expect(cfg.homeSetup.organizationGroup).toBeUndefined();
    expect(cfg.groups.access).toMatchObject({ members: ['role:admin'], agents: false });
    const metadata = await (await req(`${pageOrigin}/_tendril/application?bootstrap=1`, { headers: { Cookie: pageCookie } })).json() as { hostAttestationKey: string; admissionAccounts: string[] };
    const initializer = await createSigningIdentity(), second = await createSigningIdentity(), outsider = await createSigningIdentity();
    const wrap = await generateWrapKeyPair();
    const genesis = await createLogGenesis({ privateLog: true,
      creator: { publicKey: initializer.publicKey, wrapKey: wrap.publicKeyHex, subject: 'device', reader: true, writer: true, administrator: true, publisher: true },
      admission: { mode: 'attested', hostKey: metadata.hostAttestationKey, accounts: metadata.admissionAccounts },
      authority: { format: 'chronolog-authority/v1', controllers: [initializer.publicKey, second.publicKey].sort(), threshold: 2 },
      outbox: { format: 'chronolog-outbox/v1', authority: 'self', channels: ['invitations', 'messages'] },
    });
    const initialize = async (signer: typeof initializer) => req(`${pageOrigin}/_tendril/peers/enrollment`, {
      method: 'POST', headers: { Cookie: pageCookie, Origin: pageOrigin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'initialize', genesis: authorityRecord(genesis.genesisBytes),
        casNodes: genesis.casNodes.filter(node => node.partition !== 'private').map(node => ({ hash: node.hash, bytes: bytesToHex(node.bytes) })),
        initializationProof: authorityRecord(encodeRecord(await signRecord(HOME_INITIALIZATION_DOMAIN, homeInitializationPayload(cfg.homeSetup, genesis.logId), signer))),
      }),
    });
    const storedRoot = () => env.ACCOUNTS.prepare('SELECT home_log_id FROM teams WHERE id = ?').bind(created.team.id).first<{ home_log_id: string | null }>();
    expect((await initialize(outsider)).status).toBe(400);
    expect((await storedRoot())?.home_log_id).toBeNull();
    const initialized = await initialize(initializer);
    expect(initialized.status, await initialized.clone().text()).toBe(200);
    expect((await storedRoot())?.home_log_id).toBe(genesis.logId);
    // An interrupted cross-store publication is repairable by the exact signed initialization retry.
    await env.ACCOUNTS.prepare('UPDATE teams SET home_log_id = NULL WHERE id = ?').bind(created.team.id).run();
    expect((await initialize(initializer)).status).toBe(200);
    expect((await storedRoot())?.home_log_id).toBe(genesis.logId);
    const native = await inDO(created.team.home_tendril_id, async t => {
      const { readControlState } = await import('../src/control/replay');
      const state = (await readControlState(t))!;
      return { authority: authorityPolicyOf(state.genesis), administrators: state.control.roster.administrators };
    });
    expect(native.authority).toEqual({ format: 'chronolog-authority/v1', controllers: [initializer.publicKey, second.publicKey].sort(), threshold: 2 });
    expect(native.administrators).toEqual([initializer.publicKey]);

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
    const listTpl = await listTplRes.json() as { templates: Array<{ name: string; release_url: string }> };
    expect(listTpl.templates.some(t => t.name === 'hub-starter')).toBe(true);

    const openTplRes = await req('/templates/hub-starter', { redirect: 'manual' });
    expect(openTplRes.status).toBe(302);
    expect(openTplRes.headers.get('Location')).toContain(tplPage.id);

    const proxyRelRes = await req('/templates/hub-starter/_tendril/upstream/release');
    expect(proxyRelRes.status).toBe(409);
    expect(proxyRelRes.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(await proxyRelRes.json()).toMatchObject({ error: 'upstream_public_history_required' });

    // 7. P0 Security: private team route MUST return 404 with ZERO wildcard CORS & ZERO internal access header leak!
    const privProxyRes = await req('/@acme-studio/roadmap/_tendril/upstream/release', { anonymous: true });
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
    const eveAfterDelete = await req(`${delHomeOrigin}/_tendril/application?bootstrap=1`, {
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
