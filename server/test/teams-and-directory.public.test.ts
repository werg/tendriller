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
import { bytesToHex, hexToBytes, createLogGenesis, createSigningIdentity, encodeRecord, exportSigningIdentity, signRecord } from '@chronolog/peer-session';
import { encodeSignedOperation, signOperationCore, verifySignedOperation } from '@chronolog/peer-session/kernel';
import { blob } from '../src/bytes';
import { authorityRecord } from '../../contract/authority.mjs';
import { HOME_INITIALIZATION_DOMAIN, homeInitializationPayload, type HomeSetup } from '../../contract/home-setup.mjs';
import { sha256Hex } from '../src/ids';
import { generateWrapKeyPair } from '../src/mcp-crypto';
import { createOwnerPage } from '../src/owner-pages';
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
      const { GENESIS_KEY } = await import('../src/control-state');
      const { replayBlindHostControl, commitControlState } = await import('../src/control-replay');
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
      const { readControlState } = await import('../src/control-replay');
      const state = (await readControlState(t))!;
      return { authority: state.genesis.initialTopics.$authority, administrators: state.control.roster.administrators };
    });
    expect(native.authority).toEqual({ format: 'chronolog-authority/v1', controllers: [initializer.publicKey, second.publicKey].sort(), threshold: 2 });
    expect(native.administrators).toEqual([initializer.publicKey]);

    // 2. Last-admin protection prevents Alice from removing herself while sole owner
    const lastAdminRes = await req(`/api/teams/acme-studio/members/${encodeURIComponent(alice.accountId)}`, {
      method: 'DELETE',
      headers: { Cookie: alice.cookie, Origin: 'https://tendriller.dev' },
    });
    expect(lastAdminRes.status).toBe(409);

    // 3. Add Bob as admin by email
    const addBobRes = await req('/api/teams/acme-studio/members', {
      method: 'POST',
      headers: { Cookie: alice.cookie, Origin: 'https://tendriller.dev', 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: bob.email, role: 'admin', homeLogId: 'a'.repeat(64) }),
    });
    expect(addBobRes.status).toBe(200);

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

  });
});
