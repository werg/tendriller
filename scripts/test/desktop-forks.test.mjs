// Whole-computer forks in the window manager: a fork's record names a shared branch of the page
// log, so a fork link opens for anyone who can read the page. Each guard has a successful case and
// the nearest refused one, and each guard, mutated, must fail the assertion named for it. Then the
// same rules on a real page log: every replica alike, and a guest joins the recorded branch.
import test from 'node:test';
import assert from 'node:assert/strict';
import { bindPageTopics, pageLogDomains } from '../../session/log-page.mjs';
import { createBuiltinRuntime, createLog, createLogIdentity, LogApplicationSession, LogService, machineProvider, notaryPolicy, sqliteProvider } from '@chronolog/peer-session/log-service';
import { setGrant } from '../../session/log-grants.mjs';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { imports, topics } from '../../docs/tutorial/templates/desktop/domain.mjs';

let loads = 0;
async function loadWm(mutate = source => source) {
  const stub = `const defineApplicationReducer = spec => ({
    reduce: (state, tx, ctx) => {
      const cmd = tx?.payload?.command;
      const entry = spec.commands?.[cmd];
      if (!entry) return { ok: false, code: 'unknown_command' };
      return entry.run(state, tx.payload.arguments, tx, ctx);
    },
    query: (state, req, ctx) => spec.queries?.[req?.query ?? 'wm']?.run(state, req?.arguments ?? {}, ctx) ?? null,
  });`;
  const source = mutate(imports['app/wm']).replace("import { open as openImage } from 'chronolog:pages';", '')
    .replace("import { sha256 } from 'chronolog:crypto';", '')
    .replace("import { defineReducer as defineApplicationReducer } from 'chronolog/reducer';", stub);
  return (await import(`data:text/javascript,${encodeURIComponent(`${source}\n// forks ${++loads}`)}`)).default;
}

const ADMIN = 'a'.repeat(64), GUEST = 'b'.repeat(64), OTHER = 'c'.repeat(64), MEMBER = 'd'.repeat(64), MEMBER2 = 'e'.repeat(64);
const members = new Set([ADMIN, MEMBER, MEMBER2]);
const ctx = () => ({ can: (cap, who) => cap === 'administrator' && who === ADMIN, topic: () => undefined });
const tx = (author, command, args = {}, { guest = !members.has(author), at = 10_000 } = {}) => ({
  author, authorTimestampMs: at, opId: 'op-' + command, ...(guest ? { guest: { account: null } } : {}), payload: { command, arguments: args },
});
const hex = n => n.toString(16).padStart(64, '0');
const fork = (id, n, extra = {}) => ({ id, name: 'Fork ' + id, branch: hex(n), genesis: JSON.stringify({ v: 1, logId: hex(n) }), ...extra });
const run = (wm, s, author, command, args) => wm.reduce(s, tx(author, command, args), ctx());

const checks = {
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
    assert.equal(run(wm, s, OTHER, 'discardFork', { id: 'g1' }).code, 'wm:not_fork_maker', 'another guest cannot discard a guest\'s fork');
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
    assert.deepEqual(Object.keys(kicked.state.forks).sort(), ['m1', 'o1'], 'a kick discards exactly the guest\'s forks');
  },
  async windowsUntouched(wm) {
    // A state from before forks existed reads as no forks, its windows kept
    let s = run(wm, null, MEMBER, 'openWindow', { id: 'w1', kind: 'terminal' }).state;
    delete s.forks;
    s = run(wm, s, MEMBER, 'recordFork', fork('f1', 1)).state;
    assert.deepEqual([Object.keys(s.windows), Object.keys(s.forks)], [['w1'], ['f1']]);
    assert.deepEqual(wm.query(s, { query: 'wm', arguments: {} }).list.map(w => w.id), ['w1']);
  },
};

for (const [name, check] of Object.entries(checks)) test(`wm forks: ${name}`, async () => check(await loadWm()));

// Each guard, mutated, must fail the assertion named for it (fragment must match exactly once)
const MUTATIONS = [
  ['record', '!genesis || typeof genesis !== \'object\' || Array.isArray(genesis) || genesis.logId !== input.branch ||', '!genesis || typeof genesis !== \'object\' || Array.isArray(genesis) ||', 'a fork names the branch its genesis commits to'],
  ['record', 'size > MAX_GENESIS_CHARS ||', 'false ||', 'a fork record stays small'],
  ['record', "      if (cur.forks[id]) return {ok:false,code:'wm:fork_exists'};\n", '', 'a fork id is never taken over'],
  ['record', '(isGuest(tx) ? MAX_FORKS_PER_GUEST : MAX_FORKS_PER_USER)', 'MAX_FORKS_PER_USER', 'a guest keeps at most two forks'],
  ['record', 'if (mine >= (isGuest(tx) ? MAX_FORKS_PER_GUEST : MAX_FORKS_PER_USER))', 'if (isGuest(tx) && mine >= MAX_FORKS_PER_GUEST)', 'a member keeps at most eight forks'],
  ['record', "      if (Object.keys(cur.forks).length >= MAX_FORKS) return {ok:false,code:'wm:fork_limit'};\n", '', 'the fork list holds at most sixteen'],
  ['discard', "if (fork.maker !== who && !admin) return {ok:false,code:'wm:not_fork_maker'};", '', 'only its maker or an administrator discards a fork'],
  ['kick', "      for (const f of Object.values(cur.forks)) if (f.maker === principal || (account === null && f.author === subject)) delete cur.forks[f.id];\n", '', 'a kick discards exactly the guest\'s forks'],
  ['kick', "if (f.maker === principal || (account === null && f.author === subject)) delete cur.forks[f.id];", "delete cur.forks[f.id];", 'a kick discards exactly the guest\'s forks'],
  ['discard', "if (fork.maker !== who && !admin) return {ok:false,code:'wm:not_fork_maker'};", "if (fork.maker !== who && !admin && isGuest(tx)) return {ok:false,code:'wm:not_fork_maker'};", 'another member cannot discard a fork'],
  ['discard', "if (fork.maker !== who && !admin) return {ok:false,code:'wm:not_fork_maker'};", "if (fork.maker !== who) return {ok:false,code:'wm:not_fork_maker'};", 'an administrator discards any fork'],
];

test('wm fork guards: every mutation fails its designated assertion', async () => {
  const source = imports['app/wm'];
  for (const [check, fragment, replacement, designated] of MUTATIONS) {
    assert.equal(source.split(fragment).length - 1, 1, `the fragment for "${designated}" matches exactly once`);
    const wm = await loadWm(s => s.replace(fragment, replacement));
    const error = await checks[check](wm).then(() => null, e => e);
    assert.ok(error, `the mutation for "${designated}" survived`);
    assert.equal(error.code, 'ERR_ASSERTION', `the mutation for "${designated}" failed another way: ${error.message}`);
    assert.ok(error.message.includes(designated), `the mutation for "${designated}" failed another assertion: ${error.message.split('\n')[0]}`);
  }
});

// The same rules on a real page log, and the point of the record: a guest opens the branch it names
const update = (topic, command, args) => ({ topic, command, input: { command, arguments: args } });
// The writer's own fold of the write (nothing waits for finality), then the others' facts
const settle = async (app, ...updates) => { const op = await app.submit({ domain: 'app', updates }); const done = await op.materialized(); await app.sync(); return done; };
/** Visitors write in the unified Desktop domain without joining: a `writer` grant to `@anyone` on `domain:app`. */
const openOsToGuests = app => setGrant(app, '@anyone', 'writer', 'domain:app');
const TRUST = { mode: 'trust', threshold: 1, trustedSigners: '*' };

async function fixture(t) {
  const hostIdentity = createLogIdentity();
  const host = new LogService({ identity: hostIdentity, store: new MemoryBytesStore() });
  const identity = createLogIdentity();
  // Anchored by its host, as a page log is by default, with windows short enough for a test
  const genesis = await createLog(host, { creator: identity, finality: notaryPolicy(hostIdentity.publicKeyHex, { slackMs: 3_000, intervalMs: 20 }), domains: /** @type {any} */ (pageLogDomains(/** @type {any} */ ({ topics: { ...topics, 'os/desktop': {}, procs: {} }, privateLog: false }))) });
  /** @param {any} [policy] @returns {Promise<any>} a session, read as tests read query answers */
  async function open(who = createLogIdentity(), store = new MemoryBytesStore(), policy = { mode: 'execute' }) {
    const app = await LogApplicationSession.open({ host, genesis, identity: who, store, syncIntervalMs: 0, prefetch: false, derive: { policy, attest: true },
      builtins: createBuiltinRuntime({ providers: [sqliteProvider(), machineProvider()] }) });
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
const forksOf = async app => { await app.sync(); return (await app.query('wm', { query: 'wm', arguments: {} })).forkList.map(f => [f.id, f.maker === undefined ? null : f.name]); };
const readText = async (app, path) => { const r = await app.query('vfs', { query: 'readRange', arguments: { path, encoding: 'utf8' } }); return typeof r === 'string' ? r : r?.text; };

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
  assert.equal(recorded.outcome, 'accepted', recorded.rejectionCode);
  // A guest finds it and opens the same branch; the present is untouched
  const guest = await open();
  const entry = (await guest.query('wm', { query: 'wm', arguments: {} })).forks.f1;
  const joined = await guest.joinBranch(entry.genesis, { domain: 'app' });
  t.after(() => joined.close());
  assert.equal(await readText(joined, '/shared/fork-only.txt'), 'on the fork', 'a guest reads the fork its record names');
  assert.equal(await readText(guest, '/shared/fork-only.txt').catch(() => null) ?? null, null, 'the fork changes nothing in the present');
  // Nearest refused on the log: a guest discarding the owner's fork; a guest past its limit
  assert.equal((await settle(guest, update('wm', 'discardFork', { id: 'f1' }))).rejectionCode, 'wm:not_fork_maker');
  for (const n of [1, 2]) assert.equal((await settle(guest, update('wm', 'recordFork', fork('g' + n, n)))).outcome, 'accepted');
  assert.equal((await settle(guest, update('wm', 'recordFork', fork('g3', 3)))).rejectionCode, 'wm:fork_limit');
  assert.equal((await settle(guest, update('wm', 'discardFork', { id: 'g2' }))).outcome, 'accepted');
  const expected = [['f1', 'Try it'], ['g1', 'Fork g1']];
  const trusting = await open(createLogIdentity(), new MemoryBytesStore(), TRUST);
  const executing = await open();
  for (const replica of [owner, guest, trusting, executing]) assert.deepEqual(await forksOf(replica), expected);
});
