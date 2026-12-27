// Whole-computer forks in the window manager: a fork's record names a shared branch of the page
// log, so a fork link opens for anyone who can read the page. Each guard has a successful case and
// the nearest refused one. Then the
// same rules on a real page log: every replica alike, and a guest joins the recorded branch.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { bindPageTopics, pageLogDomains } from '../../session/log-page.ts';
import type { DomainLogGenesis } from '../../session/log-primitives.ts';
import { createBuiltinRuntime, createLog, createLogIdentity, LogApplicationSession, LogService, machineProvider, notaryPolicy, sqliteProvider } from '@chronolog/peer-session/log-service';
import { setGrant } from '../../session/log-grants.ts';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { imports, topics } from '../../docs/tutorial/templates/desktop/domain.ts';
import { fake } from './helpers/fake.ts';

interface WmForkEntry {
  id: string;
  name: string;
  branch: string;
  genesis: string;
  moment?: string;
  maker: string;
  author: string;
  at: number;
  opId: string;
}

interface WmState {
  forks: Record<string, WmForkEntry>;
}

interface WmResult {
  ok: boolean;
  code?: string;
  state: WmState;
}

interface WmReducer {
  reduce(state: WmState | null, tx: WmTx, ctx: WmCtx): WmResult;
  query(state: WmState | null, req: { query?: string; arguments?: Record<string, unknown> }, ctx?: WmCtx): { forkList: WmForkEntry[]; forks: Record<string, WmForkEntry> };
}

interface WmCtx {
  can(cap: string, who: string): boolean;
  topic(name: string): unknown;
}

interface WmTx {
  author: string;
  authorTimestampMs: number;
  opId: string;
  guest?: { account: null };
  payload: { command: string; arguments: Record<string, unknown> };
}

let loads = 0;
async function loadWm(): Promise<WmReducer> {
  const stub = `const defineApplicationReducer = spec => ({
    reduce: (state, tx, ctx) => {
      const cmd = tx?.payload?.command;
      const entry = spec.commands?.[cmd];
      if (!entry) return { ok: false, code: 'unknown_command' };
      return entry.run(state, tx.payload.arguments, tx, ctx);
    },
    query: (state, req, ctx) => spec.queries?.[req?.query ?? 'wm']?.run(state, req?.arguments ?? {}, ctx) ?? null,
  });`;
  const source = imports['app/wm'].replace("import { open as openImage } from 'chronolog:pages';", '')
    .replace("import { sha256 } from 'chronolog:crypto';", '')
    .replace("import { defineReducer as defineApplicationReducer } from 'chronolog/reducer';", stub);
  return ((await import(`data:text/javascript,${encodeURIComponent(`${source}\n// forks ${++loads}`)}`)) as { default: WmReducer }).default;
}

const ADMIN = 'a'.repeat(64), GUEST = 'b'.repeat(64), OTHER = 'c'.repeat(64), MEMBER = 'd'.repeat(64), MEMBER2 = 'e'.repeat(64);
const members = new Set([ADMIN, MEMBER, MEMBER2]);
const ctx = (): WmCtx => ({ can: (cap, who) => cap === 'administrator' && who === ADMIN, topic: () => undefined });
const tx = (author: string, command: string, args: Record<string, unknown> = {}, { guest = !members.has(author), at = 10_000 } = {}): WmTx => ({
  author, authorTimestampMs: at, opId: 'op-' + command, ...(guest ? { guest: { account: null } } : {}), payload: { command, arguments: args },
});
const hex = (n: number): string => n.toString(16).padStart(64, '0');
const fork = (id: string, n: number, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  id, name: 'Fork ' + id, branch: hex(n), genesis: JSON.stringify({ v: 1, logId: hex(n) }), ...extra,
});
const run = (wm: WmReducer, s: WmState | null, author: string, command: string, args: Record<string, unknown>): WmResult =>
  wm.reduce(s, tx(author, command, args), ctx());

const checks: Record<string, (wm: WmReducer) => Promise<void>> = {
  async record(wm) {
    let r = run(wm, null, MEMBER, 'recordFork', fork('f1', 1, { moment: hex(99) }));
    assert.equal(r.ok, true, r.code);
    let s = r.state;
    assert.deepEqual(s.forks.f1, { id: 'f1', name: 'Fork f1', branch: hex(1), genesis: JSON.stringify({ v: 1, logId: hex(1) }), moment: hex(99), maker: MEMBER, author: MEMBER, at: 10_000, opId: 'op-recordFork' });
    assert.deepEqual(wm.query(s, { query: 'wm', arguments: {} }).forkList.map(f => f.id), ['f1']);
    // Nearest refused: a genesis for another branch, a bad name, a taken id
    assert.equal(run(wm, s, MEMBER, 'recordFork', { ...fork('f2', 2), genesis: JSON.stringify({ v: 1, logId: hex(3) }) }).code, 'wm:invalid_fork', 'a fork names the branch its genesis commits to');
    assert.equal(run(wm, s, MEMBER, 'recordFork', { ...fork('f2', 2), name: '  ' }).code, 'wm:invalid_fork');
    assert.equal(run(wm, s, MEMBER, 'recordFork', { ...fork('f2', 2), genesis: JSON.stringify({ v: 1, logId: hex(2), pad: 'x'.repeat(66_000) }) }).code, 'wm:invalid_fork', 'a fork record stays small');
    assert.equal(run(wm, s, OTHER, 'recordFork', fork('f1', 5)).code, 'wm:fork_exists', 'a fork id is never taken over');
    // A guest keeps two forks; a member eight; an administrator is bound only by the list's sixteen
    for (const n of [10, 11]) { r = run(wm, s, GUEST, 'recordFork', fork('g' + n, n)); assert.equal(r.ok, true, r.code); s = r.state; }
    assert.equal(run(wm, s, GUEST, 'recordFork', fork('g12', 12)).code, 'wm:fork_limit', 'a guest keeps at most two forks');
    for (let n = 20; n < 27; n++) { r = run(wm, s, MEMBER, 'recordFork', fork('m' + n, n)); assert.equal(r.ok, true, r.code); s = r.state; }
    assert.equal(run(wm, s, MEMBER, 'recordFork', fork('m27', 27)).code, 'wm:fork_limit', 'a member keeps at most eight forks');
    for (let n = 30; n < 36; n++) { r = run(wm, s, ADMIN, 'recordFork', fork('a' + n, n)); assert.equal(r.ok, true, r.code); s = r.state; }
    assert.equal(Object.keys(s.forks).length, 16);
    assert.equal(run(wm, s, ADMIN, 'recordFork', fork('a36', 36)).code, 'wm:fork_limit', 'the fork list holds at most sixteen');
    // The list never evicts: everything recorded is still there
    assert.equal(Object.keys(run(wm, s, MEMBER2, 'recordFork', fork('x', 40)).state?.forks ?? s.forks).length, 16);
  },
  async discard(wm) {
    let s = run(wm, null, MEMBER, 'recordFork', fork('f1', 1)).state;
    s = run(wm, s, GUEST, 'recordFork', fork('g1', 2)).state;
    assert.equal(run(wm, s, GUEST, 'discardFork', { id: 'f1' }).code, 'wm:not_fork_maker', 'only its maker or an administrator discards a fork');
    assert.equal(run(wm, s, MEMBER2, 'discardFork', { id: 'f1' }).code, 'wm:not_fork_maker', 'another member cannot discard a fork');
    assert.equal(run(wm, s, OTHER, 'discardFork', { id: 'g1' }).code, 'wm:not_fork_maker', "another guest cannot discard a guest's fork");
    const own = run(wm, s, GUEST, 'discardFork', { id: 'g1' });
    assert.equal(own.ok, true, own.code);
    assert.deepEqual(Object.keys(own.state.forks), ['f1']);
    const admin = run(wm, s, ADMIN, 'discardFork', { id: 'f1' });
    assert.equal(admin.ok, true, 'an administrator discards any fork');
    assert.deepEqual(Object.keys(admin.state.forks), ['g1']);
    // Discarding what is gone changes nothing
    assert.equal(run(wm, admin.state, MEMBER, 'discardFork', { id: 'f1' }).ok, true);
  },
  async kick(wm) {
    let s = run(wm, null, MEMBER, 'recordFork', fork('m1', 1)).state;
    s = run(wm, s, GUEST, 'recordFork', fork('g1', 2)).state;
    s = run(wm, s, OTHER, 'recordFork', fork('o1', 3)).state;
    // Nearest refused: a guest cannot kick, and nothing goes
    assert.equal(run(wm, s, OTHER, 'kick', { subject: GUEST }).code, 'wm:admin_only');
    const kicked = run(wm, s, ADMIN, 'kick', { subject: GUEST });
    assert.equal(kicked.ok, true, kicked.code);
    assert.deepEqual(Object.keys(kicked.state.forks).sort(), ['m1', 'o1'], "a kick discards exactly the guest's forks");
  },
};

for (const [name, check] of Object.entries(checks)) test(`wm forks: ${name}`, async () => check(await loadWm()));

// The same rules on a real page log, and the point of the record: a guest opens the branch it names
const update = (topic: string, command: string, args: Record<string, unknown>) => ({ topic, command, input: { command, arguments: args } });
// The writer's own fold of the write (nothing waits for finality), then the others' facts
const settle = async (app: LogApplicationSession, ...updates: ReturnType<typeof update>[]) => {
  const op = await app.submit({ updates });
  const done = await op.materialized();
  await app.sync();
  return done;
};
/** Visitors write in the unified Desktop domain without joining: a `writer` grant to `@anyone` on `domain:app`. */
const openOsToGuests = (app: LogApplicationSession) => setGrant(app, '@anyone', 'writer', 'domain:app');
const TRUST = { mode: 'trust' as const, threshold: 1, trustedSigners: '*' as const };

async function fixture(t: TestContext) {
  const hostIdentity = createLogIdentity();
  const host = new LogService({ identity: hostIdentity, store: new MemoryBytesStore() });
  const identity = createLogIdentity();
  // Anchored by its host, as a page log is by default, with windows short enough for a test
  const genesis = await createLog(host, {
    creator: identity,
    finality: notaryPolicy(hostIdentity.publicKeyHex, { quietMs: 3_000, intervalMs: 20 }),
    domains: pageLogDomains(fake<Parameters<typeof pageLogDomains>[0]>({ topics: { ...topics, 'os/desktop': {}, procs: {} }, privateLog: false })),
  });
  async function open(who = createLogIdentity(), store = new MemoryBytesStore(), policy: NonNullable<Parameters<typeof LogApplicationSession.open>[0]['derive']>['policy'] = { mode: 'execute' }): Promise<LogApplicationSession> {
    const app = await LogApplicationSession.open({
      host, genesis, identity: who, store, syncIntervalMs: 0, prefetch: false, derive: { policy, attest: 'own' },
      builtins: createBuiltinRuntime({ providers: [sqliteProvider(), machineProvider()] }),
    });
    t.after(() => app.close());
    await app.sync();
    return app;
  }
  const owner = await open(identity);
  await bindPageTopics(owner, { cas: owner.cas, topics, imports });
  await openOsToGuests(owner);
  await owner.sync();
  return { owner, open };
}

interface QueryableApp {
  query(topic: string, input: unknown): Promise<unknown>;
  sync?(): Promise<void>;
}

const forksOf = async (app: LogApplicationSession): Promise<[string, string | null][]> => {
  await app.sync();
  const wm = (await app.query('wm', { query: 'wm', arguments: {} })) as { forkList: WmForkEntry[] };
  return wm.forkList.map(f => [f.id, f.maker === undefined ? null : f.name]);
};
const readText = async (app: QueryableApp, path: string): Promise<string | undefined> => {
  const r = await app.query('vfs', { query: 'readRange', arguments: { path, encoding: 'utf8' } }) as string | { text?: string } | null;
  return typeof r === 'string' ? r : r?.text;
};

test('a recorded fork opens for a guest on its shared branch; the rules hold on every replica, warm and cold', async t => {
  const { owner, open } = await fixture(t);
  // A shared branch of the whole computer, changed on the branch only
  const branch = await owner.branch({ domain: 'app', shared: true });
  t.after(() => branch.close());
  assert.equal(typeof branch.logId, 'string');
  const wrote = await branch.submit({ updates: [update('vfs', 'writeFile', { path: '/shared/fork-only.txt', text: 'on the fork' })] });
  assert.equal(wrote.accepted, true);
  // Its write reaches the host (a shared branch's submit pushes it on its own; this waits for that)
  await branch.rebase();
  const recorded = await settle(owner, update('wm', 'recordFork', { id: 'f1', name: 'Try it', branch: branch.logId, genesis: JSON.stringify(branch.genesis) }));
  assert.equal(recorded.outcome, 'accepted', recorded.rejectionCode ?? undefined);
  // A guest finds it and opens the same branch; the present is untouched
  const guest = await open();
  const entry = ((await guest.query('wm', { query: 'wm', arguments: {} })) as { forks: Record<string, Omit<WmForkEntry, 'genesis'> & { genesis: DomainLogGenesis }> }).forks.f1;
  const joined = await guest.joinBranch(entry.genesis, { domain: 'app' });
  t.after(() => joined.close());
  assert.equal(await readText(joined, '/shared/fork-only.txt'), 'on the fork', 'a guest reads the fork its record names');
  assert.equal((await readText(guest, '/shared/fork-only.txt').catch(() => null)) ?? null, null, 'the fork changes nothing in the present');
  // Nearest refused on the log: a guest discarding the owner's fork; a guest past its limit
  assert.equal((await settle(guest, update('wm', 'discardFork', { id: 'f1' }))).rejectionCode, 'wm:not_fork_maker');
  for (const n of [1, 2]) assert.equal((await settle(guest, update('wm', 'recordFork', fork('g' + n, n)))).outcome, 'accepted');
  assert.equal((await settle(guest, update('wm', 'recordFork', fork('g3', 3)))).rejectionCode, 'wm:fork_limit');
  assert.equal((await settle(guest, update('wm', 'discardFork', { id: 'g2' }))).outcome, 'accepted');
  const expected: [string, string][] = [['f1', 'Try it'], ['g1', 'Fork g1']];
  const trusting = await open(createLogIdentity(), new MemoryBytesStore(), TRUST);
  const executing = await open();
  for (const replica of [owner, guest, trusting, executing]) assert.deepEqual(await forksOf(replica), expected);
});
