#!/usr/bin/env node
// Home and team-roster scale bench: what a membership change, a page open and a trusted contact's
// listing cost at 10x more members, pages and Homes.
//
// Session side (in process, Chronolog's log service in memory; every host call counted):
//   - home-publish: Home's list of N people changes by one person. Entries Home publishes, bytes
//     sent, and what a following page reads and writes to move to the new cut (or reads when its cut
//     is current, as every open does).
//   - home-roster: building Home's roster (`homeRoster`) and its grants with N people on Home.
//   - page-open: a page that follows Home and its team's roster, with central access and Home's
//     keyring, opened again on the same device (warm): host requests by route.
//   - guardians: a trusted contact's status with K guarded Homes and no recovery request: host requests.
// Server side (`server/test/bench/home-scale.bench.ts` under workerd, unless --no-server):
//   - roster: one member leaves a team of N members whose roster M pages follow: Durable Object
//     requests, D1 statements and signatures (by what was signed) of the announce, the member's
//     session withdrawals (riding in Home's push: pending only where a push was lost, until Home's
//     retry), the scheduled sweep, and the page owner's `log/page` answer.
//   - delivery: the host's central keyring seals page keys to N members (cold, nothing missing,
//     one newcomer): Log Service calls, lockboxes sealed, signature checks.
//
// Counters are deterministic; each budget is an absolute ceiling or a ratio between N and 10N, so
// the gate holds on a loaded machine. Wall times are reported, and gated only under generous bounds.
//
//   - durable moves: in `roster:100x100:fail30` (and `--wide`'s 1,000 x 200) some pushes are lost;
//     every page must still reach the cut through Home's object alarm, in counted rounds.
//
//   node scripts/bench/home-scale.ts [--assert] [--out FILE] [--no-server] [--quick] [--wide]
import { spawnSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { bytesToHex } from '@chronolog/peer-session';
import {
  LogApplicationSession,
  LogService,
  LogSession,
  MemoryBytesStore,
  createLog,
  createLogIdentity,
  createLogServiceHandler,
  decodeLogValue,
  encodeLogWire,
  generateEpochKey,
  groupEpoch,
} from '@chronolog/peer-session/log-service';
import { openLogPage } from '../../session/log-page.ts';
import { followHomeDelegation, homeDelegationGrants, watchHomeDelegation } from '../../session/log-home-delegation.ts';
import { homeRoster } from '../../session/log-home.ts';
import { homeGuardianExtensions } from '../../session/log-home-guardians.ts';
import { homeSealSlot } from '../test/helpers/home-seal.ts';
import { fake } from '../test/helpers/fake.ts';

type ServiceMethodMap = Record<string, (...args: unknown[]) => Promise<unknown>>;
const methods = (service: object): ServiceMethodMap => service as ServiceMethodMap;

interface CallCounter {
  n: number;
  sent: number;
  received: number;
}

interface RosterServerEntry {
  scenario: 'roster';
  members: number;
  pages: number;
  moved: number;
  durable: { noted: number; failed: number; unanswered: number; behind: number; rounds: number };
  announce: {
    doRequests: Record<string, number>;
    doRequestsTotal: number;
    signatures: number;
    verifications: number;
    d1: number;
    ms: number;
  };
  withdrawals?: { afterAnnounce: number; afterDurable: number };
  sweep: { d1: number; doRequestsTotal: number };
  logPage: { d1: number };
}

interface DeliveryServerEntry {
  scenario: 'delivery';
  members: number;
  cold: { sealed: number; calls: Record<string, number> };
  idle: { sealed: number; calls: Record<string, number> };
  join: { sealed: number; calls: Record<string, number>; verifications: number };
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const { values } = parseArgs({
  options: {
    assert: { type: 'boolean', default: false },
    out: { type: 'string' },
    server: { type: 'boolean', default: true },
    quick: { type: 'boolean', default: false },
    wide: { type: 'boolean', default: false },
  },
  allowNegative: true,
});

/** A log service whose every call is counted, with the wire bytes of its arguments and answers. */
function countedService() {
  const service = new LogService({ identity: createLogIdentity(), origins: (origin: string) => origin.endsWith('.test'), store: new MemoryBytesStore() });
  const calls: Record<string, CallCounter> = {};
  const api = new Proxy(service, {
    get(target, prop) {
      const value = (target as unknown as Record<PropertyKey, unknown>)[prop];
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return async (...args: unknown[]) => {
        const out = await value.apply(target, args);
        const c = (calls[prop] ??= { n: 0, sent: 0, received: 0 });
        c.n += 1;
        c.sent += encodeLogWire(args).length;
        c.received += out === undefined ? 0 : encodeLogWire(out).length;
        return out;
      };
    },
  });
  return {
    service,
    api,
    calls,
    reset: () => {
      for (const k of Object.keys(calls)) delete calls[k];
    },
  };
}

const total = (calls: Record<string, CallCounter>, key: keyof CallCounter): number =>
  Object.values(calls).reduce((n, c) => n + c[key], 0);
const ids = (n: number): string[] => Array.from({ length: n }, (_, i) => `acct${String(i).padStart(6, '0')}`);

/** A log on `service` with one public domain whose owner may bind (a Home, a page): its owner's application session. */
async function ownedLog(service: LogService, { accountId = 'acct:owner', domain = 'home' } = {}) {
  const owner = createLogIdentity();
  const genesis = await createLog(service, {
    // Signed-in accounts write by default (createLog's default grants)
    creator: owner,
    creatorAccountId: accountId,
    domains: [{ domain, privacy: { content: 'public' }, isDefaultDomain: true, topics: [domain] }],
  });
  const app = await LogApplicationSession.open({ genesis, identity: owner, host: service, store: new MemoryBytesStore(), syncIntervalMs: 0 });
  await app.sync();
  return { app, owner };
}

// --- home-publish: one person more and one fewer on a Home of N people ---

async function homePublish(n: number) {
  const home = countedService();
  const { app: homeApp } = await ownedLog(home.api);
  let grants = ids(n).map((accountId, i) => ({ accountId, role: i % 7 === 0 ? 'admin' : 'writer' }));
  const watch = watchHomeDelegation(homeApp, () => grants, { delayMs: 3_600_000 });
  await watch.flush();
  // A page that follows Home (declares Home as an authority source and grants `from:home/*`)
  const page = countedService();
  const { app: pageApp } = await ownedLog(page.api, { domain: 'notes' });
  await pageApp.setSource('home', { logId: homeApp.logId });
  await pageApp.grant({ subject: 'from:home/admin', role: 'admin', target: 'page' });
  await pageApp.grant({ subject: 'from:home/writer', role: 'writer', target: 'page' });

  grants = [...grants.slice(1), { accountId: 'acct:newcomer', role: 'writer' }].sort((a, b) => (a.accountId < b.accountId ? -1 : 1));
  home.reset();
  const t0 = performance.now();
  await watch.flush();
  const publishMs = performance.now() - t0;
  const publish = { ...structuredClone(home.calls) };
  home.reset();
  page.reset();
  const t1 = performance.now();
  const moved = await followHomeDelegation(pageApp, home.api);
  const followMs = performance.now() - t1;
  const follow = { source: structuredClone(home.calls), page: structuredClone(page.calls) };
  home.reset();
  const current = await followHomeDelegation(pageApp, home.api);
  const idle = structuredClone(home.calls);
  const imported = pageApp.sources().find((s: { name: string }) => s.name === 'home');
  watch.stop();
  await homeApp.close();
  await pageApp.close();
  return {
    n,
    publish: { calls: publish, bytesSent: total(publish, 'sent'), bytesReceived: total(publish, 'received'), ms: Math.round(publishMs) },
    follow: {
      moved: moved?.moved === true,
      grants: imported ? grants.length : 0,
      bytesRead: total(follow.source, 'received'),
      factBytes: follow.page.submitAuthorityFact?.sent ?? follow.page.submitEntries?.sent ?? 0,
      facts: follow.page.submitAuthorityFact?.n ?? follow.page.submitEntries?.n ?? 0,
      ms: Math.round(followMs),
    },
    current: { moved: current?.moved === true, bytesRead: total(idle, 'received'), calls: Object.values(idle).reduce((a, c) => a + c.n, 0) },
  };
}

// --- home-roster: Home's roster and grants with N people holding a Home device ---

async function homeRosterCost(n: number) {
  const { service } = countedService();
  const { app } = await ownedLog(service);
  const people = ids(n);
  for (let i = 0; i < people.length; i += 40) {
    const res = (await app.session.submitAuthority(
      people.slice(i, i + 40).flatMap((accountId) => [
        { relation: 'admit', principalHex: createLogIdentity().publicKeyHex, role: 'writer', accountId },
      ]),
    )) as { ok: boolean; code?: string };
    if (!res.ok) throw new Error(`admit refused: ${res.code}`);
  }
  await app.sync();
  const runs: number[] = [];
  let grants: unknown[] = [];
  for (let i = 0; i < 5; i++) {
    const t0 = performance.now();
    grants = homeDelegationGrants(homeRoster(app, {}));
    runs.push(performance.now() - t0);
  }
  await app.close();
  runs.sort((a, b) => a - b);
  return { n, grants: grants.length, medianMs: Math.round(runs[2] * 100) / 100 };
}

// --- page-open: a page that follows Home and its team's roster, opened warm ---

const imports = {
  'app/notes': 'export default { reduce(state, tx) { return { ok: true, state: [...(Array.isArray(state) ? state : []), tx.payload.arguments] }; }, query(state) { return state; } };',
};
const topics = { notes: { module: 'app/notes', initialState: [] } };

async function pageOpen() {
  // Home's log and the team's roster log, on Home's service
  const home = countedService();
  const { app: homeApp } = await ownedLog(home.api);
  const rosterKeyring = createLogIdentity();
  const rosterLogId = (
    await createLog(home.api, {
      creator: rosterKeyring,
      creatorAccountId: 'host:team-roster',
      domains: [{ domain: 'roster', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['roster'] }],
      grants: [{ subject: '@signed-in', role: 'reader', target: 'page' }],
    })
  ).logId;
  const roster = new LogSession({ logId: rosterLogId, identity: rosterKeyring, host: home.api, domains: [] });
  await roster.bootFromHost();
  await roster.submitAuthority(ids(50).map((accountId) => ({ relation: 'grant', subject: `acct:${accountId}`, role: 'writer', target: 'page' })));

  // The page's host: its log service, its answers for the owner, and its routes to Home's logs
  const owner = 'acct:owner';
  const sequencer = createLogIdentity();
  const service = new LogService({ identity: sequencer, origins: (origin: string) => origin.endsWith('.test'), store: new MemoryBytesStore() });
  const handler = createLogServiceHandler({ call: (m: string, a: unknown[]) => methods(service)[m](...a) }, { prefix: '/_tendril/log' });
  const homeRoute = createLogServiceHandler({ call: (m: string, a: unknown[]) => methods(home.api)[m](...a) }, { prefix: '/_tendril/log/home' });
  const rosterRoute = createLogServiceHandler({ call: (m: string, a: unknown[]) => methods(home.api)[m](...a) }, { prefix: '/_tendril/log/roster' });
  const central = createLogIdentity();
  const inbox = bytesToHex(createLogIdentity().wrapPublicKey);
  let logId: string | null = null;
  let definitionDigest: string | null = null;
  const seal = homeSealSlot();
  const requests: Record<string, number> = {};
  const fetchFn: typeof globalThis.fetch = async (input, init = {}) => {
    const request = new Request(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url, init);
    const path = new URL(request.url).pathname.replace(/^\/_tendril\/log\/?/u, '') || 'page';
    requests[path] = (requests[path] ?? 0) + 1;
    if (path === 'page') {
      return Response.json({
        logId,
        issuerPublicKeyHex: sequencer.publicKeyHex,
        anchorKeyHex: sequencer.publicKeyHex,
        finality: 'host',
        accountId: owner,
        role: 'owner',
        agents: [],
        hosted: [],
        homeInbox: inbox,
        homeLogId: homeApp.logId,
        rosterLogId,
        centralAccess: { keyring: central.publicKeyHex, wrapKey: bytesToHex(central.wrapPublicKey) },
        homeSeal: seal.hint(),
        ...(definitionDigest ? { definitionDigest } : {}),
      });
    }
    if (path === 'home-seal') return seal.respond(request);
    // As server/src/log-definition.ts keeps it: the digest of the stated definition's JSON
    if (path === 'definition') {
      const body = (await request.json()) as { definition: unknown };
      definitionDigest = await digest(JSON.stringify(body.definition));
      return Response.json({ stated: true });
    }
    if (path === 'attest') {
      const body = (await request.json()) as { deviceHex: string };
      return Response.json(service.issueJoinAttestation(logId!, { deviceHex: body.deviceHex, accountId: owner, issuedAtMs: Date.now() }));
    }
    if (path.startsWith('home/')) return (await homeRoute(request)) ?? Response.json({ error: 'not_found' }, { status: 404 });
    if (path.startsWith('roster/')) return (await rosterRoute(request)) ?? Response.json({ error: 'not_found' }, { status: 404 });
    // Home's seal comes with the request that makes the log
    const res = (await handler(await seal.request(request))) ?? Response.json({ error: 'not_found' }, { status: 404 });
    if (path === 'openLog' && res.ok) {
      const decoded = decodeLogValue(new Uint8Array(await res.clone().arrayBuffer())) as { result?: { logId?: string } } | null;
      logId = decoded?.result?.logId ?? logId;
    }
    return res;
  };
  const store = new MemoryBytesStore();
  const open = () =>
    openLogPage({
      base: 'https://page.test/',
      store,
      imports,
      topics,
      fetch: fetchFn,
      signals: false,
      syncIntervalMs: 0,
      definition: { id: 'bench', version: '1', commands: {}, queries: {} },
    });
  // The open returns before its housekeeping (roles, Home and roster cuts, the stated definition):
  // `background` resolves once that is done, with the steps that failed
  const first = await open();
  const firstFailures = (await first.background).failures;
  const following = first.app.sources().map((s: { name: string }) => s.name).sort();
  await first.app.close();
  for (const k of Object.keys(requests)) delete requests[k];
  const t0 = performance.now();
  const warm = await open();
  const ms = performance.now() - t0;
  // A warm open's host requests: those before it returns and those of its housekeeping
  const warmFailures = (await warm.background).failures;
  await warm.app.close();
  await homeApp.close();
  return {
    following,
    failures: [...firstFailures, ...warmFailures],
    warm: { requests: { ...requests }, total: Object.values(requests).reduce((a, b) => a + b, 0), ms: Math.round(ms) },
  };
}

async function digest(text: string): Promise<string> {
  return bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))));
}

// --- guardians: a contact's status with K guarded Homes, none asking for help ---

async function guardians(k: number) {
  const homes: Array<{ homeId: string; owner: string; acceptedAt: number; logId: string; listed: boolean; pending: number }> = [];
  const services = new Map<string, (req: Request) => Promise<Response>>();
  for (let i = 0; i < k; i++) {
    const service = new LogService({ identity: createLogIdentity(), origins: (origin: string) => origin.endsWith('.test'), store: new MemoryBytesStore() });
    const owner = createLogIdentity();
    const group = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
    const genesis = await createLog(service, {
      creator: owner,
      creatorAccountId: `owner-${i}`,
      domains: [{ domain: 'home', privacy: { content: { group } }, isDefaultDomain: true, topics: ['homeAccess'] }],
      initialGroups: [groupEpoch(group, generateEpochKey())],
    });
    const homeId = `home${String.fromCharCode(97 + (i % 26))}${'abcdefg'.slice(0, 7)}${String.fromCharCode(97 + (Math.floor(i / 26) % 26))}`.slice(0, 12);
    const homeHandler = createLogServiceHandler({ call: (m: string, a: unknown[]) => methods(service)[m](...a) }, { prefix: `/_tendril/account/guarding/${homeId}/log` });
    services.set(homeId, async (req) => (await homeHandler(req)) ?? Response.json({ error: 'not_found' }, { status: 404 }));
    homes.push({ homeId, owner: `owner-${i}@example.com`, acceptedAt: i, logId: genesis.logId, listed: false, pending: 0 });
  }
  const { service } = countedService();
  const { app } = await ownedLog(service);
  const secret = bytesToHex(crypto.getRandomValues(new Uint8Array(32)));
  const requests: Record<string, number> = {};
  const route = {
    fetch: async (input: string | Request, init: RequestInit = {}) => {
      const request = new Request(typeof input === 'string' ? input : input.url, init);
      const path = new URL(request.url).pathname;
      requests.log = (requests.log ?? 0) + 1;
      const homeId = /guarding\/([a-z]{12})\//u.exec(path)?.[1];
      return (await services.get(homeId!)!(request)) ?? Response.json({ error: 'not_found' }, { status: 404 });
    },
    logUrl: (homeId: string) => `https://own.home.test/_tendril/account/guarding/${homeId}/log`,
    async json(path: string) {
      requests[path] = (requests[path] ?? 0) + 1;
      if (path === 'guardians') return { contacts: [], incoming: [], guarding: homes, key: null };
      return {};
    },
  };
  const ext = homeGuardianExtensions(app, {
    links: () => ({ '36edb4ddf7fe57c6a3afebc49219e834fab2ac0b8650ed5388219a5b0b33de10': fake({ secret }) }),
    accessHolder: () => {},
    route: route as Parameters<typeof homeGuardianExtensions>[1]['route'],
  });
  const t0 = performance.now();
  const status = (await ext.methods['homeGuardians.status']()) as { guarding: unknown[] };
  const ms = performance.now() - t0;
  app.signal?.dispatchEvent?.(new Event('abort'));
  await app.close();
  return { k, homes: status.guarding.length, requests: { ...requests }, total: Object.values(requests).reduce((a, b) => a + b, 0), ms: Math.round(ms) };
}

// --- Server side: the workerd bench ---

async function serverBench(scenarios: string[]) {
  const out = join(root, 'test-results', 'bench', `home-scale-server-${process.pid}.json`);
  await mkdir(dirname(out), { recursive: true });
  const run = spawnSync('npx', ['vitest', 'run', '--config', 'vitest.bench.config.ts', '--reporter=json', `--outputFile=${out}`], {
    cwd: join(root, 'server'),
    env: { ...process.env, BENCH_SCENARIOS: scenarios.join(',') },
    stdio: ['ignore', 'ignore', 'inherit'],
    timeout: 3_600_000,
  });
  const report = JSON.parse(await readFile(out, 'utf8').catch(() => '{"testResults":[]}')) as {
    testResults?: Array<{
      assertionResults?: Array<{ status: string; title: string; failureMessages?: string[]; meta?: { bench?: Array<RosterServerEntry | DeliveryServerEntry> } }>;
    }>;
  };
  await rm(out, { force: true });
  const results: Array<RosterServerEntry | DeliveryServerEntry> = [];
  const failures: string[] = [];
  for (const file of report.testResults ?? []) {
    for (const a of file.assertionResults ?? []) {
      if (a.status !== 'passed') failures.push(`${a.title}: ${(a.failureMessages ?? []).join('\n').slice(0, 2000)}`);
      results.push(...(a.meta?.bench ?? []));
    }
  }
  if (run.status !== 0 && failures.length === 0) failures.push(`vitest exited ${run.status}`);
  return { results, failures };
}

interface HomeScaleResult {
  startedAt: string;
  homePublish: Array<Awaited<ReturnType<typeof homePublish>>>;
  homeRoster: Array<Awaited<ReturnType<typeof homeRosterCost>>>;
  guardians: Array<Awaited<ReturnType<typeof guardians>>>;
  pageOpen?: Awaited<ReturnType<typeof pageOpen>>;
  server?: { roster: RosterServerEntry[]; delivery: DeliveryServerEntry[]; failures: string[] };
  violations?: string[];
}

// --- Budgets ---

const ratio = (big: number, small: number): number => big / Math.max(small, 1);

function gate(r: HomeScaleResult): string[] {
  const v: string[] = [];
  const check = (ok: boolean, message: string): void => { if (!ok) v.push(message); };
  const [p100, p1000] = [r.homePublish[0], r.homePublish.at(-1)!];
  for (const p of r.homePublish) {
    // One person in, one out: Home publishes the change, not its list. Chronolog batch5 publishes a
    // view in two signed requests (draftExportedView, then publishExportedView carrying the cut Home
    // signs over the drafted root): three ML-DSA-65 signatures with their signer keys, 23,054 bytes on
    // the wire (7,239 per request, 8,576 for the cut) whatever the change; the publish sends 23,648
    // bytes at N=100 and N=1000 alike. The budget is that fixed cost and a few hundred bytes, so a
    // change that grows what Home sends for two people fails here.
    // 24,000 before Chronolog 0.3.7, which reads the latest cut and syncs before it publishes (who may
    // sign), 336 bytes more; back to 24,000 with Chronolog 0.4.0.
    check(p.publish.bytesSent < 24_100, `home-publish N=${p.n}: Home sent ${p.publish.bytesSent} bytes for a change of two people (budget 24,100)`);
    // Chronolog 0.4+ uses Home's authority state directly (docs/SHOWN.md §1) rather than exporting
    // a view and submitting a separate import fact, so 0 or 1 facts are both within budget.
    check(p.follow.facts <= 1, `home-publish N=${p.n}: a following page moved in ${p.follow.facts} facts (budget <=1)`);
    check(p.follow.factBytes < 32_000, `home-publish N=${p.n}: the page's import fact is ${p.follow.factBytes} bytes (budget 32,000)`);
    check(p.follow.bytesRead < 48_000, `home-publish N=${p.n}: the page read ${p.follow.bytesRead} bytes of Home's view to move (budget 48,000)`);
    check(!p.current.moved && p.current.calls <= 1 && p.current.bytesRead < 24_000, `home-publish N=${p.n}: a current page read ${p.current.bytesRead} bytes in ${p.current.calls} calls (budget 1 call, 24,000 bytes)`);
  }
  check(ratio(p1000.publish.bytesSent, p100.publish.bytesSent) < 1.5, `home-publish: Home's bytes grow ${ratio(p1000.publish.bytesSent, p100.publish.bytesSent).toFixed(1)}x from N=${p100.n} to N=${p1000.n} (budget 1.5x)`);
  check(ratio(p1000.follow.bytesRead, p100.follow.bytesRead) < 1.5, `home-publish: a page's read grows ${ratio(p1000.follow.bytesRead, p100.follow.bytesRead).toFixed(1)}x (budget 1.5x)`);
  const [h100, h1000] = [r.homeRoster[0], r.homeRoster.at(-1)!];
  check(h1000.grants === h1000.n + 1, `home-roster N=${h1000.n}: ${h1000.grants} grants (every person and the owner expected)`);
  check(h1000.medianMs < 2_000, `home-roster N=${h1000.n}: ${h1000.medianMs} ms (budget 2,000 ms)`);
  check(ratio(h1000.medianMs, h100.medianMs) < 40, `home-roster: ${ratio(h1000.medianMs, h100.medianMs).toFixed(1)}x from N=${h100.n} to N=${h1000.n} (budget 40x, linear is 10x)`);
  if (r.pageOpen) {
    check(r.pageOpen.failures.length === 0, `page-open: housekeeping failed: ${JSON.stringify(r.pageOpen.failures)}`);
    check(r.pageOpen.following.join(',') === 'home,roster', `page-open: the page follows ${r.pageOpen.following.join(',') || 'nothing'}`);
    check(r.pageOpen.warm.total <= 12, `page-open: a warm open made ${r.pageOpen.warm.total} host requests (budget 12): ${JSON.stringify(r.pageOpen.warm.requests)}`);
    for (const route of ['home-seal', 'definition']) {
      check(!r.pageOpen.warm.requests[route], `page-open: a warm open asked ${route} (the log/page answer tells whether it changed)`);
    }
  }
  const [g10, g100] = [r.guardians[0], r.guardians.at(-1)!];
  check(g100.total <= 2 && g10.total <= 2, `guardians: a status with ${g100.k} guarded Homes made ${g100.total} host requests (budget 2)`);
  for (const s of r.server?.roster ?? []) {
    check(s.moved === s.pages, `roster ${s.members}x${s.pages}: ${s.moved} of ${s.pages} pages moved to the new cut`);
    // Pages whose push Home noted as unanswered converge through its alarm, in counted rounds, with nobody
    // online: those lost here on purpose, and on a stalled machine any that answered after Home's 5 seconds
    check(s.durable.noted === s.durable.failed, `roster ${s.members}x${s.pages}: Home noted ${s.durable.noted} of ${s.durable.failed} lost pushes`);
    if (s.durable.unanswered) {
      check(s.durable.behind === 0 && s.durable.rounds <= 2, `roster ${s.members}x${s.pages}: ${s.durable.unanswered} unanswered pushes left ${s.durable.behind} pages behind after ${s.durable.rounds} alarm rounds (budget 2)`);
    }
    check(!s.announce.doRequests['/home-delegation/read'], `roster ${s.members}x${s.pages}: pages called Home back ${s.announce.doRequests['/home-delegation/read']} times (the push carries the change)`);
    check(s.announce.doRequestsTotal <= 2 + s.pages, `roster ${s.members}x${s.pages}: ${s.announce.doRequestsTotal} object requests (budget 2 + 1 per page: the push, which carries the session withdrawal)`);
    // A page signs (and its log checks) its own import fact; the roster's cut is checked once for all
    // of them, and a change that only took people away boots no keyring to deliver keys
    check(s.announce.signatures <= 4 + s.pages && s.announce.verifications <= 4 + s.pages, `roster ${s.members}x${s.pages}: ${s.announce.signatures} signatures, ${s.announce.verifications} checks (budget 4 + 1 per page each: the page's import fact)`);
    // Home reads the withdrawals for every page at once, acknowledges them in one statement and
    // writes the pages' DO usage with its own: no statement per page
    check(s.announce.d1 <= 24, `roster ${s.members}x${s.pages}: ${s.announce.d1} D1 statements (budget 24, none per page)`);
    check(
      s.withdrawals?.afterAnnounce === s.durable.unanswered && s.withdrawals?.afterDurable === 0,
      `roster ${s.members}x${s.pages}: ${s.withdrawals?.afterAnnounce} session withdrawals pending after the announce (${s.durable.unanswered} pushes unanswered), ${s.withdrawals?.afterDurable} after Home's retries (budget 0)`,
    );
    check(s.announce.ms < 60_000 + s.pages * 1_000, `roster ${s.members}x${s.pages}: ${s.announce.ms} ms (budget ${60_000 + s.pages * 1_000} ms)`);
    check(s.sweep.d1 <= 2 && s.sweep.doRequestsTotal === 0, `roster ${s.members}x${s.pages}: an idle sweep made ${s.sweep.d1} D1 statements, ${s.sweep.doRequestsTotal} object requests`);
    check(s.logPage.d1 <= 8, `roster ${s.members}x${s.pages}: log/page made ${s.logPage.d1} D1 statements (budget 8)`);
  }
  const rosters = r.server?.roster ?? [];
  const byScale = (m: number, p: number): RosterServerEntry | undefined => rosters.find((s) => s.members === m && s.pages === p);
  const [small, wide, deep] = [byScale(100, 10), byScale(1000, 10), byScale(100, 100)];
  if (small && wide) {
    check(ratio(wide.announce.d1, small.announce.d1) < 1.5, `roster: D1 statements grow ${ratio(wide.announce.d1, small.announce.d1).toFixed(1)}x from 100 to 1,000 members (budget 1.5x)`);
    check(ratio(wide.announce.verifications, small.announce.verifications) < 1.5, `roster: signature checks grow ${ratio(wide.announce.verifications, small.announce.verifications).toFixed(1)}x from 100 to 1,000 members (budget 1.5x)`);
  }
  if (small && deep) {
    check(ratio(deep.announce.verifications, small.announce.verifications) < 15, `roster: signature checks grow ${ratio(deep.announce.verifications, small.announce.verifications).toFixed(1)}x from 10 to 100 pages (budget 15x)`);
  }
  for (const d of r.server?.delivery ?? []) {
    check(d.cold.sealed === d.members, `delivery N=${d.members}: sealed ${d.cold.sealed} of ${d.members} missing lockboxes`);
    check(d.idle.sealed === 0 && d.join.sealed === 1, `delivery N=${d.members}: sealed ${d.idle.sealed} with nothing missing, ${d.join.sealed} for one newcomer`);
    const asks = (c: Record<string, number>): number => (c.fetchLockbox ?? 0) + (c.lockboxPresence ?? 0);
    check(asks(d.cold.calls) <= 2 && asks(d.idle.calls) <= 1 && asks(d.join.calls) <= 1, `delivery N=${d.members}: ${asks(d.cold.calls)}/${asks(d.idle.calls)}/${asks(d.join.calls)} lockbox lookups (cold/idle/newcomer; budget 2/1/1)`);
    check(!d.idle.calls.boot && !d.idle.calls.pullAfter, `delivery N=${d.members}: a run with nothing missing booted a session`);
  }
  const deliveries = r.server?.delivery ?? [];
  if (deliveries.length >= 2) {
    const [d100, d1000] = [deliveries[0], deliveries.at(-1)!];
    check(ratio(d1000.join.verifications, d100.join.verifications) < 2, `delivery: a newcomer's signature checks grow ${ratio(d1000.join.verifications, d100.join.verifications).toFixed(1)}x from ${d100.members} to ${d1000.members} members (budget 2x)`);
  }
  for (const f of r.server?.failures ?? []) v.push(`server bench: ${f}`);
  return v;
}

// --- Run ---

const scales = values.quick ? [10, 100] : [100, 1000];
const result: HomeScaleResult = { startedAt: new Date().toISOString(), homePublish: [], homeRoster: [], guardians: [] };
for (const n of scales) result.homePublish.push(await homePublish(n));
for (const n of scales) result.homeRoster.push(await homeRosterCost(n));
result.pageOpen = await pageOpen();
for (const k of values.quick ? [3, 10] : [10, 100]) result.guardians.push(await guardians(k));
if (values.server) {
  const scenarios = values.quick
    ? ['roster:10x3:fail34', 'roster:100x3', 'delivery:20', 'delivery:100']
    : ['roster:100x10', 'roster:1000x10', 'roster:100x100:fail30', 'delivery:100', 'delivery:1000', ...(values.wide ? ['roster:1000x200:fail10'] : [])];
  const { results, failures } = await serverBench(scenarios);
  result.server = {
    roster: results.filter((x): x is RosterServerEntry => x.scenario === 'roster'),
    delivery: results.filter((x): x is DeliveryServerEntry => x.scenario === 'delivery'),
    failures,
  };
}
const violations = gate(result);
result.violations = violations;
console.log(JSON.stringify(result, null, 2));
if (values.out) {
  await mkdir(dirname(resolve(values.out)), { recursive: true });
  await writeFile(resolve(values.out), JSON.stringify(result, null, 2));
}
if (violations.length) console.error(`HOME_SCALE_BUDGETS:\n${violations.join('\n')}`);
if (values.assert && violations.length) process.exit(1);
