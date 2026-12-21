// Home and team-roster scale bench (scripts/bench/home-scale.mjs runs it; budgets live there).
//
// Each scenario builds its world inside the page objects (page logs made on their own services, so
// hundreds of pages set up in seconds), then measures one operation with deterministic counters: the
// host's Durable Object requests (by internal path), D1 statements, Chronolog's ML-DSA signatures and
// verifications, lockboxes sealed and the Log Service calls a keyring makes. Wall times ride along.
// Each test's results are its `meta.bench` in the JSON reporter's output, which the script gates.
import { env } from 'cloudflare:workers';
import { inject, it } from 'vitest';
import {
  LogSession,
  deviceSubjectOf,
  activateForeignImport,
  createLog,
  createLogIdentity,
  generateEpochKey,
  groupEpoch,
  parseDelegationViewEntries,
  perfCounters,
  resetPerfCounters,
  sealGroupLockbox,
  type LogPrincipalIdentity,
} from '@chronolog/peer-session/log-service';
import { create, createPage, inDO, req, type Handle } from '../helpers';
import { sha256Hex } from '../../src/ids';
import type { Tendril } from '../../src/tendril';
import { creatorOptions } from '../../../contract/log-creator.mjs';

declare module 'vitest' {
  interface ProvidedContext { benchScenarios: string }
}

const HEX = (b: Uint8Array) => Array.from(b, x => x.toString(16).padStart(2, '0')).join('');
const LOG_KEY = 'log_service_log';
const FOLLOWERS_KEY = 'home_delegation_followers';
const SUBSCRIBED_KEY = 'home_delegation_subscribed';

// --- Counters: every D1 statement and every Durable Object request, wherever it runs ---

const counts = { d1: 0, d1Sql: new Map<string, number>(), doRequests: new Map<string, number>() };
const INSTRUMENTED = Symbol('bench-instrumented');
/** Pages whose next push from Home fails once (the durable-convergence check). */
const failPushes = new Set<string>();

const SQL = Symbol('sql');
const tally = (sql: string) => {
  counts.d1 += 1;
  const key = sql.replace(/\s+/gu, ' ').trim().slice(0, 72);
  counts.d1Sql.set(key, (counts.d1Sql.get(key) ?? 0) + 1);
};
function countedD1(db: D1Database): D1Database {
  const statement = (s: D1PreparedStatement, sql: string): D1PreparedStatement => new Proxy(s, { get(target, key) {
    if (key === SQL) return sql;
    if (key === 'bind') return (...values: unknown[]) => statement(target.bind(...values), sql);
    if (key === 'first' || key === 'all' || key === 'run' || key === 'raw') return (...args: unknown[]) => { tally(sql); return Reflect.apply(target[key] as (...a: unknown[]) => unknown, target, args); };
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  return new Proxy(db, { get(target, key) {
    if (key === INSTRUMENTED) return true;
    if (key === 'prepare') return (sql: string) => statement(target.prepare(sql), sql);
    if (key === 'batch') return (list: D1PreparedStatement[]) => { for (const st of list) tally(String((st as unknown as Record<symbol, unknown>)[SQL] ?? 'batch')); return target.batch(list); };
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
}

function countedObjects(ns: DurableObjectNamespace): DurableObjectNamespace {
  return new Proxy(ns, { get(target, key) {
    if (key === INSTRUMENTED) return true;
    if (key === 'get') return (id: DurableObjectId) => {
      // The stub itself (runInDurableObject needs a real one), its fetch counted
      const stub = target.get(id);
      const fetch = stub.fetch.bind(stub);
      Object.defineProperty(stub, 'fetch', { configurable: true, value: (input: RequestInfo, init?: RequestInit) => {
        const path = new URL(input instanceof Request ? input.url : String(input)).pathname.replace(/\/[a-z2-7]{12}(?=\/|$)/u, '/:id');
        // `/` is runInDurableObject's own call (the bench looking inside an object), not the service's
        if (path !== '/') counts.doRequests.set(path, (counts.doRequests.get(path) ?? 0) + 1);
        // An injected failure: the page's first push is lost (`failPushes`)
        if (path === '/home-delegation/advance' && id.name && failPushes.delete(id.name)) return Promise.resolve(Response.json({ error: { message: 'injected push failure' } }, { status: 503 }));
        return fetch(input as Request, init);
      } });
      return stub;
    };
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
}

/** Count `e`'s D1 and Durable Object traffic from now on (once per env object). */
function instrument(e: { ACCOUNTS: D1Database; TENDRIL: DurableObjectNamespace }): void {
  if (!(e.ACCOUNTS as unknown as Record<symbol, unknown>)[INSTRUMENTED]) e.ACCOUNTS = countedD1(e.ACCOUNTS);
  if (!(e.TENDRIL as unknown as Record<symbol, unknown>)[INSTRUMENTED]) e.TENDRIL = countedObjects(e.TENDRIL);
}

function snapshot() {
  const perf = perfCounters();
  return {
    d1: counts.d1,
    // The statements run most, for finding where D1 work goes
    d1Top: Object.fromEntries([...counts.d1Sql].sort((a, b) => b[1] - a[1]).slice(0, 8)),
    doRequests: Object.fromEntries([...counts.doRequests].sort()),
    doRequestsTotal: [...counts.doRequests.values()].reduce((a, b) => a + b, 0),
    signatures: perf['mldsa65.sign'] ?? 0,
    verifications: perf['mldsa65.verify'] ?? 0,
    // By what was signed (Chronolog's purpose tags), and verifications its memo answered
    signed: Object.fromEntries(Object.entries(perf).filter(([k]) => /^mldsa65\.(sign|verify|memo):[^.]*$/u.test(k)).sort()),
  };
}
function reset() { counts.d1 = 0; counts.d1Sql.clear(); counts.doRequests.clear(); resetPerfCounters(); }

async function measure<T>(fn: () => Promise<T>): Promise<{ value: T; ms: number } & ReturnType<typeof snapshot>> {
  reset();
  const t0 = performance.now();
  const value = await fn();
  const ms = Math.round(performance.now() - t0);
  return { value, ms, ...snapshot() };
}

/** The running bench's results: each lands in its test's `meta.bench` (the JSON reporter carries it to the script). */
let results: Record<string, unknown>[] = [];
const report = (scenario: string, data: Record<string, unknown>) => { results.push({ scenario, ...data }); };

async function insertAccounts(ids: readonly string[], now: number) {
  for (let i = 0; i < ids.length; i += 50) {
    await env.ACCOUNTS.batch(ids.slice(i, i + 50).map(id => env.ACCOUNTS.prepare('INSERT INTO accounts (id, created_at, email) VALUES (?, ?, ?)').bind(id, now, `${id}@example.com`)));
  }
}

/** A Log Service method counter on a page's own service and host (what a keyring's session calls). */
async function countServiceCalls(id: string) {
  return inDO(id, async t => {
    const { logServiceHost } = await import('../../src/log-service');
    const host = logServiceHost(t) as unknown as Record<string, unknown> & { service: Record<string, unknown> };
    const calls: Record<string, number> = {};
    const undo: (() => void)[] = [];
    for (const target of [host, host.service]) {
      for (const name of ['boot', 'pullAfter', 'fetchLockbox', 'listLockboxes', 'lockboxPresence', 'storeLockboxes', 'submitAuthorityFact', 'readExportedView', 'publishExportedView', 'authorityRegisters', 'proveGroupEpoch']) {
        const original = target[name];
        if (typeof original !== 'function' || Object.hasOwn(target, name)) continue;
        target[name] = (...args: unknown[]) => { calls[name] = (calls[name] ?? 0) + 1; return (original as (...a: unknown[]) => unknown).apply(target, args); };
        undo.push(() => { delete target[name]; });
      }
    }
    (globalThis as Record<string, unknown>)[`benchCalls:${id}`] = { calls, undo };
    return true;
  });
}
const serviceCalls = (id: string) => inDO(id, () => {
  const entry = (globalThis as Record<string, unknown>)[`benchCalls:${id}`] as { calls: Record<string, number>; undo: (() => void)[] };
  const out = { ...entry.calls };
  for (const key of Object.keys(entry.calls)) delete entry.calls[key];
  return out;
});

/**
 * Finish an object's deferred setup writes before a measurement: its page summary (setup that runs
 * inside the object skips the request path that syncs it) and its debounced DO-usage row, so neither
 * lands in a later operation's count by timing (a 15 s timer, or the object's next request).
 */
const settle = (id: string) => inDO(id, async t => {
  await (t as unknown as { syncSummaryChange(): Promise<void> }).syncSummaryChange();
  await (await import('../../src/do-quotas')).flushDoUsageNow(t);
});
/**
 * Hold what would split an operation's count by timing: objects' DO-usage rows (written at its end,
 * not by their 15 s timer, nor early by size in whichever order concurrent work lands) and Home's
 * first retry of a page whose push was lost (the durable phase's), however long it runs on a slow
 * machine...
 */
const holdTimers = (id: string, hold: boolean) => inDO(id, async () => {
  const { doUsageDebounce } = await import('../../src/do-quotas');
  Object.assign(doUsageDebounce, hold
    ? { ms: 3_600_000, requests: Infinity, rowsRead: Infinity, rowsWritten: Infinity }
    : { ms: 15_000, requests: 25, rowsRead: 1000, rowsWritten: 100 });
  (await import('../../src/home-delegation')).followerRetry.ms = hold ? 3_600_000 : 15_000;
});
/** ...then write the usage rows, so each object's one row counts in it. */
const flushUsage = (ids: readonly string[]) => Promise.all(ids.map(id => inDO(id, async t => (await import('../../src/do-quotas')).flushDoUsageNow(t))));

/** A private page log made on the page's own service, as its owner's device would (no HTTP round trips). */
async function ownPrivateLog(t: Tendril, owner: LogPrincipalIdentity, accountId: string) {
  const { logServiceHost } = await import('../../src/log-service');
  const service = logServiceHost(t).service;
  const group = HEX(crypto.getRandomValues(new Uint8Array(32)));
  const key = generateEpochKey();
  const { issuerPublicKeyHex } = await service.info();
  const genesis = await createLog(service, {
    ...creatorOptions(owner, accountId),
    domains: [{ domain: 'page', privacy: { content: { group } }, isDefaultDomain: true, topics: ['notes'] }],
    trustedIssuers: [issuerPublicKeyHex], grants: [{ subject: '@signed-in', role: 'writer', target: 'page' }],
    initialGroups: [groupEpoch(group, key)],
  });
  t.db.set(LOG_KEY, genesis.logId);
  const session = new LogSession({ logId: genesis.logId, identity: owner, host: service, domains: [] });
  await session.bootFromHost();
  return { service, session, logId: genesis.logId, group, key };
}

async function submit(session: LogSession, assertions: Record<string, unknown>[], lockboxes?: unknown[]) {
  const res = await session.submitAuthority(assertions as never, lockboxes ? { lockboxes: lockboxes as never } : undefined);
  if (!res.ok) throw new Error(`${res.code}: ${'reason' in res ? res.reason : ''}`);
}

// --- Team roster: one membership change, announced to every page that follows the roster ---

async function rosterScenario(members: number, pages: number, failPercent = 0) {
  const home = await create();
  const owner = home.account!;
  const now = Date.now();
  const teamId = `team${crypto.randomUUID().replace(/-/gu, '').slice(0, 12)}`;
  const slug = `b-${teamId.slice(4, 12)}`;
  const others = Array.from({ length: members - 1 }, () => crypto.randomUUID());
  await insertAccounts(others, now);
  await env.ACCOUNTS.prepare("INSERT INTO teams (id, slug, name, home_tendril_id, created_by_account, created_at, updated_at) VALUES (?, ?, 'Bench', ?, ?, ?, ?)")
    .bind(teamId, slug, home.id, owner, now, now).run();
  const roster = [[owner, 'owner'], ...others.map((id, i) => [id, i % 10 === 0 ? 'admin' : 'member'])] as const;
  for (let i = 0; i < roster.length; i += 50) {
    await env.ACCOUNTS.batch(roster.slice(i, i + 50).map(([id, role]) => env.ACCOUNTS.prepare('INSERT INTO team_members (team_id, account_id, role, joined_at) VALUES (?, ?, ?, ?)').bind(teamId, id, role, now)));
  }
  // The roster log and its first cut (every member)
  const first = await measure(() => inDO(home.id, async t => (await import('../../src/team-roster')).ensureTeamRosterLog(t)));
  const rosterLogId = first.value!;
  const source = await inDO(home.id, async t => {
    const service = (await import('../../src/log-service')).logServiceHost(t).service;
    const entries = [];
    let page = await service.readExportedView(rosterLogId, 'roster');
    const cut = page;
    for (;;) {
      entries.push(...page.entries.filter(e => e.value !== null));
      if (page.next === null) break;
      page = await service.readExportedView(rosterLogId, 'roster', { cutTimeMs: cut.cutTimeMs, after: page.next });
    }
    return { genesis: await service.genesisOf(rosterLogId), cut: cut.cut, cutTimeMs: cut.cutTimeMs, grants: parseDelegationViewEntries(entries as never) };
  });
  // Pages of the team, each following the roster with the host's central keyring
  const follower = createLogIdentity();
  const pageIds: string[] = [];
  const handles: Handle[] = [];
  const setup0 = performance.now();
  // An account keeps at most 20 active pages: a fresh agent's account every 18
  let maker: Handle = home, made = 1;
  const makers = [home.id];
  for (let i = 0; i < pages; i++) {
    if (made >= 18) { maker = await create(); makers.push(maker.id); made = 1; }
    const p = await createPage({ token: maker.token, agent: maker.agent });
    made += 1;
    await env.ACCOUNTS.prepare('UPDATE tendrils SET owner_team_id = ? WHERE id = ?').bind(teamId, p.id).run();
    await inDO(p.id, async t => {
      const { centralAccessOffer } = await import('../../src/central-access');
      const { service, session, logId } = await ownPrivateLog(t, follower, owner);
      const offer = (await centralAccessOffer(t))!;
      await submit(session, [
        { relation: 'admit', principalHex: offer.keyring, keyringScope: 'central' },
        { relation: 'grant', subject: deviceSubjectOf(offer.keyring), role: 'courier', target: 'page' },
        { relation: 'member_wrap_key', principalHex: offer.keyring, wrapKeyHex: offer.wrapKey },
      ]);
      await activateForeignImport(service, logId, {
        activator: follower, alias: 'roster', sourceLogId: rosterLogId, viewName: 'roster', sourceGenesis: source.genesis,
        cut: source.cut, grants: { set: source.grants, removed: [] },
      });
      // Follow the roster up to admin (a higher source role gives admin), and take away the page's
      // `@signed-in` grant, as session/log-home-delegation.mjs does when a page follows a list
      const capped = { reader: 'reader', writer: 'writer', admin: 'admin', owner: 'admin' };
      await submit(session, [
        { relation: 'delegate', alias: 'roster', delegation: { map: capped, max: 'admin' } },
        { relation: 'revoke_grant', subject: '@signed-in', role: 'writer', target: 'page' },
      ]);
      instrument(t.env);
    });
    // Following subscribes the page with Home (and caches its Home): done here, not in the announce
    for (const until = performance.now() + 30_000; await inDO(p.id, t => t.db.get<string | null>(SUBSCRIBED_KEY, null)) !== rosterLogId;) {
      if (performance.now() > until) throw new Error(`page ${p.id} did not subscribe with Home`);
      await new Promise(r => setTimeout(r, 5));
    }
    pageIds.push(p.id);
    handles.push(p);
  }
  const setupMs = Math.round(performance.now() - setup0);
  for (const id of [...makers, ...pageIds]) await settle(id);
  await inDO(home.id, t => {
    const known = new Set(t.db.get<{ pageId: string }[]>(FOLLOWERS_KEY, []).map(f => f.pageId));
    t.db.set(FOLLOWERS_KEY, [...t.db.get<{ pageId: string; at: number }[]>(FOLLOWERS_KEY, []), ...pageIds.filter(id => !known.has(id)).map(pageId => ({ pageId, at: t.now() }))]);
    instrument(t.env);
  });
  instrument(env as never);

  // One member leaves: the next cut reaches every page before the call returns
  const leaving = others[1]!;
  const { removeTeamMember } = await import('../../src/teams');
  // The announce answers once the roster's cut is out and Home's own log moved; the pages move by
  // push (in this test isolate every object shares one thread: in production they run side by side)
  const movedNow = async () => {
    const cut = await inDO(home.id, async t => (await (await import('../../src/log-service')).logServiceHost(t).service.readExportedView(rosterLogId, 'roster', { limit: 1 })).cutTimeMs);
    const heights = await Promise.all(pageIds.map(id => inDO(id, async t => {
      const service = (await import('../../src/log-service')).logServiceHost(t).service;
      const regs = await service.authorityRegisters(t.db.get<string>(LOG_KEY, ''));
      return { cutTimeMs: regs.imports.get('roster')?.cutTimeMs ?? null, listed: regs.imports.get('roster')?.grants?.has(`account:${leaving}`) ?? null };
    })));
    return heights.filter(h => h.cutTimeMs === cut && h.listed === false).length;
  };
  const { behindFollowers, retryBehindFollowers } = await import('../../src/home-delegation');
  const behind = () => inDO(home.id, t => behindFollowers(t));
  // Some pages lose the push (every `100 / failPercent`th): Home's object must keep moving them
  const failing = failPercent > 0 ? pageIds.filter((_, i) => i % Math.round(100 / failPercent) === 0) : [];
  for (const id of failing) failPushes.add(id);
  let answeredMs = 0, moved = 0;
  await holdTimers(home.id, true);
  const announce = await measure(async () => {
    const t0 = performance.now();
    await removeTeamMember(env, owner, slug, leaving);
    answeredMs = Math.round(performance.now() - t0);
    // Until the push is through: every page moved but those whose push failed, which are recorded behind
    for (const until = performance.now() + 300_000; performance.now() < until; await new Promise(r => setTimeout(r, 250))) {
      moved = await movedNow();
      const held = await behind();
      if (moved + held.length >= pages && held.every(b => b.tries > 0)) break;
    }
    // Each object's DO-usage row for this operation, written now rather than by its 15 s timer
    await flushUsage([home.id, ...pageIds]);
  });
  await holdTimers(home.id, false);
  // The member's session withdrawals: pending only on the pages whose push was lost, until Home's retry
  const pendingWithdrawals = async () => (await env.ACCOUNTS.prepare('SELECT COUNT(*) AS n FROM page_session_revocations WHERE account_id = ?').bind(leaving).first<{ n: number }>())?.n ?? 0;
  const withdrawalsAfterAnnounce = await pendingWithdrawals();
  // Durable convergence: Home's alarm rounds (its clock moved past each retry) until no page is behind, counted
  const pushedMoved = moved;
  let rounds = 0;
  while ((await behind()).length > 0 && rounds < 10) {
    rounds += 1;
    await inDO(home.id, async t => { t.skew += 3_600_000; await retryBehindFollowers(t); });
  }
  moved = await movedNow();
  const durable = { failed: failing.length, movedByPush: pushedMoved, rounds, behind: (await behind()).length };
  const withdrawals = { afterAnnounce: withdrawalsAfterAnnounce, afterDurable: await pendingWithdrawals() };

  // The scheduled sweep with nothing due: what every cron run pays
  const { retryTeamRosters } = await import('../../src/team-roster');
  const sweep = await measure(() => retryTeamRosters(env));

  // A team page's owner opening it: the host's `log/page` answer, once Home is known (warm)
  const cookie = await ownerCookie(handles[0]!, owner);
  const logPage = () => req(`${handles[0]!.page_url}_tendril/log/page`, { headers: { Cookie: cookie } }).then(async r => { if (!r.ok) throw new Error(`log/page ${r.status}`); return r.json(); });
  await logPage();
  const open = await measure(logPage);
  report('roster', {
    members, pages, setupMs,
    firstCut: { ms: first.ms, d1: first.d1, signatures: first.signatures },
    announce: { ms: announce.ms, answeredMs, d1: announce.d1, d1Top: announce.d1Top, doRequests: announce.doRequests, doRequestsTotal: announce.doRequestsTotal, signatures: announce.signatures, verifications: announce.verifications, signed: announce.signed },
    moved, durable, withdrawals,
    sweep: { d1: sweep.d1, doRequestsTotal: sweep.doRequestsTotal },
    logPage: { ms: open.ms, d1: open.d1, doRequests: open.doRequests },
  });
  return { home, teamId, slug, pageIds, rosterLogId };
}

// --- Central access: the host's keyring seals page keys to the members that lack them ---

async function deliveryScenario(members: number) {
  const h = await create();
  const owner = createLogIdentity();
  // Each member device signs in as its own account
  const devices = Array.from({ length: members }, (_, i) => ({ keys: createLogIdentity(), accountId: `${i}-${crypto.randomUUID()}` }));
  const setup0 = performance.now();
  await inDO(h.id, async t => {
    const { keyringPublicKeys } = await import('../../src/log-service');
    const { session, logId, group, key } = await ownPrivateLog(t, owner, h.account!);
    session.setGroupKey(group, 1, key);
    // The central keyring, with its lockbox, and the members (no lockboxes: the keyring seals them)
    const secret = HEX(crypto.getRandomValues(new Uint8Array(32)));
    const keys = await keyringPublicKeys(secret, logId);
    const box = await sealGroupLockbox({ logId, group, epoch: 1, epochKey: key, recipientPublicKeyHex: keys.publicKeyHex, recipientWrapPublicKey: Uint8Array.from(keys.wrapKeyHex.match(/../gu)!, b => parseInt(b, 16)) });
    await submit(session, [
      { relation: 'admit', principalHex: keys.publicKeyHex, keyringScope: 'central' },
        { relation: 'grant', subject: deviceSubjectOf(keys.publicKeyHex), role: 'courier', target: 'page' },
      { relation: 'member_wrap_key', principalHex: keys.publicKeyHex, wrapKeyHex: keys.wrapKeyHex },
    ], [box]);
    for (let i = 0; i < devices.length; i += 40) {
      await submit(session, devices.slice(i, i + 40).flatMap(d => [
        { relation: 'admit', principalHex: d.keys.publicKeyHex, role: 'writer', accountId: d.accountId },
        { relation: 'member_wrap_key', principalHex: d.keys.publicKeyHex, wrapKeyHex: HEX(d.keys.wrapPublicKey) },
      ]));
    }
    t.db.set('central_access', { state: 'on', logId, secret, keyring: keys.publicKeyHex, wrapKey: keys.wrapKeyHex });
    (globalThis as Record<string, unknown>)[`benchOwner:${h.id}`] = session;
  });
  const setupMs = Math.round(performance.now() - setup0);
  await countServiceCalls(h.id);
  const deliver = () => inDO(h.id, async t => (await import('../../src/central-access')).deliverCentralKeys(t));
  // Cold: every member lacks its lockbox
  const cold = await measure(deliver);
  const coldCalls = await serviceCalls(h.id);
  // Nothing missing: an authority change that needs no key (what most changes are)
  const idle = await measure(deliver);
  const idleCalls = await serviceCalls(h.id);
  // One more member joins
  const newcomer = createLogIdentity();
  await inDO(h.id, async t => {
    const record = t.db.get('central_access', null);
    t.db.del('central_access');
    await submit((globalThis as Record<string, unknown>)[`benchOwner:${h.id}`] as LogSession, [
      { relation: 'admit', principalHex: newcomer.publicKeyHex, role: 'writer', accountId: 'newcomer' },
      { relation: 'member_wrap_key', principalHex: newcomer.publicKeyHex, wrapKeyHex: HEX(newcomer.wrapPublicKey) },
    ]);
    t.db.set('central_access', record);
  });
  await serviceCalls(h.id);
  const one = await measure(deliver);
  const oneCalls = await serviceCalls(h.id);
  report('delivery', {
    members, setupMs,
    cold: { sealed: cold.value, ms: cold.ms, signatures: cold.signatures, verifications: cold.verifications, calls: coldCalls },
    idle: { sealed: idle.value, ms: idle.ms, signatures: idle.signatures, verifications: idle.verifications, calls: idleCalls },
    join: { sealed: one.value, ms: one.ms, signatures: one.signatures, verifications: one.verifications, calls: oneCalls },
  });
}

// --- A page's `log/page` answer for its owner (the host's part of every open) ---

async function ownerCookie(p: Handle, account: string): Promise<string> {
  const raw = `bench-${crypto.randomUUID()}`;
  const now = Date.now();
  await env.ACCOUNTS.prepare('INSERT INTO sessions (hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)').bind(await sha256Hex(raw), account, now, now + 86_400_000).run();
  const key = new URL(p.page_url).pathname.split('/')[2];
  const redirect = await req(`/auth/page?tendril=${p.id}&key=${key}`, { headers: { Cookie: `__Host-tendriller=${raw}` }, redirect: 'manual' });
  const session = await req(redirect.headers.get('Location')!, { redirect: 'manual', headers: { Cookie: `__Host-tendriller=${raw}` } });
  return session.headers.get('Set-Cookie')!.split(';')[0]!;
}

// A bench makes hundreds of pages a minute: the creation limits are the service's, not the bench's
Object.assign(env, { CREATE_RATE: undefined, PUBLIC_CREATIONS_PER_HOUR: '100000', PUBLIC_UNCLAIMED_CAP: '100000' });

const scenarios = (inject('benchScenarios') || 'roster:100x10').split(',');
for (const spec of scenarios) {
  const [kind, scale = ''] = spec.split(':');
  const [a = 0, b = 0] = scale.split('x').map(Number);
  // `roster:100x100:fail30`: 30% of the pages lose their push
  const failPercent = Number(/^fail(\d+)$/u.exec(spec.split(':')[2] ?? '')?.[1] ?? 0);
  const run = (name: string, fn: () => Promise<unknown>) => it(name, async ({ task }) => {
    results = [];
    await fn();
    (task.meta as Record<string, unknown>).bench = results;
  }, 1_800_000);
  if (kind === 'roster') run(`roster announce, ${a} members, ${b} pages${failPercent ? `, ${failPercent}% of pushes lost` : ''}`, () => rosterScenario(a, b, failPercent));
  if (kind === 'delivery') run(`central key delivery, ${a} members`, () => deliveryScenario(a));
}
