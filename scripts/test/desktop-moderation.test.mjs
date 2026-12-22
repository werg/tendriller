// Desktop moderation: kick, watch-only app windows for guests, guest window caps, and the log's
// own bans. Each control has a successful case and the nearest refused one. The wm guards are
// also mutated here: each mutation of a guard must fail the assertion named for it.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bindPageTopics, pageLogDomains } from '../../session/log-page.mjs';
import * as admission from '../../session/log-admission.mjs';
import { createBuiltinRuntime, createLog, createLogIdentity, LogApplicationSession, LogService, machineProvider, notaryPolicy, sqliteProvider } from '@chronolog/peer-session/log-service';
import { setGrant } from '../../session/log-grants.mjs';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { desktopInitialTopics, imports, topics } from '../../docs/tutorial/templates/desktop/domain.mjs';
import { tempDir } from './helpers/temp-dir.mjs';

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
  return (await import(`data:text/javascript,${encodeURIComponent(`${source}\n// load ${++loads}`)}`)).default;
}

const ADMIN = 'a'.repeat(64), GUEST = 'b'.repeat(64), OTHER = 'c'.repeat(64), MEMBER = 'd'.repeat(64);
const ctx = () => ({ can: (cap, who) => cap === 'administrator' && who === ADMIN, topic: () => undefined });
// A guest fact carries tx.guest (account null: anonymous); a member's does not
// `log-admission.d.mts` does not declare it.
const { withdrawSince } = /** @type {any} */ (admission);
const tx = (author, command, args = {}, /** @type {any} */ { guest = author !== ADMIN && author !== MEMBER, account = null, at = 10_000 } = {}) => ({
  author, ...(account && !guest ? { account } : {}), authorTimestampMs: at, opId: 'op-' + command,
  ...(guest ? { guest: { account } } : {}), payload: { command, arguments: args },
});
const build = 'e'.repeat(64);
const point = id => ({ id, file: id, parent: null, path: '/', size: 2, length: 2, gzip: false, digest: build, label: id, action: { summary: id } });

// Each check names its designated assertion; a mutation counts only when that one fails.
const checks = {
  async demoClose(wm) {
    const open = (state, args) => {
      const request = tx(ADMIN, 'openWindow', args);
      if (!args.pid) return wm.reduce(state, request, ctx()).state;
      return wm.reduce(state, {...request, updateIndex:1, updates:[{topic:'proc-tree/' + args.pid},{topic:'wm'}]},
        {...ctx(), topic: () => ({procs:{[args.pid]:{pid:args.pid}}})}).state;
    };
    const args = { id: 'terminal', pid: 'job' };
    const close = { id: args.id, order: 1 };
    const ordinary = open(null, args);
    assert.equal(wm.reduce(ordinary, tx(GUEST, 'closeWindow', { ...close, demoMode: true }), ctx()).code,
      'wm:not_window_owner', 'command arguments cannot opt a room into demo close');
    assert.equal(desktopInitialTopics({ demoMode: 'true' }), topics);
    const state = open(/** @type {any} */ (desktopInitialTopics({ demoMode: true }).wm).initialState, args);
    const done = wm.reduce(state, tx(GUEST, 'closeWindow', close), ctx());
    assert.equal(done.ok, true, 'a guest can close an ordinary demo window');
    assert.deepEqual(done.state.windows, {});
    assert.equal(wm.query(done.state, null, ctx()).demoMode, true);
    assert.equal(wm.reduce(done.state, tx(GUEST, 'closeWindow', close), ctx()).ok, true);
    assert.equal(wm.reduce(done.state, tx(ADMIN, 'closeWindow', { ...close, pid: 'job' }), ctx()).code,
      'wm:window_changed', 'a stale close cannot end a detached job');
    assert.equal(wm.reduce(state, tx(ADMIN, 'closeWindow', { ...close, pid: 'old-job' }), ctx()).code, 'wm:window_changed');
    const replacement = open(done.state, args);
    assert.equal(wm.reduce(replacement, tx(GUEST, 'closeWindow', close), ctx()).code,
      'wm:window_changed', 'a stale close cannot remove a replacement window');
    const pinned = open(state, { id: 'pinned', pinned: true });
    assert.equal(wm.reduce(pinned, tx(GUEST, 'closeWindow', { id: 'pinned', order: 2 }), ctx()).code,
      'wm:pinned_window', 'a guest cannot close a pinned demo window');
    const gui = open(state, { id: 'gui', kind: 'gui', appName: 'chess', build });
    const locked = wm.reduce(gui, tx(ADMIN, 'setWindowAccess', { id: 'gui', guests: 'read' }), ctx()).state;
    assert.equal(wm.reduce(locked, tx(GUEST, 'closeWindow', { id: 'gui', order: 2 }), ctx()).code,
      'wm:guest_read_only', 'a guest cannot close a watch-only demo window');
  },
  async readOnly(wm) {
    let s = wm.reduce(null, tx(MEMBER, 'openWindow', { id: 'app', kind: 'gui', appName: 'fifteen', build }), ctx()).state;
    s = wm.reduce(s, tx(MEMBER, 'openWindow', { id: 'game', kind: 'gui', appName: 'life', build }), ctx()).state;
    // Before: a guest saves a point and takes a seat
    const saved = wm.reduce(s, tx(GUEST, 'saveGui', { id: 'app', build, base: null, point: point('g1') }), ctx());
    assert.equal(saved.ok, true, saved.code);
    s = saved.state;
    // A guest may not make another's window watch-only, nor its own (it is a guest), nor may a member make someone else's
    assert.equal(wm.reduce(s, tx(GUEST, 'setWindowAccess', { id: 'app', guests: 'read' }), ctx()).code, 'wm:not_window_owner');
    // ...not even on a window it opened: a guest could otherwise lock out the other guests at will
    const own = wm.reduce(s, tx(GUEST, 'openWindow', { id: 'own', kind: 'gui', appName: 'fifteen', build }), ctx()).state;
    assert.equal(wm.reduce(own, tx(GUEST, 'setWindowAccess', { id: 'own', guests: 'read' }), ctx()).code, 'wm:not_window_owner', 'a guest cannot change window access');
    assert.equal(wm.reduce(s, tx(OTHER, 'setWindowAccess', { id: 'app', guests: 'read' }, { guest: false }), ctx()).code, 'wm:not_window_owner', 'a member cannot change another member\'s window');
    // The member owner, or an administrator, can
    const owned = wm.reduce(s, tx(MEMBER, 'setWindowAccess', { id: 'app', guests: 'read' }), ctx());
    assert.equal(owned.ok, true, owned.code);
    s = wm.reduce(owned.state, tx(ADMIN, 'setWindowAccess', { id: 'game', guests: 'read' }), ctx()).state;
    assert.equal(s.windows.app.guests, 'read');
    assert.equal(s.windows.game.guests, 'read');
    // After: every guest change of the window is refused; members still write
    assert.equal(wm.reduce(s, tx(GUEST, 'saveGui', { id: 'app', build, base: null, point: point('g2') }), ctx()).code, 'wm:guest_read_only', 'a guest cannot save to a watch-only window');
    assert.equal(wm.reduce(s, tx(MEMBER, 'saveGui', { id: 'app', build, base: 'g1', point: { ...point('m1'), parent: 'g1' } }), ctx()).ok, true);
    assert.equal(wm.reduce(s, tx(GUEST, 'setSeat', { id: 'game', client: 'g', slot: 0, epoch: 0, join: true }), ctx()).code, 'wm:guest_read_only', 'a guest cannot take a seat in a watch-only window');
    assert.equal(wm.reduce(s, tx(GUEST, 'simInput', { id: 'game', seat: 0, k: 0, runs: [] }), ctx()).code, 'wm:guest_read_only', 'a guest cannot send simulation input to a watch-only window');
    assert.equal(wm.reduce(s, tx(GUEST, 'commitStep', { id: 'app' }), ctx()).code, 'wm:guest_read_only', 'a guest cannot step a watch-only window');
    // A signed-in guest is a guest too
    assert.equal(wm.reduce(s, tx(OTHER, 'saveGui', { id: 'app', build, base: null, point: point('g3') }, { account: 'acct-1' }), ctx()).code, 'wm:guest_read_only', 'a signed-in guest cannot save to a watch-only window');
    // Forking it into a window of one's own stays open to guests
    const fork = wm.reduce(s, tx(GUEST, 'openWindow', { id: 'mine', kind: 'gui', appName: 'fifteen', build, source: { id: 'app', point: 'g1' } }), ctx());
    assert.equal(fork.ok, true, fork.code);
    // Usable again
    s = wm.reduce(s, tx(ADMIN, 'setWindowAccess', { id: 'app', guests: 'write' }), ctx()).state;
    assert.equal(s.windows.app.guests, undefined);
    assert.equal(wm.reduce(s, tx(GUEST, 'saveGui', { id: 'app', build, base: 'g1', point: { ...point('g4'), parent: 'g1' } }), ctx()).ok, true);
  },
  async unsupported(wm) {
    let s = wm.reduce(null, tx(ADMIN, 'openWindow', { id: 'sh', kind: 'terminal' }), ctx()).state;
    s = wm.reduce(s, { ...tx(ADMIN, 'openWindow', { id: 'p', kind: 'tui', pid: 'pi-1' }),
      updateIndex:1, updates:[{topic:'proc-tree/pi-1'}, {topic:'wm'}] },
      { ...ctx(), topic: () => ({procs:{'pi-1':{pid:'pi-1'}}}) }).state;
    // A terminal's commands and a process's input bypass the wm topic: the flag is refused, not faked
    assert.equal(wm.reduce(s, tx(ADMIN, 'setWindowAccess', { id: 'sh', guests: 'read' }), ctx()).code, 'wm:access_unsupported', 'a terminal window cannot be made watch-only here');
    assert.equal(wm.reduce(s, tx(ADMIN, 'setWindowAccess', { id: 'p', guests: 'read' }), ctx()).code, 'wm:access_unsupported', 'a process window cannot be made watch-only here');
    assert.equal(wm.reduce(s, tx(ADMIN, 'setWindowAccess', { id: 'nope', guests: 'read' }), ctx()).code, 'wm:window_missing');
    assert.equal(wm.reduce(s, tx(ADMIN, 'setWindowAccess', { id: 'sh', guests: 'yes' }), ctx()).code, 'wm:invalid_access');
  },
  async kick(wm) {
    let s = null;
    for (const [who, id, opts] of [[GUEST, 'g1'], [GUEST, 'g2'], [OTHER, 'o1'], [MEMBER, 'm1'], [OTHER, 's1', { account: 'acct-9' }]])
      s = wm.reduce(s, tx(who, 'openWindow', { id, kind: 'terminal' }, opts), ctx()).state;
    s = wm.reduce(s, tx(MEMBER, 'openWindow', { id: 'game', kind: 'gui', appName: 'life', build }), ctx()).state;
    s = wm.reduce(s, tx(GUEST, 'setSeat', { id: 'game', client: 'g', slot: 0, epoch: 0, join: true }), ctx()).state;
    s = wm.reduce(s, tx(OTHER, 'setSeat', { id: 'game', client: 'o', slot: 1, epoch: 1, join: true }, { account: 'acct-9' }), ctx()).state;
    // Nobody but an administrator kicks, and an administrator is never kicked
    assert.equal(wm.reduce(s, tx(GUEST, 'kick', { subject: OTHER }), ctx()).code, 'wm:admin_only', 'a guest cannot kick');
    assert.equal(wm.reduce(s, tx(MEMBER, 'kick', { subject: GUEST }), ctx()).code, 'wm:admin_only', 'a member cannot kick');
    assert.equal(wm.reduce(s, tx(ADMIN, 'kick', { subject: ADMIN }), ctx()).code, 'wm:kick_admin', 'an administrator is never kicked');
    assert.equal(wm.reduce(s, tx(ADMIN, 'kick', { subject: 'Calm Otter' }), ctx()).code, 'wm:invalid_subject');
    // By key: its windows go, its seat frees, the window's epoch moves; others keep theirs
    const kicked = wm.reduce(s, tx(ADMIN, 'kick', { subject: GUEST }), ctx());
    assert.equal(kicked.ok, true, kicked.code);
    assert.deepEqual(Object.keys(kicked.state.windows).sort(), ['game', 'm1', 'o1', 's1'], 'a kick removes exactly the guest\'s windows');
    assert.deepEqual(kicked.state.windows.game.seats.map(x => x?.author ?? null), [null, OTHER, null, null], 'a kick frees the guest\'s seat');
    assert.equal(kicked.state.windows.game.epoch, s.windows.game.epoch + 1);
    // By account: the signed-in guest's windows and seats, whatever key held them
    const byAccount = wm.reduce(kicked.state, tx(ADMIN, 'kick', { subject: 'account:acct-9' }), ctx()).state;
    assert.deepEqual(Object.keys(byAccount.windows).sort(), ['game', 'm1', 'o1']);
    assert.deepEqual(byAccount.windows.game.seats, [null, null, null, null], 'a kick by account frees the seats its keys hold');
  },
  async caps(wm) {
    let s = null;
    // A member fills the room to 15
    for (let i = 0; i < 10; i++) s = wm.reduce(s, tx(MEMBER, 'openWindow', { id: 'm' + i, kind: 'terminal' }), ctx()).state;
    for (let i = 0; i < 4; i++) {
      const r = wm.reduce(s, tx(GUEST, 'openWindow', { id: 'g' + i, kind: 'terminal' }), ctx());
      assert.equal(r.ok, true, r.code);
      s = r.state;
    }
    assert.equal(wm.reduce(s, tx(GUEST, 'openWindow', { id: 'g4', kind: 'terminal' }), ctx()).code, 'wm:window_limit', 'a guest keeps at most four shared windows');
    s = wm.reduce(s, tx(OTHER, 'openWindow', { id: 'o0', kind: 'terminal' }), ctx()).state;
    s = wm.reduce(s, tx(OTHER, 'openWindow', { id: 'o1', kind: 'terminal' }), ctx()).state;
    assert.equal(Object.keys(s.windows).length, 16);
    // Full: another guest's open replaces its own oldest window, never anyone else's
    const own = wm.reduce(s, tx(OTHER, 'openWindow', { id: 'o2', kind: 'terminal' }), ctx());
    assert.equal(own.ok, true, own.code);
    const changed = (a, b) => [...Object.keys(a), ...Object.keys(b)].filter(id => !(id in a) || !(id in b)).sort();
    assert.deepEqual(changed(s.windows, own.state.windows), ['o0', 'o2'], 'a guest\'s open evicts only its own window');
    // A newcomer with no window of its own is told the room is full
    assert.equal(wm.reduce(own.state, tx('f'.repeat(64), 'openWindow', { id: 'n0', kind: 'terminal' }), ctx()).code, 'wm:room_full', 'a guest with no window cannot evict others');
    // A member still makes room as before: the oldest unpinned window, whoever opened it
    const member = wm.reduce(own.state, tx('9'.repeat(64), 'openWindow', { id: 'x0', kind: 'terminal' }, { guest: false }), ctx());
    assert.equal(member.ok, true, member.code);
    assert.deepEqual(changed(own.state.windows, member.state.windows), ['m0', 'x0']);
  },
};

for (const [name, check] of Object.entries(checks)) test(`wm moderation: ${name}`, async () => check(await loadWm()));

// Each guard, mutated, must fail the assertion named for it (fragment must match exactly once)
const MUTATIONS = [
  ['demoClose', 'existing.owner !== who && !admin && !cur.demoMode', 'existing.owner !== who && !admin', 'a guest can close an ordinary demo window'],
  ['demoClose', 'existing.owner !== who && !admin && !cur.demoMode', 'false', 'command arguments cannot opt a room into demo close'],
  ['demoClose', 'existing.order !== input.order', 'false', 'a stale close cannot remove a replacement window'],
  ['demoClose', 'existing?.pid !== input.pid', 'false', 'a stale close cannot end a detached job'],
  ['demoClose', 'guestReadOnly(existing, tx) && !admin', 'false', 'a guest cannot close a watch-only demo window'],
  ['demoClose', 'existing.pinned && !admin', 'false', 'a guest cannot close a pinned demo window'],
  ['readOnly', "if (input.join === true && guestReadOnly(w, tx)) return {ok:false,code:'wm:guest_read_only'};", '', 'a guest cannot take a seat in a watch-only window'],
  ['readOnly', "      if (!w?.sim) return {ok:false,code:'wm:sim_missing'};\n      if (guestReadOnly(w, tx)) return {ok:false,code:'wm:guest_read_only'};", "      if (!w?.sim) return {ok:false,code:'wm:sim_missing'};", 'a guest cannot send simulation input to a watch-only window'],
  ['readOnly', "      if(guestReadOnly(w, tx)) return {ok:false,code:'wm:guest_read_only'};\n", '', 'a guest cannot step a watch-only window'],
  ['readOnly', "      if (guestReadOnly(w, tx)) return {ok:false,code:'wm:guest_read_only'};\n      if (w.sim) return", '      if (w.sim) return', 'a guest cannot save to a watch-only window'],
  ['readOnly', 'const isGuest = tx => tx.guest !== undefined && tx.guest !== null;', 'const isGuest = tx => tx.guest !== undefined && tx.guest !== null && tx.guest.account === null;', 'a signed-in guest cannot save to a watch-only window'],
  ['readOnly', "if (!admin && (isGuest(tx) || w.owner !== who)) return {ok:false,code:'wm:not_window_owner'};", "if (!admin && w.owner !== who) return {ok:false,code:'wm:not_window_owner'};", 'a guest cannot change window access'],
  ['readOnly', "if (!admin && (isGuest(tx) || w.owner !== who)) return {ok:false,code:'wm:not_window_owner'};", "if (!admin && isGuest(tx)) return {ok:false,code:'wm:not_window_owner'};", 'a member cannot change another member\'s window'],
  ['unsupported', "if (w.kind !== 'gui' || w.pid) return {ok:false,code:'wm:access_unsupported'};", "if (w.pid) return {ok:false,code:'wm:access_unsupported'};", 'a terminal window cannot be made watch-only here'],
  ['unsupported', "if (w.kind !== 'gui' || w.pid) return {ok:false,code:'wm:access_unsupported'};", "if (w.kind !== 'gui' && w.kind !== 'tui') return {ok:false,code:'wm:access_unsupported'};", 'a process window cannot be made watch-only here'],
  ['kick', "      if (!admin) return {ok:false,code:'wm:admin_only'};\n      const subject", '      const subject', 'a guest cannot kick'],
  ['kick', "if (account === null && ctx.can('administrator', subject)) return {ok:false,code:'wm:kick_admin'};", '', 'an administrator is never kicked'],
  ['kick', 'if (w.owner === principal) { delete cur.windows[w.id]; continue; }', 'if (w.owner === principal && w.kind === \'gui\') { delete cur.windows[w.id]; continue; }', 'a kick removes exactly the guest\'s windows'],
  ['kick', "const seats = w.seats.map(s => s && (s.who === principal || (account === null && s.author === subject)) ? null : s);", "const seats = w.seats.map(s => s && s.who === principal && account !== null ? null : s);", 'a kick frees the guest\'s seat'],
  ['kick', 'if (input.join === true && r.w.seats[r.slot]) r.w.seats[r.slot] = {...r.w.seats[r.slot], who};', '', 'a kick by account frees the seats its keys hold'],
  ['caps', "owned >= (guest ? MAX_WINDOWS_PER_GUEST : MAX_WINDOWS_PER_USER)", 'owned >= MAX_WINDOWS_PER_USER', 'a guest keeps at most four shared windows'],
  ['caps', '.filter(w => !w.pinned && (!guest || w.owner === who))', '.filter(w => !w.pinned)', 'a guest\'s open evicts only its own window'],
];

test('wm moderation guards: every mutation fails its designated assertion', async () => {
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

// The same rules on a real page log: the fold refuses on every replica alike, trusting and
// executing, warm and cold, and a ban is the log's own authority fact.
const update = (topic, command, args) => ({ topic, command, input: { command, arguments: args } });
// The writer's own fold of the write (nothing waits for finality), then the others' facts
const settle = async (app, ...updates) => { const op = await app.submit({ domain: 'app', updates }); const done = await op.materialized(); await app.sync(); return done; };
/** Visitors write in the unified Desktop domain without joining: a `writer` grant to `@anyone` on `domain:app`. */
const openOsToGuests = app => setGrant(app, '@anyone', 'writer', 'domain:app');
const TRUST = { mode: 'trust', threshold: 1, trustedSigners: '*' };

async function fixture(t, bindings = topics) {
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
  await bindPageTopics(owner, { cas: owner.cas, topics: bindings, imports });
  await openOsToGuests(owner);
  await owner.sync();
  return { owner, open };
}
const windows = async app => { await app.sync(); return (await app.query('wm', { query: 'wm', arguments: {} })).windows; };

test('a watch-only app window refuses guest saves in the fold of every replica; members still save', async t => {
  const { owner, open } = await fixture(t);
  const guest = await open();
  const memberId = createLogIdentity();
  await owner.admitMember({ principalHex: memberId.publicKeyHex, role: 'writer' });
  const member = await open(memberId);
  const save = (app, id, base) => settle(app, update('wm', 'saveGui', { id: 'app', build, base, point: { ...point(id), parent: base } }));
  assert.equal((await settle(member, update('wm', 'openWindow', { id: 'app', kind: 'gui', appName: 'fifteen', build }))).outcome, 'accepted');
  await guest.sync();
  const first = await save(guest, 'g1', null);
  assert.equal(first.outcome, 'accepted', first.rejectionCode);
  assert.equal((await settle(guest, update('wm', 'setWindowAccess', { id: 'app', guests: 'read' }))).rejectionCode, 'wm:not_window_owner');
  assert.equal((await settle(member, update('wm', 'setWindowAccess', { id: 'app', guests: 'read' }))).outcome, 'accepted');
  await guest.sync();
  assert.equal((await save(guest, 'g2', 'g1')).rejectionCode, 'wm:guest_read_only');
  assert.equal((await save(member, 'm1', 'g1')).outcome, 'accepted');
  const trusting = await open(createLogIdentity(), new MemoryBytesStore(), TRUST);
  const executing = await open();
  const expected = ['g1', 'm1'];
  for (const replica of [owner, guest, member, trusting, executing]) {
    const w = (await windows(replica)).app;
    assert.deepEqual([w.guests, w.points.map(p => p.id)], ['read', expected]);
  }
});

test('a ban is an authority fact every replica applies; a guest cannot ban or kick, and an admin kick removes its windows', async t => {
  const { owner, open } = await fixture(t);
  const guestId = createLogIdentity();
  const guestStore = new MemoryBytesStore();
  const guest = await open(guestId, guestStore);
  const other = await open();
  const openWin = (app, id) => settle(app, update('wm', 'openWindow', { id, kind: 'terminal' }));
  assert.equal((await openWin(guest, 'g1')).outcome, 'accepted');
  assert.equal((await openWin(other, 'o1')).outcome, 'accepted');
  // Nearest refusals: a guest asserts no authority, and the wm kick needs an administrator
  await assert.rejects(guest.ban(other.publicKeyHex), /AUTHORITY|GUEST|UNAUTHORIZED/);
  assert.equal((await settle(guest, update('wm', 'kick', { subject: other.publicKeyHex }))).rejectionCode, 'wm:admin_only');
  assert.deepEqual([...owner.banned()], []);
  // The admin kicks and bans the guest
  assert.equal((await settle(owner, update('wm', 'kick', { subject: guestId.publicKeyHex }))).outcome, 'accepted');
  await owner.ban(guestId.publicKeyHex);
  await guest.sync();
  const refused = await openWin(guest, 'g2');
  assert.equal(refused.outcome, 'rejected', 'a banned guest\'s write is refused');
  const trusting = await open(createLogIdentity(), new MemoryBytesStore(), TRUST);
  const executing = await open();
  for (const replica of [owner, other, trusting, executing]) {
    assert.deepEqual(Object.keys(await windows(replica)).sort(), ['o1'], 'every replica folds the kick and the refusal alike');
    assert.deepEqual([...replica.banned()], [guestId.publicKeyHex]);
  }
  // Reopened from its own store, the banned guest still reads the same outcome
  await guest.close();
  const reopened = await open(guestId, guestStore);
  assert.deepEqual(Object.keys(await windows(reopened)).sort(), ['o1']);
  // Lifting the ban lets the same key write again
  await owner.ban(guestId.publicKeyHex, false);
  await reopened.sync();
  assert.equal((await openWin(reopened, 'g3')).outcome, 'accepted');
  assert.deepEqual(Object.keys(await windows(executing)).sort(), ['g3', 'o1']);
});

// The undo scenario, given a withdrawSince (the module's, or a mutated copy of it)
async function undoScenario(t, withdrawSince) {
  const { owner, open } = await fixture(t);
  const guestId = createLogIdentity();
  const guest = await open(guestId);
  const memberId = createLogIdentity();
  await owner.admitMember({ principalHex: memberId.publicKeyHex, role: 'writer' });
  const member = await open(memberId);
  const pause = () => new Promise(resolve => setTimeout(resolve, 25));
  const openWin = (app, id) => settle(app, update('wm', 'openWindow', { id, kind: 'gui', appName: 'fifteen', build }));
  const saveOn = (app, id, pointId) => settle(app, update('wm', 'saveGui', { id, build, base: null, point: point(pointId) }));
  assert.equal((await openWin(guest, 'early')).outcome, 'accepted');
  await pause();
  const since = Date.now();
  await pause();
  // The vandal's run: a window and a save on it; a member then builds on that window and keeps one of its own
  assert.equal((await openWin(guest, 'late')).outcome, 'accepted');
  assert.equal((await saveOn(guest, 'late', 'v1')).outcome, 'accepted');
  await member.sync();
  assert.equal((await openWin(member, 'own')).outcome, 'accepted');
  const built = await settle(member, update('wm', 'saveGui', { id: 'late', build, base: 'v1', point: { ...point('m1'), parent: 'v1' } }));
  assert.equal(built.outcome, 'accepted', built.rejectionCode);
  await Promise.all([owner.sync(), guest.sync()]);

  // Nearest refusals: a guest undoes nobody, and a subject must be a key or an account
  await assert.rejects(withdrawSince(guest, { by: memberId.publicKeyHex, sinceMs: since }), /AUTHORITY/);
  await assert.rejects(withdrawSince(owner, { by: 'Calm Otter 3f', sinceMs: since }), { code: 'WITHDRAW_INPUT_INVALID' }, 'a subject is a key or an account');

  const undo = await withdrawSince(owner, { by: guestId.publicKeyHex, sinceMs: since });
  assert.deepEqual([undo.withdrawn, undo.topics], [2, ['wm']], 'only the guest\'s facts since the time are withdrawn');
  assert.deepEqual(undo.refused.map(r => [r.authorHex, r.topics]), [[memberId.publicKeyHex, ['wm']]], 'a fact built on them is listed as refused');
  const trusting = await open(createLogIdentity(), new MemoryBytesStore(), TRUST);
  const cold = await open();
  for (const replica of [owner, guest, member, trusting, cold])
    assert.deepEqual(Object.keys(await windows(replica)).sort(), ['early', 'own'], 'every replica folds the page without them');
  // Nothing left to undo: no second authority fact
  assert.equal((await withdrawSince(owner, { by: guestId.publicKeyHex, sinceMs: since })).withdrawn, 0, 'nothing already withdrawn is withdrawn again');
}

test('undo since a time withdraws only what a guest did after it, on every replica, and lists what others built on it; a guest cannot undo',
  t => undoScenario(t, withdrawSince));

// A copy of session/log-admission.mjs with one guard changed, importing its neighbours and packages from where they are
async function mutatedAdmission(t, fragment, replacement) {
  const dir = new URL('../../session/', import.meta.url);
  const source = readFileSync(new URL('log-admission.mjs', dir), 'utf8');
  assert.equal(source.split(fragment).length - 1, 1, `the fragment ${fragment} matches exactly once`);
  const copy = source.replace(fragment, replacement).replace(/from '(\.\.?\/[^']+)'/gu, (_, rel) => `from '${new URL(rel, dir).href}'`)
    // and its packages from this checkout's node_modules (the copy lives outside it)
    .replace(/from '(@chronolog\/[^']+)'/gu, (_, name) => `from '${import.meta.resolve(name)}'`);
  const folder = tempDir(t, 'moderation-mutant-');
  const file = join(folder, 'log-admission.mjs');
  writeFileSync(file, copy);
  return (await import(pathToFileURL(file).href)).withdrawSince;
}

const UNDO_MUTATIONS = [
  ["const start = { authorTimeMs: sinceMs - 1, factId: 'f'.repeat(64) };", 'const start = undefined;', 'only the guest\'s facts since the time are withdrawn'],
  ['(account !== null ? c.credentialAccount === account : c.authorHex === subject)', '(account !== null ? c.credentialAccount === account : true)', 'only the guest\'s facts since the time are withdrawn'],
  ['others.has(c.factId) && !accepted(c)', 'false', 'a fact built on them is listed as refused'],
  ['out.filter(c => c.withdrawn !== true)', 'out', 'nothing already withdrawn is withdrawn again'],
  ['if (!WITHDRAW_SUBJECT.test(subject) || ', 'if (', 'a subject is a key or an account'],
];

test('undo since a time: every guard, mutated, fails its designated assertion', async t => {
  for (const [fragment, replacement, designated] of UNDO_MUTATIONS) {
    const mutant = await mutatedAdmission(t, fragment, replacement);
    const cleanups = [];
    const error = await undoScenario({ after: fn => cleanups.push(fn) }, mutant).then(() => null, e => e);
    for (const fn of cleanups.reverse()) await fn();
    assert.ok(error, `the mutation for "${designated}" survived`);
    assert.equal(error.code, 'ERR_ASSERTION', `the mutation for "${designated}" failed another way: ${error.message}`);
    assert.ok(error.message.includes(designated), `the mutation for "${designated}" failed another assertion: ${error.message.split('\n')[0]}`);
  }
});

test('the guest name an admin sees comes from the key, never from what the guest says', async () => {
  const { guestName } = await import('../../docs/tutorial/templates/desktop/guest-name.mjs');
  const key = createHash('sha256').update('k').digest('hex');
  assert.equal(guestName(key.slice(0, 4)), guestName(key.slice(0, 4).toUpperCase()));
  assert.match(guestName(key.slice(0, 4)), /^[A-Z][a-z]+ [A-Z][a-z]+ [0-9a-f]{2}$/);
});

test('the panel says who each visitor is and what they may do, from the page rules, not from what anyone claims', async () => {
  const m = await import('../../docs/tutorial/templates/desktop/moderation.mjs');
  const me = 'a1b2'.padEnd(64, '0');
  const anyone = { who: 'anyone', topics: null };
  const base = { publicKey: me, phase: 'waiting-admission', administrator: false, banned: [], guests: anyone, members: [], access: 'write-anonymous' };
  const role = (admission, names = { signedIn: false }) => m.roleOf({ admission: { ...base, ...admission }, names }).role;
  assert.equal(role({}), 'guest');
  assert.equal(role({}, { signedIn: true, account: 'gh:1' }), 'signed-in-guest');
  assert.equal(role({ banned: [me] }), 'banned', 'a banned key reads as banned');
  assert.equal(role({ banned: ['account:gh:1'] }, { signedIn: true, account: 'gh:1' }), 'banned', 'a banned account reads as banned');
  assert.equal(role({ guests: null, access: 'read' }), 'visitor');
  assert.equal(role({ guests: { who: 'signed-in', topics: null } }), 'visitor', 'an anonymous visitor on a sign-in page only watches');
  assert.equal(role({ phase: 'admitted', members: [{ publicKey: me, self: true, writer: true }] }), 'member');
  assert.equal(role({ administrator: true, phase: 'admitted' }), 'admin');

  const yes = (admission, what, names) => m.rightsOf({ admission: { ...base, ...admission }, names }).find(l => l.what.startsWith(what))?.yes;
  assert.equal(yes({}, 'Type in shared terminals'), true);
  assert.equal(yes({ guests: { who: 'anyone', topics: ['vfs', 'wm'] } }, 'Type in shared terminals'), false, 'guest topics without programs: guests watch terminals');
  assert.equal(yes({}, 'Run a command as root'), false, 'guests never ask for root');
  assert.equal(yes({}, 'Kick, ban'), false);
  assert.equal(yes({ administrator: true, phase: 'admitted' }, 'Kick, ban'), true);
  assert.match(m.rightsOf({ admission: { ...base, guests: { ...anyone, limits: { perKey: 10, perLog: 100 } } } }).find(l => l.what === 'How much you can change').why, /Up to 10 changes a minute.*100 a minute/);
  assert.deepEqual(m.rightsOf({ admission: { ...base, banned: [me] } }).map(l => l.yes), [true, false]);
  const watch = m.rightsOf({ admission: base, watchOnly: ['Fifteen'] }).find(l => l.what === 'Use “Fifteen”');
  assert.equal(watch.yes, false);

  // The admin's list: guests present and banned, named by key; members and the admin itself are not listed
  const guestKey = 'c0de'.padEnd(64, '1'), memberKey = 'beef'.padEnd(64, '2'), bannedKey = 'dead'.padEnd(64, '3');
  const list = m.guestList({
    people: [{ device: guestKey, label: 'Page Owner' }, { device: memberKey, label: 'Ada' }, { device: me, label: 'me' }, { device: 'not-a-key', label: 'x' }],
    admission: { ...base, administrator: true, members: [{ publicKey: memberKey }], banned: [bannedKey] },
    wm: { windows: { a: { id: 'a', title: 'Shell', owner: guestKey }, b: { id: 'b', owner: memberKey, seats: [{ author: guestKey }, null] } } },
    procs: { p1: { pid: 'p1', procTopic: 'proc-tree/root', owner: guestKey, status: 'yielded' }, p2: { pid: 'p2', owner: guestKey, status: 'exited' } },
  });
  assert.deepEqual(list.map(g => [g.key, g.name, g.says, g.banned, g.windows, g.seats, g.pids]), [
    [guestKey, m.nameOfKey(guestKey), 'Page Owner', false, ['Shell'], 1, [{pid:'p1', procTopic:'proc-tree/root'}]],
    [bannedKey, m.nameOfKey(bannedKey), null, true, [], 0, []],
  ]);

  // Terminals off: every bound topic but the program topics; on: every topic
  const bindings = { domains: [{ topics: ['wm', 'vfs', 'proc-tree', 'proc-tree/root', 'os/desktop', 'os/journals', 'mail'] }, { topics: ['db'] }] };
  assert.deepEqual(m.guestTopics(bindings, false), ['db', 'mail', 'vfs', 'wm']);
  assert.equal(m.guestTopics(bindings, true), null);
  assert.deepEqual(m.kickUpdates(guestKey, [{pid:'p1', procTopic:'proc-tree/root'}]).procs[0][0].input, { command: 'signal', arguments: { pid: 'p1', signal: 'SIGKILL' } });
  assert.equal(m.moderationRefusal('rejected: wm:guest_read_only'), 'An administrator made this window watch-only for guests.');
  assert.equal(m.moderationRefusal('quota'), 'Too many changes this minute. Wait a moment and try again.');
  assert.equal(m.moderationRefusal('wm:gui_stale'), null);

  // A program window: watch-only is typing and Ctrl-C for members (the process tree's setPermissions)
  assert.deepEqual(m.processAccessUpdate({pid:'p1',procTopic:'proc-tree/root'}, true).input, { command: 'setPermissions', arguments: { pid: 'p1', permissions: { deliver: 'members', signal: 'members' } } });
  const { roomProcessPermissions } = await import('@tendriller/kit/helpers/provisional-proc');
  assert.deepEqual(m.processAccessUpdate({pid:'p1',procTopic:'proc-tree/root'}, false, roomProcessPermissions(anyone)).input.arguments.permissions, { deliver: 'anyone', signal: 'owner' },
    'opening it again gives back the page\'s rules for guests');
  assert.deepEqual(m.processAccessUpdate({pid:'p1',procTopic:'proc-tree/root'}, false, roomProcessPermissions(null)).input.arguments.permissions, { deliver: 'writers', signal: 'writers' });
  assert.equal(m.processWatchOnly({ permissions: { deliver: 'members', signal: 'members', compute: 'anyone' } }), true);
  assert.equal(m.processWatchOnly({ permissions: { deliver: 'members', signal: 'anyone' } }), false, 'a guest who can still stop it is not only watching');
  assert.equal(m.moderationRefusal('rejected: proc:deliver_denied'), 'An administrator made this window watch-only for guests.');
});

test('two guest devices and a fresh reader agree on demo close after an ordinary page reopen', async t => {
  const { owner, open } = await fixture(t, desktopInitialTopics({ demoMode: true }));
  const first = await open();
  const id = 'shell';
  assert.equal((await settle(first, update('wm', 'openWindow', { id, kind: 'terminal' }))).outcome, 'accepted');
  await owner.sync();
  // Later agent/browser opens bind the ordinary topic map, without another initial state.
  await bindPageTopics(owner, { cas: owner.cas, topics, imports });
  const second = await open();
  const { order } = (await windows(second))[id];
  assert.equal((await settle(second, update('wm', 'closeWindow', { id, order }))).outcome, 'accepted');
  for (const app of [first, second, owner, await open(), await open(undefined, undefined, TRUST)]) {
    assert.equal((await windows(app))[id], undefined);
    assert.equal((await app.query('wm', { query: 'wm', arguments: {} })).demoMode, true);
  }
});

test('withdrawSince pages to the end even when commands carry no author time', async () => {
  const by = 'ab'.repeat(32);
  // 300 final commands; the first page ends in commands without an author time (a cursor read
  // from those as time 0 restarted the walk from the start, forever)
  const all = Array.from({ length: 300 }, (_, i) => ({ factId: i.toString(16).padStart(64, '0'), authorHex: by,
    authorTimeMs: i >= 250 && i < 256 ? null : 1_000 + i, parts: [{ topic: 'chat', outcome: 'accepted' }] }));
  let calls = 0;
  const finalCommands = (_domain, { after, limit }) => {
    if (++calls > 50) throw new Error('withdrawSince kept paging');
    const at = all.findIndex(c => c.factId === after.factId && c.authorTimeMs === after.authorTimeMs);
    return all.slice(at + 1, at + 1 + limit);
  };
  let withdrawn = null;
  const app = { genesis: { domains: [{ domain: 'app' }] },
    session: { finalCommands, provisionalCommands: () => [] },
    withdraw: async ids => { withdrawn = ids; }, sync: async () => {} };
  const result = await withdrawSince(app, { by, sinceMs: 0 });
  assert.equal(result.withdrawn, 300, 'every command once, the undated ones included');
  assert.equal(new Set(withdrawn).size, 300);
  assert.equal(calls, 4, "two pages for the walk before the undo, two for the one after");
});
