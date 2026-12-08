import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import {
  LogApplicationSession,
  MemoryBytesStore,
  QuickJsSandbox,
  connectLogService,
  createLog,
  createLogIdentity,
  generateEpochKey,
  groupEpoch,
  type LogServiceApi,
} from '@chronolog/peer-session/log-service';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import { BASE, agentReq, create, createPage, inDO, req, type Handle } from './helpers';
import { sha256Hex } from '../src/ids';

const logBase = (h: Handle) => `${h.page_url.endsWith('/') ? h.page_url : `${h.page_url}/`}_tendril/log`;
const bytesHex = (b: Uint8Array) => Array.from(b, x => x.toString(16).padStart(2, '0')).join('');

/** The owner's page session on a second page of the same account. */
async function ownerCookie(p: Handle, account: string): Promise<string> {
  const raw = `test-${crypto.randomUUID()}`;
  const now = Date.now();
  await env.ACCOUNTS!.prepare('INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)').bind(await sha256Hex(raw), account, now, now + 86_400_000).run();
  const key = new URL(p.page_url).pathname.split('/')[2];
  const redirect = await req(`/auth/page?tendril=${p.id}&key=${key}`, { headers: { Cookie: `__Host-tendriller=${raw}` }, redirect: 'manual' });
  const session = await req(redirect.headers.get('Location')!, { redirect: 'manual', headers: { Cookie: `__Host-tendriller=${raw}` } });
  const cookie = session.headers.get('Set-Cookie')?.split(';')[0];
  if (!cookie) throw new Error(`no page session cookie: ${redirect.status} ${session.status}`);
  return cookie;
}

function as(h: Handle, cookie?: string) {
  const origin = new URL(h.page_url).origin;
  const fetcher = (input: RequestInfo | URL, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    if (cookie) { headers.set('Cookie', cookie); headers.set('Origin', origin); }
    return req(String(input instanceof Request ? input.url : input), { ...init, headers });
  };
  const client: LogServiceApi = connectLogService(logBase(h), { fetch: fetcher });
  const json = async (path: string, init?: RequestInit) => {
    const res = await fetcher(`${logBase(h)}/${path}`, init);
    return { status: res.status, body: await res.json().catch(() => null) as any };
  };
  return { client, json, fetcher };
}

/** A private page log as the page Worker makes it. */
async function privateLog(host: LogServiceApi, sequencer: string, owner: ReturnType<typeof createLogIdentity>) {
  const group = bytesHex(crypto.getRandomValues(new Uint8Array(32)));
  const key = generateEpochKey();
  const genesis = await createLog(host, {
    creator: owner,
    domains: [{ domain: 'page', label: group, isDefaultDomain: true, topics: ['notes'], order: 'arrival' }],
    admissionPreset: 'attestedAdmission', trustedIssuers: [sequencer], defaultSelfAdmitRole: 'writer',
    initialGroups: [groupEpoch(group, key)],
  });
  const app = await LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0, sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm }) });
  app.session.setGroupKey(group, 1, key);
  await app.sync();
  return app;
}

async function eventually<T>(read: () => Promise<T>, ok: (value: T) => boolean): Promise<T> {
  let value = await read();
  for (let i = 0; i < 60 && !ok(value); i++) {
    await new Promise(resolve => setTimeout(resolve, 50));
    value = await read();
  }
  return value;
}

describe("Home's list of people, followed by the account's pages", () => {
  it('serves Home\'s list only to its owner and the owner\'s pages, and moves a following page to each new cut as its central keyring', async () => {
    const h = await create();
    const account = h.account!;
    await env.ACCOUNTS!.prepare("INSERT INTO home_tendrils (scope_kind, scope_id, tendril_id, set_by_account, updated_at) VALUES ('account', ?, ?, ?, ?)")
      .bind(account, h.id, account, Date.now()).run();
    const p = await createPage({ token: h.token, agent: h.agent });
    const owned = await env.ACCOUNTS!.prepare('SELECT owner_account FROM tendrils WHERE id = ?').bind(p.id).first<string>('owner_account');
    expect(owned).toBe(account);
    const homeSide = as(h), pageSide = as(p, await ownerCookie(p, account));
    const apps: LogApplicationSession[] = [];
    try {
      // Home: a log, and its list (the owner administers pages, a friend writes)
      const homeApp = await privateLog(homeSide.client, (await homeSide.json('page')).body.sequencerPublicKeyHex, createLogIdentity({ accountId: account }));
      apps.push(homeApp);
      await homeApp.publishDelegationView([{ accountId: account, role: 'admin' }, { accountId: 'acct-friend', role: 'writer' }], { viewName: 'delegation' });
      const read = (init?: RequestInit & { anonymous?: boolean }) => req(`${logBase(h)}/readExportedView`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify([homeApp.logId, 'delegation']), ...init,
      });
      // Not public: an anonymous reader is refused, the owner reads it
      expect((await read({ anonymous: true })).status).toBe(403);
      expect((await read()).status).toBe(200);
      const cut = await homeSide.client.readExportedView(homeApp.logId, 'delegation');
      expect(cut.entries.length).toBe(2);

      // The page: its owner is told Home's log, and reaches it through its own host
      const pageInfo = (await pageSide.json('page')).body;
      expect(pageInfo.homeLogId).toBe(homeApp.logId);
      const pageApp = await privateLog(pageSide.client, pageInfo.sequencerPublicKeyHex, createLogIdentity({ accountId: account }));
      apps.push(pageApp);
      const offer = (await pageSide.json('page')).body.centralAccess as { keyring: string; wrapKey: string };
      await pageApp.admitMember({ principalHex: offer.keyring, role: 'key-courier', accountId: 'keyring:central', wrapKeyHex: offer.wrapKey });
      const homeSource = connectLogService(`${logBase(p)}/home`, { fetch: pageSide.fetcher });
      const anonymousHome = await req(`${logBase(p)}/home/readExportedView`, { method: 'POST', anonymous: true, body: JSON.stringify([homeApp.logId, 'delegation']) });
      expect(anonymousHome.status).toBe(401);
      await pageApp.importView({ alias: 'home', sourceHost: homeSource, sourceLogId: homeApp.logId, viewName: 'delegation' });
      await pageApp.setDelegation('home', 'admin');
      const regs = () => inDO(p.id, async t => {
        const { logServiceHost } = await import('../src/log-service');
        return logServiceHost(t).service.authorityRegisters(pageApp.logId);
      });
      expect((await regs()).imports.get('home')?.height).toBe(cut.height);
      // The friend may sign in on the page through Home's list
      expect(await inDO(p.id, t => t.db.get<string[]>('member_account_ids', []))).toContain('acct-friend');

      // A following page has no default join role: the friend's device holds only what Home gives it
      await pageApp.setDefaultJoinRole(null);
      const friend = createLogIdentity({ accountId: 'acct-friend' });
      const attestation = await inDO(p.id, async t => {
        const { logServiceHost } = await import('../src/log-service');
        return logServiceHost(t).service.issueJoinAttestation(pageApp.logId, { deviceHex: friend.publicKeyHex, accountId: 'acct-friend', issuedAtMs: Date.now() });
      });
      const friendApp = await LogApplicationSession.open({ genesis: await pageSide.client.genesisOf(pageApp.logId), identity: friend, host: pageSide.client, store: new MemoryBytesStore(), syncIntervalMs: 0, sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm }) });
      apps.push(friendApp);
      await friendApp.join({ accountId: 'acct-friend', attestation });
      expect(friendApp.isWriter()).toBe(true);

      // Home drops the friend: the host moves the page (no device of it online); the page's own log
      // takes the friend's role away, and the host's mirror follows the log (no stopgap of its own)
      await pageApp.close();
      await friendApp.close();
      const next = await homeApp.publishDelegationView([{ accountId: account, role: 'admin' }], { viewName: 'delegation' });
      const moved = await eventually(regs, r => (r.imports.get('home')?.height ?? 0) >= next.height);
      expect(moved.imports.get('home')?.height).toBe(next.height);
      expect([...(moved.imports.get('home')?.grants?.keys() ?? [])]).toEqual([`account:${account}`]);
      const role = await inDO(p.id, async t => {
        const { logServiceHost } = await import('../src/log-service');
        const { effectiveRole } = await import('@chronolog/peer-session/log-service');
        const service = logServiceHost(t).service;
        return effectiveRole(await service.authorityRegisters(pageApp.logId), await service.genesisOf(pageApp.logId), friend.publicKeyHex);
      });
      expect(role).toBeNull();
      expect(await inDO(p.id, t => t.db.get<string[]>('member_account_ids', []))).not.toContain('acct-friend');
      expect((await pageSide.json('page')).body.homeDropped).toBeUndefined();
      // Home's sheet: the page has no default join role
      const summary = await inDO(p.id, async t => (await import('../src/log-service')).pageAccessSummary(t));
      expect((summary as { defaultJoinRole?: unknown }).defaultJoinRole).toBeNull();
    } finally {
      for (const a of apps) await a.close().catch(() => {});
    }
  });
  it("follows a team's Home on the team's pages, and lets a managing agent reach it to set following up", async () => {
    const homeHandle = await create();
    const account = homeHandle.account!;
    const p = await createPage({ token: homeHandle.token, agent: homeHandle.agent });
    // The team's Home is `homeHandle`; `p` is a page of the team (its creator keeps no Personal Home here)
    // (the owner signs in on the page first)
    const cookie = await ownerCookie(p, account);
    const teamId = `team${crypto.randomUUID().replace(/-/gu, '').slice(0, 12)}`;
    const now = Date.now();
    await env.ACCOUNTS!.prepare("INSERT INTO teams (id, slug, name, home_tendril_id, created_by_account, created_at, updated_at) VALUES (?, ?, 'Team', ?, ?, ?, ?)")
      .bind(teamId, `t-${teamId.slice(4, 12)}`, homeHandle.id, account, now, now).run();
    await env.ACCOUNTS!.prepare('UPDATE tendrils SET owner_team_id = ? WHERE id = ?').bind(teamId, p.id).run();
    const homeSide = as(homeHandle), pageSide = as(p, cookie);
    const apps: LogApplicationSession[] = [];
    try {
      const homeApp = await privateLog(homeSide.client, (await homeSide.json('page')).body.sequencerPublicKeyHex, createLogIdentity({ accountId: account }));
      apps.push(homeApp);
      await homeApp.publishDelegationView([{ accountId: account, role: 'admin' }, { accountId: 'acct-member', role: 'writer' }], { viewName: 'delegation' });
      // The team page's owner is told the team Home's log and reads its list through the page's host
      expect((await pageSide.json('page')).body.homeLogId).toBe(homeApp.logId);
      const homeSource = connectLogService(`${logBase(p)}/home`, { fetch: pageSide.fetcher });
      expect((await homeSource.readExportedView(homeApp.logId, 'delegation')).entries.length).toBe(2);

      // A granted agent that manages the page learns the Home log and reaches it through its page API
      const agentPage = await agentReq(homeHandle.token, 'GET', `/api/agent/pages/${p.id}/log/page`);
      expect(agentPage.status).toBe(200);
      expect((await agentPage.json() as { homeLogId?: string }).homeLogId).toBe(homeApp.logId);
      const agentHome = connectLogService(`${BASE}/api/agent/pages/${p.id}/log/home`, {
        fetch: (input: RequestInfo | URL, init: RequestInit = {}) => {
          const headers = new Headers(init.headers);
          headers.set('Authorization', `Bearer ${homeHandle.token}`);
          return req(String(input instanceof Request ? input.url : input), { ...init, headers });
        },
        webSocket: false,
      });
      const cut = await agentHome.readExportedView(homeApp.logId, 'delegation');
      expect(cut.entries.length).toBe(2);
      // Only the team Home's own view: another log is refused
      await expect(agentHome.readExportedView('e'.repeat(64), 'delegation')).rejects.toThrow(/FORBIDDEN/u);
    } finally {
      for (const a of apps) await a.close().catch(() => {});
    }
  });
  it("serves an organization Home its team's roster, and every other page none", async () => {
    const homeHandle = await create();
    const account = homeHandle.account!;
    const other = await create();
    const cookie = await ownerCookie(homeHandle, account);
    const teamId = `team${crypto.randomUUID().replace(/-/gu, '').slice(0, 12)}`;
    const slug = `r-${teamId.slice(4, 12)}`;
    const now = Date.now();
    const db = env.ACCOUNTS!;
    const lead = crypto.randomUUID(), gone = crypto.randomUUID(), payer = crypto.randomUUID();
    for (const id of [lead, gone, payer]) await db.prepare('INSERT INTO accounts (id, created_at, email) VALUES (?, ?, ?)').bind(id, now, `${id}@example.com`).run();
    await db.prepare("INSERT INTO teams (id, slug, name, home_tendril_id, created_by_account, created_at, updated_at) VALUES (?, ?, 'Team', ?, ?, ?, ?)")
      .bind(teamId, slug, homeHandle.id, account, now, now).run();
    for (const [id, role, expires] of [[account, 'owner', null], [lead, 'admin', null], [payer, 'billing', null], [gone, 'member', now - 1]] as const) {
      await db.prepare('INSERT INTO team_members (team_id, account_id, role, joined_at, expires_at) VALUES (?, ?, ?, ?, ?)').bind(teamId, id, role, now, expires).run();
    }
    const expected = [{ accountId: account, role: 'owner' }, { accountId: lead, role: 'admin' }, { accountId: payer, role: 'billing' }]
      .sort((a, b) => (a.accountId < b.accountId ? -1 : 1));
    // A member's device on the team's Home reads the roster (an expired membership is not on it)
    const homeSide = as(homeHandle, cookie);
    const read = await homeSide.json('roster');
    expect(read.status).toBe(200);
    expect(read.body).toEqual({ roster: { team: slug, members: expected } });
    // So does an agent that manages Home, through its page API
    const agentRead = await agentReq(homeHandle.token, 'GET', `/api/agent/pages/${homeHandle.id}/log/roster`);
    expect(agentRead.status).toBe(200);
    expect(await agentRead.json()).toEqual({ roster: { team: slug, members: expected } });
    // Without a session on the team's Home (another page's session does not carry over): refused
    const outsider = await as(homeHandle, await ownerCookie(other, other.account!)).json('roster');
    expect([401, 403]).toContain(outsider.status);
    // Any other page (a Personal Home, a page) has no roster
    const personal = await as(other, await ownerCookie(other, other.account!)).json('roster');
    expect(personal).toEqual({ status: 200, body: { roster: null } });
    // Leaving the team takes the account off the roster the Home follows
    await db.prepare('DELETE FROM team_members WHERE team_id = ? AND account_id = ?').bind(teamId, lead).run();
    expect((await homeSide.json('roster')).body.roster.members.map((m: { accountId: string }) => m.accountId)).not.toContain(lead);
  });
});
