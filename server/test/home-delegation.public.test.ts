import { describe, expect, it } from 'vitest';
import { env } from 'cloudflare:workers';
import {
  LogApplicationSession,
  MemoryBytesStore,
  QuickJsSandbox,
  connectLogService,
  createLog,
  createLogIdentity,
  signerId,
  generateEpochKey,
  groupEpoch,
  parseDelegationViewEntries,
  type LogServiceApi,
} from '@chronolog/peer-session/log-service';
import quickJsWasm from '@jitl/quickjs-ng-wasmfile-release-sync/wasm';
import { perfCounters, resetPerfCounters } from '@chronolog/peer-session/log-service';
import { BASE, agentReq, create, createPage, inDO, req, type Handle } from './helpers';
import { HOME_SETUP_FORMAT, HOME_SETUP_KEY } from '../../contract/home-setup.mjs';
import { sha256Hex } from '../src/ids';

const logBase = (h: Handle) => `${h.page_url.endsWith('/') ? h.page_url : `${h.page_url}/`}_tendril/log`;
const bytesHex = (b: Uint8Array) => Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
/** A whole cut's entries (a read without `since` has no removals). */
const present = (es: readonly { key: Uint8Array; value: Uint8Array | null }[]) => es.flatMap(e => e.value === null ? [] : [{ key: e.key, value: e.value }]);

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
async function privateLog(host: LogServiceApi, sequencer: string, owner: ReturnType<typeof createLogIdentity>, accountId: string, home = false) {
  const group = bytesHex(crypto.getRandomValues(new Uint8Array(32)));
  const key = generateEpochKey();
  const genesis = await createLog(host, {
    creator: owner, creatorAccountId: accountId,
    domains: [{ domain: 'page', privacy: { content: { group } }, isDefaultDomain: true, topics: ['notes'] }],
    ...(home ? { signers: { list: [signerId(owner.publicKeyHex)] } } : {}),
    trustedIssuers: [sequencer], grants: [{ subject: '@signed-in', role: 'writer', target: 'page' }],
    initialGroups: [groupEpoch(group, key)],
  });
  const app = await LogApplicationSession.open({ genesis, identity: owner, host, store: new MemoryBytesStore(), syncIntervalMs: 0, sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm }) });
  app.session.setGroupKey(group, 1, key);
  await app.sync();
  return app;
}

/**
 * Record every D1 statement and Durable Object request made through `envs` (the Worker's and the
 * objects', which may be one object) until `stop()`: what a membership change costs, by page.
 */
function recordTraffic(envs: Iterable<{ ACCOUNTS: D1Database; TENDRIL: DurableObjectNamespace }>) {
  const sql: string[] = [], requests: string[] = [];
  const undo: (() => void)[] = [];
  for (const e of new Set(envs)) {
    const db = e.ACCOUNTS, ns = e.TENDRIL;
    const statement = (s: D1PreparedStatement, text: string): D1PreparedStatement => new Proxy(s, { get(target, key) {
      if (key === 'bind') return (...values: unknown[]) => statement(target.bind(...values), text);
      if (key === 'first' || key === 'all' || key === 'run' || key === 'raw') return (...args: unknown[]) => { sql.push(text.replace(/\s+/gu, ' ').trim()); return Reflect.apply(target[key] as (...a: unknown[]) => unknown, target, args); };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    e.ACCOUNTS = new Proxy(db, { get(target, key) {
      if (key === 'prepare') return (text: string) => statement(target.prepare(text), text);
      if (key === 'batch') return (list: D1PreparedStatement[]) => { for (let i = 0; i < list.length; i++) sql.push('batch'); return target.batch(list); };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    e.TENDRIL = new Proxy(ns, { get(target, key) {
      if (key === 'get') return (id: DurableObjectId) => {
        const stub = target.get(id);
        const fetch = stub.fetch.bind(stub);
        Object.defineProperty(stub, 'fetch', { configurable: true, value: (input: RequestInfo, init?: RequestInit) => {
          requests.push(`${id.name} ${new URL(input instanceof Request ? input.url : String(input)).pathname}`);
          return fetch(input as Request, init);
        } });
        return stub;
      };
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    undo.push(() => { e.ACCOUNTS = db; e.TENDRIL = ns; });
  }
  return { sql, requests, stop: () => { for (const u of undo) u(); } };
}

/** The log of a Home: the page is set up as one, and says so to the device that makes its log. */
async function homeLog(side: ReturnType<typeof as>, id: string, accountId: string) {
  await inDO(id, async t => { t.db.set(HOME_SETUP_KEY, { format: HOME_SETUP_FORMAT, kind: 'personal', scope: 'account', pageId: id, applicationId: 'a'.repeat(64) }); });
  const info = (await side.json('page')).body;
  expect(info.home).toBe(true);
  return privateLog(side.client, info.issuerPublicKeyHex, createLogIdentity(), accountId, true);
}

async function eventually<T>(read: () => Promise<T>, ok: (value: T) => boolean): Promise<T> {
  let value = await read();
  for (let i = 0; i < 60 && !ok(value); i++) {
    await new Promise(resolve => setTimeout(resolve, 50));
    value = await read();
  }
  return value;
}

describe("Home's list of people and the team's roster, followed by the account's and the team's pages", () => {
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
      const homeApp = await homeLog(homeSide, h.id, account);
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
      const range = (anonymous: boolean) => req(`${logBase(h)}/proveExportedViewRange`, {
        method: 'POST', anonymous, body: JSON.stringify([homeApp.logId, 'delegation', {}]),
        headers: { 'Content-Type': 'application/json' },
      });
      expect((await range(true)).status).toBe(403);
      expect((await range(false)).status).toBe(200);

      // The page: its owner is told Home's log, and reaches it through its own host
      const pageInfo = (await pageSide.json('page')).body;
      expect(pageInfo.homeLogId).toBe(homeApp.logId);
      const pageApp = await privateLog(pageSide.client, pageInfo.issuerPublicKeyHex, createLogIdentity(), account);
      apps.push(pageApp);
      const offer = (await pageSide.json('page')).body.centralAccess as { keyring: string; wrapKey: string };
      await pageApp.admitMember({ principalHex: offer.keyring, role: 'courier', keyringScope: 'central', wrapKeyHex: offer.wrapKey });
      const homeSource = connectLogService(`${logBase(p)}/home`, { fetch: pageSide.fetcher });
      const anonymousHome = await req(`${logBase(p)}/home/readExportedView`, { method: 'POST', anonymous: true, body: JSON.stringify([homeApp.logId, 'delegation']) });
      expect(anonymousHome.status).toBe(401);
      await pageApp.importView({ alias: 'home', sourceHost: homeSource, sourceLogId: homeApp.logId, viewName: 'delegation' });
      await pageApp.setDelegation('home', 'admin');
      const regs = () => inDO(p.id, async t => {
        const { logServiceHost } = await import('../src/log-service');
        return logServiceHost(t).service.authorityRegisters(pageApp.logId);
      });
      expect((await regs()).imports.get('home')?.cutTimeMs).toBe(cut.cutTimeMs);
      // The friend may sign in on the page through Home's list
      expect(await inDO(p.id, t => t.db.get<string[]>('member_account_ids', []))).toContain('acct-friend');

      // A following page has no default join role: the friend's device holds only what Home gives it
      await pageApp.revokeGrant({ subject: '@signed-in', role: 'writer', target: 'page' });
      const friend = createLogIdentity();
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
      const moved = await eventually(regs, r => (r.imports.get('home')?.cutTimeMs ?? 0) >= next.cutTimeMs);
      expect(moved.imports.get('home')?.cutTimeMs).toBe(next.cutTimeMs);
      expect([...(moved.imports.get('home')?.grants?.keys() ?? [])]).toEqual([`account:${account}`]);
      const role = await inDO(p.id, async t => {
        const { logServiceHost } = await import('../src/log-service');
        const { pageRoleOf } = await import('@chronolog/peer-session');
        const service = logServiceHost(t).service;
        return pageRoleOf(await service.genesisOf(pageApp.logId), await service.authorityRegisters(pageApp.logId), friend.publicKeyHex);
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
      const homeApp = await homeLog(homeSide, homeHandle.id, account);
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
        signals: false,
      });
      const cut = await agentHome.readExportedView(homeApp.logId, 'delegation');
      expect(cut.entries.length).toBe(2);
      // Only the team Home's own view: another log is refused
      await expect(agentHome.readExportedView('e'.repeat(64), 'delegation')).rejects.toThrow(/FORBIDDEN/u);
    } finally {
      for (const a of apps) await a.close().catch(() => {});
    }
  });
  it("keeps a team's roster as a log: its view reaches only the team, and a removal moves the team's Home and pages with no device online", async () => {
    const homeHandle = await create();
    const account = homeHandle.account!;
    const other = await create();
    const p = await createPage({ token: homeHandle.token, agent: homeHandle.agent });
    const q = await createPage({ token: homeHandle.token, agent: homeHandle.agent });
    const homeCookie = await ownerCookie(homeHandle, account);
    const pageCookie = await ownerCookie(p, account);
    const secondCookie = await ownerCookie(q, account);
    const teamId = `team${crypto.randomUUID().replace(/-/gu, '').slice(0, 12)}`;
    const slug = `r-${teamId.slice(4, 12)}`;
    const now = Date.now();
    const db = env.ACCOUNTS!;
    const lead = crypto.randomUUID(), member = crypto.randomUUID(), payer = crypto.randomUUID(), gone = crypto.randomUUID();
    for (const id of [lead, member, payer, gone]) await db.prepare('INSERT INTO accounts (id, created_at, email) VALUES (?, ?, ?)').bind(id, now, `${id}@example.com`).run();
    await db.prepare("INSERT INTO teams (id, slug, name, home_tendril_id, created_by_account, created_at, updated_at) VALUES (?, ?, 'Team', ?, ?, ?, ?)")
      .bind(teamId, slug, homeHandle.id, account, now, now).run();
    await db.prepare('UPDATE tendrils SET owner_team_id = ? WHERE id IN (?, ?)').bind(teamId, p.id, q.id).run();
    for (const [id, role, expires] of [[account, 'owner', null], [lead, 'admin', null], [member, 'member', null], [payer, 'billing', null], [gone, 'member', now - 1]] as const) {
      await db.prepare('INSERT INTO team_members (team_id, account_id, role, joined_at, expires_at) VALUES (?, ?, ?, ?, ?)').bind(teamId, id, role, now, expires).run();
    }
    const homeSide = as(homeHandle, homeCookie), pageSide = as(p, pageCookie);
    const apps: LogApplicationSession[] = [];
    try {
      // The team's Home keeps the roster log; its owner and the team page's owner are told it
      const rosterLogId = (await homeSide.json('page')).body.rosterLogId as string;
      expect(rosterLogId).toMatch(/^[0-9a-f]{64}$/u);
      expect((await pageSide.json('page')).body.rosterLogId).toBe(rosterLogId);
      // Its view: owners and administrators administer, members write; billing and expired members are not on it
      const homeRoster = connectLogService(`${logBase(homeHandle)}/roster`, { fetch: homeSide.fetcher, signals: false });
      const cut = await homeRoster.readExportedView(rosterLogId, 'roster');
      const grants = (c: typeof cut) => parseDelegationViewEntries(present(c.entries)).map(g => `account:${g.accountId}`).sort();
      expect(grants(cut)).toEqual([account, lead, member].map(id => `account:${id}`).sort());

      // Not public: anonymous, another account, and the generic log routes are refused
      const rosterRead = (base: string, init: RequestInit & { anonymous?: boolean } = {}) =>
        req(`${base}/readExportedView`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify([rosterLogId, 'roster']), ...init });
      expect((await rosterRead(`${logBase(homeHandle)}/roster`, { anonymous: true })).status).toBe(401);
      const outsider = as(homeHandle, await ownerCookie(other, other.account!));
      expect([401, 403]).toContain((await outsider.fetcher(`${logBase(homeHandle)}/roster/readExportedView`, { method: 'POST', body: JSON.stringify([rosterLogId, 'roster']) })).status);
      expect((await homeSide.fetcher(`${logBase(homeHandle)}/readExportedView`, { method: 'POST', body: JSON.stringify([rosterLogId, 'roster']) })).status).toBe(403);
      expect((await homeSide.fetcher(`${logBase(homeHandle)}/getLatestCheckpoint`, { method: 'POST', body: JSON.stringify([rosterLogId, 'roster']) })).status).toBe(403);
      // A managing agent reads it through the team page's API; a personal page has no roster
      const agentRoster = connectLogService(`${BASE}/api/agent/pages/${p.id}/log/roster`, {
        fetch: (input: RequestInfo | URL, init: RequestInit = {}) => {
          const headers = new Headers(init.headers);
          headers.set('Authorization', `Bearer ${homeHandle.token}`);
          return req(String(input instanceof Request ? input.url : input), { ...init, headers });
        },
        signals: false,
      });
      expect((await agentRoster.readExportedView(rosterLogId, 'roster')).cutTimeMs).toBe(cut.cutTimeMs);
      expect((await as(other, await ownerCookie(other, other.account!)).json('page')).body.rosterLogId).toBeNull();

      // Home's own log and the team page follow the roster, each with the host's central keyring
      const follow = async (side: ReturnType<typeof as>, handle: Handle) => {
        const info = (await side.json('page')).body;
        const app = await privateLog(side.client, info.issuerPublicKeyHex, createLogIdentity(), account);
        apps.push(app);
        const offer = (await side.json('page')).body.centralAccess as { keyring: string; wrapKey: string };
        await app.admitMember({ principalHex: offer.keyring, role: 'courier', keyringScope: 'central', wrapKeyHex: offer.wrapKey });
        await app.importView({ alias: 'roster', sourceHost: connectLogService(`${logBase(handle)}/roster`, { fetch: side.fetcher, signals: false }), sourceLogId: rosterLogId, viewName: 'roster' });
        await app.setDelegation('roster', 'admin');
        await app.revokeGrant({ subject: '@signed-in', role: 'writer', target: 'page' });
        return app;
      };
      const homeApp = await follow(homeSide, homeHandle);
      const pageApp = await follow(pageSide, p);
      await follow(as(q, secondCookie), q);
      // The member signs in on the team page and holds the roster's role
      const memberKey = createLogIdentity();
      const attestation = await inDO(p.id, async t => {
        const { logServiceHost } = await import('../src/log-service');
        return logServiceHost(t).service.issueJoinAttestation(pageApp.logId, { deviceHex: memberKey.publicKeyHex, accountId: member, issuedAtMs: Date.now() });
      });
      const memberApp = await LogApplicationSession.open({ genesis: await pageSide.client.genesisOf(pageApp.logId), identity: memberKey, host: pageSide.client, store: new MemoryBytesStore(), syncIntervalMs: 0, sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm }) });
      apps.push(memberApp);
      await memberApp.join({ accountId: member, attestation });
      expect(memberApp.isWriter()).toBe(true);
      expect(await inDO(p.id, t => t.db.get<string[]>('member_account_ids', []))).toContain(member);
      // The page subscribed with the team's Home for new cuts
      await eventually(() => inDO(homeHandle.id, t => t.db.get<{ pageId: string }[]>('home_delegation_followers', [])), f => [p.id, q.id].every(id => f.some(x => x.pageId === id)));
      // The member holds a host session on both team pages
      for (const page of [p, q]) await inDO(page.id, t => { t.db.run("INSERT INTO page_sessions (hash, account_id, role, expires_at) VALUES ('member-session', ?, 'guest', ?)", member, t.now() + 3_600_000); });

      // Every device closes; a team administrator removes the member
      for (const a of apps.splice(0)) await a.close();
      const { removeTeamMember } = await import('../src/teams');
      const objectEnvs = await Promise.all([homeHandle, p, q].map(h => inDO(h.id, t => t.env as unknown as { ACCOUNTS: D1Database; TENDRIL: DurableObjectNamespace })));
      const worker = { ...env } as typeof env;
      const traffic = recordTraffic([worker as never, ...objectEnvs]);
      resetPerfCounters();
      try { await removeTeamMember(worker, account, slug, member); await new Promise(resolve => setTimeout(resolve, 100)); }
      finally { traffic.stop(); }
      // Each following page takes one request, the push, which also withdraws the member's sessions;
      // the withdrawals are read and acknowledged in one statement each for every page, and no page
      // reads the directory or boots its keyring to deliver keys
      for (const page of [p, q]) {
        expect(traffic.requests.filter(r => r.startsWith(`${page.id} `))).toEqual([`${page.id} /home-delegation/advance`]);
        expect(await inDO(page.id, t => t.db.one("SELECT 1 FROM page_sessions WHERE hash = 'member-session'"))).toBeNull();
      }
      expect(traffic.requests.filter(r => r.endsWith('/claim/team-revoke'))).toEqual([]);
      expect(traffic.sql.filter(s => s.includes('LEFT JOIN page_session_revocations') || s.includes('AS visitor_active'))).toEqual([]);
      expect(traffic.sql.filter(s => s.startsWith('SELECT page_id, account_id, id, token FROM page_session_revocations'))).toHaveLength(1);
      expect(traffic.sql.filter(s => s.startsWith('DELETE FROM page_session_revocations'))).toHaveLength(1);
      expect(await db.prepare('SELECT COUNT(*) AS n FROM page_session_revocations WHERE account_id = ?').bind(member).first('n')).toBe(0);
      expect(perfCounters()['mldsa65.sign:chronolog/boot-auth/v3'] ?? 0).toBe(0);
      const roleOn = (id: string, logId: string, key: string) => inDO(id, async t => {
        const { logServiceHost } = await import('../src/log-service');
        const { pageRoleOf } = await import('@chronolog/peer-session');
        const service = logServiceHost(t).service;
        return { regs: await service.authorityRegisters(logId), role: pageRoleOf(await service.genesisOf(logId), await service.authorityRegisters(logId), key) };
      });
      // By the time the removal returns, the roster's next cut is on the page's log and on Home's
      const next = await homeRoster.readExportedView(rosterLogId, 'roster');
      expect(next.cutTimeMs).toBeGreaterThan(cut.cutTimeMs);
      expect(grants(next)).toEqual([account, lead].map(id => `account:${id}`).sort());
      const onPage = await roleOn(p.id, pageApp.logId, memberKey.publicKeyHex);
      expect(onPage.regs.imports.get('roster')?.cutTimeMs).toBe(next.cutTimeMs);
      expect(onPage.role).toBeNull();
      expect(await inDO(p.id, t => t.db.get<string[]>('member_account_ids', []))).not.toContain(member);
      expect((await roleOn(homeHandle.id, homeApp.logId, memberKey.publicKeyHex)).regs.imports.get('roster')?.cutTimeMs).toBe(next.cutTimeMs);
    } finally {
      for (const a of apps) await a.close().catch(() => {});
    }
  });
  it("retries a roster change the team's Home did not take: a team page opening, or the scheduled sweep, lands it with no other membership change", async () => {
    const homeHandle = await create();
    const account = homeHandle.account!;
    const p = await createPage({ token: homeHandle.token, agent: homeHandle.agent });
    const pageCookie = await ownerCookie(p, account);
    const teamId = `team${crypto.randomUUID().replace(/-/gu, '').slice(0, 12)}`;
    const slug = `q-${teamId.slice(4, 12)}`;
    const now = Date.now();
    const db = env.ACCOUNTS!;
    const lead = crypto.randomUUID(), member = crypto.randomUUID();
    for (const id of [lead, member]) await db.prepare('INSERT INTO accounts (id, created_at, email) VALUES (?, ?, ?)').bind(id, now, `${id}@example.com`).run();
    await db.prepare("INSERT INTO teams (id, slug, name, home_tendril_id, created_by_account, created_at, updated_at) VALUES (?, ?, 'Team', ?, ?, ?, ?)")
      .bind(teamId, slug, homeHandle.id, account, now, now).run();
    await db.prepare('UPDATE tendrils SET owner_team_id = ? WHERE id = ?').bind(teamId, p.id).run();
    for (const [id, role] of [[account, 'owner'], [lead, 'admin'], [member, 'member']] as const) {
      await db.prepare('INSERT INTO team_members (team_id, account_id, role, joined_at) VALUES (?, ?, ?, ?)').bind(teamId, id, role, now).run();
    }
    const pageSide = as(p, pageCookie);
    const apps: LogApplicationSession[] = [];
    const rosterRow = () => db.prepare('SELECT roster_revision AS revision, roster_published_revision AS published, roster_retry_at AS retryAt, roster_retries AS retries FROM teams WHERE id = ?')
      .bind(teamId).first<{ revision: number; published: number; retryAt: number | null; retries: number }>();
    // Home's object fails to publish while its roster record names a log it does not hold
    const record = await inDO(homeHandle.id, async t => {
      const { ensureTeamRosterLog } = await import('../src/team-roster');
      await ensureTeamRosterLog(t);
      return t.db.get<{ teamId: string; logId: string; secret: string }>('team_roster_log', null as never);
    });
    const breakHome = () => inDO(homeHandle.id, t => { t.db.set('team_roster_log', { ...record, logId: 'f'.repeat(64) }); });
    const mendHome = () => inDO(homeHandle.id, t => { t.db.set('team_roster_log', record); });
    try {
      // The team page follows the roster, with the host's central keyring; the member holds writer
      const info = (await pageSide.json('page')).body;
      expect(info.rosterLogId).toBe(record.logId);
      const pageApp = await privateLog(pageSide.client, info.issuerPublicKeyHex, createLogIdentity(), account);
      apps.push(pageApp);
      const offer = (await pageSide.json('page')).body.centralAccess as { keyring: string; wrapKey: string };
      await pageApp.admitMember({ principalHex: offer.keyring, role: 'courier', keyringScope: 'central', wrapKeyHex: offer.wrapKey });
      await pageApp.importView({ alias: 'roster', sourceHost: connectLogService(`${logBase(p)}/roster`, { fetch: pageSide.fetcher, signals: false }), sourceLogId: record.logId, viewName: 'roster' });
      await pageApp.setDelegation('roster', 'admin');
      await pageApp.revokeGrant({ subject: '@signed-in', role: 'writer', target: 'page' });
      const memberKey = createLogIdentity();
      const attestation = await inDO(p.id, async t => {
        const { logServiceHost } = await import('../src/log-service');
        return logServiceHost(t).service.issueJoinAttestation(pageApp.logId, { deviceHex: memberKey.publicKeyHex, accountId: member, issuedAtMs: Date.now() });
      });
      const memberApp = await LogApplicationSession.open({ genesis: await pageSide.client.genesisOf(pageApp.logId), identity: memberKey, host: pageSide.client, store: new MemoryBytesStore(), syncIntervalMs: 0, sandbox: new QuickJsSandbox({ wasmModule: quickJsWasm }) });
      apps.push(memberApp);
      await memberApp.join({ accountId: member, attestation });
      expect(memberApp.isWriter()).toBe(true);
      await eventually(() => inDO(homeHandle.id, t => t.db.get<{ pageId: string }[]>('home_delegation_followers', [])), f => f.some(x => x.pageId === p.id));
      for (const a of apps.splice(0)) await a.close();
      const roleOnPage = () => inDO(p.id, async t => {
        const { logServiceHost } = await import('../src/log-service');
        const { pageRoleOf } = await import('@chronolog/peer-session');
        const service = logServiceHost(t).service;
        return pageRoleOf(await service.genesisOf(pageApp.logId), await service.authorityRegisters(pageApp.logId), memberKey.publicKeyHex);
      });
      const roster = () => inDO(homeHandle.id, async t => {
        const { logServiceHost } = await import('../src/log-service');
        return parseDelegationViewEntries(present((await logServiceHost(t).service.readExportedView(record.logId, 'roster')).entries)).map(g => [g.accountId, g.role]);
      });

      // Home's object refuses: the removal is recorded as pending, with a retry set back
      await breakHome();
      const { removeTeamMember, upsertTeamMember } = await import('../src/teams');
      await removeTeamMember(env, account, slug, member);
      const pending = await rosterRow();
      expect(pending!.published).toBeLessThan(pending!.revision);
      expect(pending!.retries).toBe(1);
      expect(pending!.retryAt).toBeGreaterThan(Date.now());
      expect(await roleOnPage()).toBe('writer');
      // Home recovers; nobody changes the team. The page's owner opening it lands the change
      await mendHome();
      expect((await pageSide.json('page')).status).toBe(200);
      expect(await eventually(roleOnPage, role => role === null)).toBeNull();
      expect(await rosterRow()).toMatchObject({ published: pending!.revision, retryAt: null, retries: 0 });

      // Again, and this time the scheduled sweep lands it once the retry is due
      await breakHome();
      await upsertTeamMember(env, account, slug, { accountId: lead, role: 'member' });
      expect((await rosterRow())!.retryAt).not.toBeNull();
      await mendHome();
      const { retryTeamRosters } = await import('../src/team-roster');
      await retryTeamRosters(env, Date.now() + 3_600_000);
      expect(await roster()).toContainEqual([lead, 'writer']);
      const landed = await rosterRow();
      expect(landed).toMatchObject({ published: landed!.revision, retryAt: null, retries: 0 });
      const moved = await inDO(p.id, async t => (await (await import('../src/log-service')).logServiceHost(t).service.authorityRegisters(pageApp.logId)).imports.get('roster')?.grants?.get(`account:${lead}`)?.role);
      expect(moved).toBe('writer');

      // Deleting the team while Home's object refuses: a tombstone keeps the empty last cut pending
      await breakHome();
      const { deleteTeam } = await import('../src/teams');
      await deleteTeam(env, account, slug);
      const tombstone = () => db.prepare('SELECT home_tendril_id AS home, retry_at AS retryAt, retries FROM team_roster_tombstones WHERE team_id = ?')
        .bind(teamId).first<{ home: string; retryAt: number; retries: number }>();
      expect(await tombstone()).toMatchObject({ home: homeHandle.id, retries: 1 });
      expect(await roster()).toContainEqual([lead, 'writer']);
      // The sweep before the retry is due leaves it; once due (Home mended), the empty cut lands
      await mendHome();
      await retryTeamRosters(env);
      expect(await tombstone()).not.toBeNull();
      await retryTeamRosters(env, Date.now() + 3_600_000);
      expect(await roster()).toEqual([]);
      expect(await tombstone()).toBeNull();
      const gone = await inDO(p.id, async t => (await (await import('../src/log-service')).logServiceHost(t).service.authorityRegisters(pageApp.logId)).imports.get('roster')?.grants?.size ?? 0);
      expect(gone).toBe(0);
    } finally {
      for (const a of apps) await a.close().catch(() => {});
    }
  });
});
