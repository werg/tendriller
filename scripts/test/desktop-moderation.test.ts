// Desktop moderation: kick, watch-only app windows for guests, guest window caps, and the log's
// own bans. Each control has a successful case and the nearest refused one.
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { bindPageTopics, pageLogSettings } from '../../session/log-page.ts';
import * as admission from '../../session/log-admission.ts';
import { createBuiltinRuntime, createLog, createLogIdentity, LogApplicationSession, LogService, notaryPolicy, sqliteProvider } from '@chronolog/peer-session/log-service';
import { setGrant } from '../../session/log-grants.ts';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { desktopInitialTopics, imports, topics } from '../../docs/tutorial/templates/desktop/domain.ts';
import { fake } from './helpers/fake.ts';

interface WmWindowState {
  id: string;
  guests?: string;
  order: number;
  epoch: number;
  seats: Array<{ author: string } | null>;
  points: Array<{ id: string }>;
}

interface WmState {
  windows: Record<string, WmWindowState>;
}

interface WmResult {
  ok: boolean;
  code?: string;
  state: WmState;
}

interface WmCtx {
  can(word: string, asking?: { readonly who?: string }): boolean;
  topic(name: string): unknown;
}

interface WmTx {
  author: string;
  account?: string;
  authorTimestampMs: number;
  opId: string;
  guest?: { account: string | null };
  updateIndex?: number;
  updates?: Array<{ topic: string }>;
  payload: { command: string; arguments: Record<string, unknown> };
}

interface WmReducer {
  reduce(state: WmState | null, tx: WmTx, ctx: WmCtx): WmResult;
  query(state: WmState | null, req: { query?: string; arguments?: Record<string, unknown> } | null, ctx?: WmCtx): { demoMode?: boolean; windows: Record<string, WmWindowState> };
}

type DerivePolicy = NonNullable<Parameters<typeof LogApplicationSession.open>[0]['derive']>['policy'];

interface OpenSession {
  id: string;
  publicKeyHex: string;
  sync(): Promise<void>;
  close(): Promise<void>;
  query(topic: string, input: unknown): Promise<unknown>;
  submit(submission: unknown): Promise<{ materialized(): Promise<{ outcome: string; rejectionCode?: string }> }>;
  admitMember(args: { principalHex: string; role: string }): Promise<unknown>;
  ban(principalHex: string, active?: boolean): Promise<unknown>;
  banned(): Iterable<string>;
  cas: LogApplicationSession['cas'];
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
  const wm = ((await import(`data:text/javascript,${encodeURIComponent(`${source}\n// load ${++loads}`)}`)) as { default: WmReducer }).default;
  // As on a log: `can` without `who` is about the author
  return { ...wm, reduce: (state, tx, ctx) => wm.reduce(state, tx, { ...ctx, can: (word, asking) => ctx.can(word, { who: tx.author, ...asking }) }) };
}

const ADMIN = 'a'.repeat(64), GUEST = 'b'.repeat(64), OTHER = 'c'.repeat(64), MEMBER = 'd'.repeat(64);
const ctx = (): WmCtx => ({ can: (word, { who } = {}) => word === 'bind' && who === ADMIN, topic: () => undefined });
// A guest fact carries tx.guest (account null: anonymous); a member's does not
// `log-admission.d.mts` does not declare it.
const { withdrawSince } = admission;
const tx = (
  author: string,
  command: string,
  args: Record<string, unknown> = {},
  { guest = author !== ADMIN && author !== MEMBER, account = null, at = 10_000 }: { guest?: boolean; account?: string | null; at?: number } = {},
): WmTx => ({
  author, ...(account && !guest ? { account } : {}), authorTimestampMs: at, opId: 'op-' + command,
  ...(guest ? { guest: { account } } : {}), payload: { command, arguments: args },
});
const build = 'e'.repeat(64);
const point = (id: string) => ({ id, file: id, parent: null, path: '/', size: 2, length: 2, gzip: false, digest: build, label: id, action: { summary: id } });

const checks: Record<string, (wm: WmReducer) => Promise<void>> = {
  async demoClose(wm) {
    const open = (state: WmState | null, args: Record<string, unknown>): WmState => {
      const request = tx(ADMIN, 'openWindow', args);
      if (!args.pid) return wm.reduce(state, request, ctx()).state;
      return wm.reduce(state, { ...request, updateIndex: 1, updates: [{ topic: 'proc-tree/' + String(args.pid) }, { topic: 'wm' }] },
        { ...ctx(), topic: () => ({ procs: { [String(args.pid)]: { pid: args.pid } } }) }).state;
    };
    const args = { id: 'terminal', pid: 'job' };
    const close = { id: args.id, order: 1 };
    const ordinary = open(null, args);
    assert.equal(wm.reduce(ordinary, tx(GUEST, 'closeWindow', { ...close, demoMode: true }), ctx()).code,
      'wm:not_window_owner', 'command arguments cannot opt a room into demo close');
    assert.equal(desktopInitialTopics({ demoMode: 'true' }), topics);
    const topic = desktopInitialTopics({ demoMode: true }).wm;
    assert.ok('initialState' in topic);
    const state = open(topic.initialState as unknown as WmState, args);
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
    s = wm.reduce(s, tx(MEMBER, 'openWindow', { id: 'game', kind: 'gui', appName: 'chess', build }), ctx()).state;
    // Before: a guest saves a point and takes a seat
    const saved = wm.reduce(s, tx(GUEST, 'saveGui', { id: 'app', build, base: null, point: point('g1') }), ctx());
    assert.equal(saved.ok, true, saved.code);
    s = saved.state;
    // A guest may not make another's window watch-only, nor its own (it is a guest), nor may a member make someone else's
    assert.equal(wm.reduce(s, tx(GUEST, 'setWindowAccess', { id: 'app', guests: 'read' }), ctx()).code, 'wm:not_window_owner');
    // ...not even on a window it opened: a guest could otherwise lock out the other guests at will
    const own = wm.reduce(s, tx(GUEST, 'openWindow', { id: 'own', kind: 'gui', appName: 'fifteen', build }), ctx()).state;
    assert.equal(wm.reduce(own, tx(GUEST, 'setWindowAccess', { id: 'own', guests: 'read' }), ctx()).code, 'wm:not_window_owner', 'a guest cannot change window access');
    assert.equal(wm.reduce(s, tx(OTHER, 'setWindowAccess', { id: 'app', guests: 'read' }, { guest: false }), ctx()).code, 'wm:not_window_owner', "a member cannot change another member's window");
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
      updateIndex: 1, updates: [{ topic: 'proc-tree/pi-1' }, { topic: 'wm' }] },
      { ...ctx(), topic: () => ({ procs: { 'pi-1': { pid: 'pi-1' } } }) }).state;
    // A terminal's commands and a process's input bypass the wm topic: the flag is refused, not faked
    assert.equal(wm.reduce(s, tx(ADMIN, 'setWindowAccess', { id: 'sh', guests: 'read' }), ctx()).code, 'wm:access_unsupported', 'a terminal window cannot be made watch-only here');
    assert.equal(wm.reduce(s, tx(ADMIN, 'setWindowAccess', { id: 'p', guests: 'read' }), ctx()).code, 'wm:access_unsupported', 'a process window cannot be made watch-only here');
    assert.equal(wm.reduce(s, tx(ADMIN, 'setWindowAccess', { id: 'nope', guests: 'read' }), ctx()).code, 'wm:window_missing');
    assert.equal(wm.reduce(s, tx(ADMIN, 'setWindowAccess', { id: 'sh', guests: 'yes' }), ctx()).code, 'wm:invalid_access');
  },
  async kick(wm) {
    let s: WmState | null = null;
    const opens: [string, string, { account?: string }?][] = [
      [GUEST, 'g1'], [GUEST, 'g2'], [OTHER, 'o1'], [MEMBER, 'm1'], [OTHER, 's1', { account: 'acct-9' }],
    ];
    for (const [who, id, opts] of opens)
      s = wm.reduce(s, tx(who, 'openWindow', { id, kind: 'terminal' }, opts), ctx()).state;
    s = wm.reduce(s, tx(MEMBER, 'openWindow', { id: 'game', kind: 'gui', appName: 'chess', build }), ctx()).state;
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
    assert.deepEqual(Object.keys(kicked.state.windows).sort(), ['game', 'm1', 'o1', 's1'], "a kick removes exactly the guest's windows");
    assert.deepEqual(kicked.state.windows.game.seats.map(x => x?.author ?? null), [null, OTHER], "a kick frees the guest's seat");
    assert.equal(kicked.state.windows.game.epoch, s.windows.game.epoch + 1);
    // By account: the signed-in guest's windows and seats, whatever key held them
    const byAccount = wm.reduce(kicked.state, tx(ADMIN, 'kick', { subject: 'account:acct-9' }), ctx()).state;
    assert.deepEqual(Object.keys(byAccount.windows).sort(), ['game', 'm1', 'o1']);
    assert.deepEqual(byAccount.windows.game.seats, [null, null], 'a kick by account frees the seats its keys hold');
  },
  async caps(wm) {
    let s: WmState | null = null;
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
    const changed = (a: Record<string, unknown>, b: Record<string, unknown>) =>
      [...Object.keys(a), ...Object.keys(b)].filter(id => !(id in a) || !(id in b)).sort();
    assert.deepEqual(changed(s.windows, own.state.windows), ['o0', 'o2'], "a guest's open evicts only its own window");
    // A newcomer with no window of its own is told the room is full
    assert.equal(wm.reduce(own.state, tx('f'.repeat(64), 'openWindow', { id: 'n0', kind: 'terminal' }), ctx()).code, 'wm:room_full', 'a guest with no window cannot evict others');
    // A member still makes room as before: the oldest unpinned window, whoever opened it
    const member = wm.reduce(own.state, tx('9'.repeat(64), 'openWindow', { id: 'x0', kind: 'terminal' }, { guest: false }), ctx());
    assert.equal(member.ok, true, member.code);
    assert.deepEqual(changed(own.state.windows, member.state.windows), ['m0', 'x0']);
  },
};

for (const [name, check] of Object.entries(checks)) test(`wm moderation: ${name}`, async () => check(await loadWm()));

// The same rules on a real page log: the fold refuses on every replica alike, trusting and
// executing, warm and cold, and a ban is the log's own authority fact.
const update = (topic: string, command: string, args: Record<string, unknown>) => ({ topic, command, input: { command, arguments: args } });
// The writer's own fold of the write (nothing waits for finality), then the others' facts
const settle = async (app: OpenSession, ...updates: ReturnType<typeof update>[]) => {
  const op = await app.submit({ updates });
  const done = await op.materialized();
  await app.sync();
  return done;
};
/** Visitors write in the unified Desktop domain without joining: a `writer` grant to `@anyone` on `topic:/`. */
const openOsToGuests = (app: LogApplicationSession) => setGrant(app, '@anyone', 'writer', 'topic:/');
const TRUST = { mode: 'trust' as const, threshold: 1, trustedSigners: '*' as const };

async function fixture(t: TestContext, bindings: typeof topics = topics) {
  const hostIdentity = createLogIdentity();
  const host = new LogService({ identity: hostIdentity, store: new MemoryBytesStore() });
  const identity = createLogIdentity();
  // Anchored by its host, as a page log is by default, with windows short enough for a test
  const genesis = await createLog(host, {
    creator: identity,
    finality: notaryPolicy(hostIdentity.publicKeyHex, { quietMs: 3_000, intervalMs: 20 }),
    settings: pageLogSettings(fake({ topics: { ...topics, 'os/desktop': {}, procs: {} }, privateLog: false })),
  });
  async function open(who = createLogIdentity(), store = new MemoryBytesStore(), policy: DerivePolicy = { mode: 'execute' }): Promise<OpenSession> {
    const app = await LogApplicationSession.open({
      host, genesis, identity: who, store, syncIntervalMs: 0, prefetch: false, derive: { policy },
      builtins: createBuiltinRuntime({ providers: [sqliteProvider()] }),
    });
    t.after(() => app.close());
    await app.sync();
    return app as unknown as OpenSession;
  }
  const owner = await open(identity);
  await bindPageTopics(owner as unknown as LogApplicationSession, { cas: owner.cas, topics: bindings, imports });
  await openOsToGuests(owner as unknown as LogApplicationSession);
  await owner.sync();
  return { owner, open, host, genesis, identity };
}
const windows = async (app: OpenSession): Promise<Record<string, WmWindowState>> => {
  await app.sync();
  return ((await app.query('wm', { query: 'wm', arguments: {} })) as { windows: Record<string, WmWindowState> }).windows;
};

test('a watch-only app window refuses guest saves in the fold of every replica; members still save', async t => {
  const { owner, open } = await fixture(t);
  const guest = await open();
  const memberId = createLogIdentity();
  await owner.admitMember({ principalHex: memberId.publicKeyHex, role: 'writer' });
  const member = await open(memberId);
  const save = (app: OpenSession, id: string, base: string | null) =>
    settle(app, update('wm', 'saveGui', { id: 'app', build, base, point: { ...point(id), parent: base } }));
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
  const openWin = (app: OpenSession, id: string) => settle(app, update('wm', 'openWindow', { id, kind: 'terminal' }));
  assert.equal((await openWin(guest, 'g1')).outcome, 'accepted');
  assert.equal((await openWin(other, 'o1')).outcome, 'accepted');
  // Nearest refusals: a guest asserts no authority, and the wm kick needs an administrator
  await assert.rejects(guest.ban(other.publicKeyHex), /AUTHORITY|GUEST|UNAUTHORIZED/);
  assert.equal((await settle(guest, update('wm', 'kick', { subject: other.publicKeyHex }))).rejectionCode, 'wm:admin_only');
  assert.deepEqual([...owner.banned()], []);
  // The admin kicks and bans the guest
  assert.equal((await settle(owner, update('wm', 'kick', { subject: guest.id }))).outcome, 'accepted');
  await owner.ban(guestId.publicKeyHex);
  await guest.sync();
  const refused = await openWin(guest, 'g2');
  assert.equal(refused.outcome, 'rejected', "a banned guest's write is refused");
  const trusting = await open(createLogIdentity(), new MemoryBytesStore(), TRUST);
  const executing = await open();
  for (const replica of [owner, other, trusting, executing]) {
    assert.deepEqual(Object.keys(await windows(replica)).sort(), ['o1'], 'every replica folds the kick and the refusal alike');
    assert.deepEqual([...replica.banned()], [`pid:${guest.id}`]);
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

test('the panel reads the bans as the page lists them: a banned guest is badged and stays listed to unban once gone; a banned account reads as banned', async t => {
  const m = await import('../../docs/tutorial/templates/desktop/moderation.ts');
  const { owner, open } = await fixture(t);
  const guest = await open(), other = await open();
  const extensions = admission.admissionExtensions(owner as unknown as LogApplicationSession).methods;
  await extensions['admission.ban']({ subject: guest.id });
  await extensions['admission.ban']({ subject: 'account:gh:1' });
  const rules = await extensions['admission.state']();
  // While the guest is still present, and once its presence has aged out
  for (const people of [[{ device: guest.id }, { device: other.id }], [{ device: other.id }]]) {
    const rows = m.guestList({ people, admission: rules }).map(g => [g.key, g.name, g.banned]);
    assert.deepEqual(rows.sort(), [[guest.id, m.nameOfKey(guest.id), true], [other.id, m.nameOfKey(other.id), false]].sort());
  }
  // Each visitor's own panel, from the rules its own device reads
  const role = async (visitor: OpenSession, account: string | null) => {
    await visitor.sync();
    const own = await admission.admissionExtensions(visitor as unknown as LogApplicationSession).methods['admission.state']();
    return m.roleOf({ admission: own, names: { account, signedIn: account !== null } }).role;
  };
  assert.equal(await role(guest, null), 'banned');
  assert.equal(await role(other, 'gh:1'), 'banned', 'a banned account reads as banned on a device of its own');
  assert.notEqual(await role(other, 'gh:2'), 'banned', 'another account is not banned');
  // Unban by the row the panel lists
  await extensions['admission.ban']({ subject: guest.id, banned: false });
  const lifted = await extensions['admission.state']();
  assert.deepEqual(m.guestList({ people: [{ device: other.id }], admission: lifted }).map(g => [g.key, g.banned]), [[other.id, false]]);
});

for (const access of ['write', 'write-anonymous'] as const) {
  const covered = access === 'write';
  test(`Ban on a ${access} page ${covered ? 'covers the signed-in account on every device, and Unban lifts both' : 'stays with the one browser'}`, async t => {
    const m = await import('../../docs/tutorial/templates/desktop/moderation.ts');
    const { owner, open, host, genesis, identity } = await fixture(t);
    await admission.admissionExtensions(owner as unknown as LogApplicationSession).methods['admission.access'](access);
    await owner.sync();
    const signedIn = async (accountId: string) => {
      const who = createLogIdentity();
      const app = await open(who);
      (app as unknown as LogApplicationSession).writeAsGuest({ accountId, attestation: host.issueJoinAttestation(genesis.logId, { deviceHex: who.publicKeyHex, accountId, issuedAtMs: Date.now() }) });
      return app;
    };
    const openWin = async (app: OpenSession, id: string) => { await app.sync(); return (await settle(app, update('wm', 'openWindow', { id, kind: 'terminal' }))).outcome; };
    const first = await signedIn('gh:7'), second = await signedIn('gh:7'), stranger = await signedIn('gh:8');
    assert.equal(await openWin(first, 'w1'), 'accepted');
    await owner.sync();
    const ownerAdmission = admission.admissionExtensions(owner as unknown as LogApplicationSession).methods;
    const done = await ownerAdmission['admission.ban'](m.banInput(await ownerAdmission['admission.state'](), { key: first.id }));
    assert.deepEqual([done.accounts, done.banned], covered ? [['gh:7'], ['acct:gh:7', `pid:${first.id}`]] : [[], [`pid:${first.id}`]]);
    assert.equal(await openWin(first, 'w2'), 'rejected');
    assert.equal(await openWin(second, 'w3'), covered ? 'rejected' : 'accepted', 'the same account from another device');
    assert.equal(await openWin(stranger, 'w4'), 'accepted', 'another account');
    // Unban from another device of the owner that has nothing but the log
    const later = await open(identity);
    const lifted = await admission.admissionExtensions(later as unknown as LogApplicationSession).methods['admission.ban']({ subject: first.id, banned: false });
    assert.deepEqual([lifted.accounts, lifted.banned], [covered ? ['gh:7'] : [], []]);
    assert.equal(await openWin(first, 'w5'), 'accepted');
    assert.equal(await openWin(second, 'w6'), 'accepted', 'the account gets back in');
  });
}

async function undoScenario(t: TestContext, undoFn: typeof withdrawSince) {
  const { owner, open } = await fixture(t);
  const guestId = createLogIdentity();
  const guest = await open(guestId);
  const memberId = createLogIdentity();
  await owner.admitMember({ principalHex: memberId.publicKeyHex, role: 'writer' });
  const member = await open(memberId);
  const pause = () => new Promise(resolve => setTimeout(resolve, 25));
  const openWin = (app: OpenSession, id: string) => settle(app, update('wm', 'openWindow', { id, kind: 'gui', appName: 'fifteen', build }));
  const saveOn = (app: OpenSession, id: string, pointId: string) => settle(app, update('wm', 'saveGui', { id, build, base: null, point: point(pointId) }));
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
  await assert.rejects(undoFn(guest as unknown as LogApplicationSession, { by: memberId.publicKeyHex, sinceMs: since }), /AUTHORITY/);
  await assert.rejects(undoFn(owner as unknown as LogApplicationSession, { by: 'Calm Otter 3f', sinceMs: since }), { code: 'WITHDRAW_INPUT_INVALID' }, 'a subject is a key or an account');

  const undo = await undoFn(owner as unknown as LogApplicationSession, { by: guestId.publicKeyHex, sinceMs: since });
  assert.deepEqual([undo.withdrawn, undo.topics], [2, ['wm']], "only the guest's facts since the time are withdrawn");
  assert.deepEqual(undo.refused.map(r => [r.authorHex, r.topics]), [[member.id, ['wm']]], 'a fact built on them is listed as refused');
  const trusting = await open(createLogIdentity(), new MemoryBytesStore(), TRUST);
  const cold = await open();
  for (const replica of [owner, guest, member, trusting, cold])
    assert.deepEqual(Object.keys(await windows(replica)).sort(), ['early', 'own'], 'every replica folds the page without them');
  // Nothing left to undo: no second authority fact
  assert.equal((await undoFn(owner as unknown as LogApplicationSession, { by: guestId.publicKeyHex, sinceMs: since })).withdrawn, 0, 'nothing already withdrawn is withdrawn again');
}

test('undo since a time withdraws only what a guest did after it, on every replica, and lists what others built on it; a guest cannot undo',
  t => undoScenario(t, withdrawSince));

test('the panel says who each visitor is and what they may do, from the page rules, not from what anyone claims', async () => {
  const m = await import('../../docs/tutorial/templates/desktop/moderation.ts');
  const me = 'a1b2'.padEnd(64, '0');
  const anyone = { who: 'anyone' as const, topics: null };
  const base = { publicKey: me, phase: 'waiting-admission', administrator: false, banned: [] as string[], guests: anyone, members: [] as { publicKey: string; self?: boolean; writer?: boolean }[], access: 'write-anonymous' };
  const role = (admissionPatch: Record<string, unknown>, names: { signedIn?: boolean; account?: string } = { signedIn: false }) =>
    m.roleOf({ admission: { ...base, ...admissionPatch }, names }).role;
  assert.equal(role({}), 'guest');
  assert.equal(role({}, { signedIn: true, account: 'gh:1' }), 'signed-in-guest');
  assert.equal(role({ banned: [`pid:${me}`] }), 'banned', 'a banned key reads as banned');
  assert.equal(role({ banned: ['acct:gh:1'] }, { signedIn: true, account: 'gh:1' }), 'banned', 'a banned account reads as banned');
  assert.equal(role({ guests: null, access: 'read' }), 'visitor');
  assert.equal(role({ guests: { who: 'signed-in', topics: null } }), 'visitor', 'an anonymous visitor on a sign-in page only watches');
  assert.equal(role({ phase: 'admitted', members: [{ publicKey: me, self: true, writer: true }] }), 'member');
  assert.equal(role({ administrator: true, phase: 'admitted' }), 'admin');

  const yes = (admissionPatch: Record<string, unknown>, what: string, names?: { signedIn?: boolean; account?: string }) =>
    m.rightsOf({ admission: { ...base, ...admissionPatch }, names }).find(l => l.what.startsWith(what))?.yes;
  assert.equal(yes({}, 'Type in shared terminals'), true);
  assert.equal(yes({ guests: { who: 'anyone', topics: ['vfs', 'wm'] } }, 'Type in shared terminals'), false, 'guest topics without programs: guests watch terminals');
  assert.equal(yes({}, 'Run a command as root'), false, 'guests never ask for root');
  assert.equal(yes({}, 'Kick guests'), false);
  assert.equal(yes({ administrator: true, phase: 'admitted' }, 'Kick guests'), true);
  assert.equal(yes({ administrator: true, phase: 'admitted' }, 'Ban guests'), false, 'an administrator who is no owner may not ban');
  assert.equal(yes({ administrator: true, canModerate: true, phase: 'admitted' }, 'Ban guests'), true);
  assert.deepEqual(m.rightsOf({ admission: { ...base, banned: [`pid:${me}`] } }).map(l => l.yes), [true, false]);
  const watch = m.rightsOf({ admission: base, watchOnly: ['Fifteen'] }).find(l => l.what === 'Use “Fifteen”');
  assert.equal(watch?.yes, false);

  // The admin's list: guests present and banned, named by key; members and the admin itself are not listed
  const guestKey = 'c0de'.padEnd(64, '1'), memberKey = 'beef'.padEnd(64, '2'), bannedKey = 'dead'.padEnd(64, '3');
  const list = m.guestList({
    people: [{ device: guestKey, label: 'Page Owner' }, { device: memberKey, label: 'Ada' }, { device: me, label: 'me' }, { device: 'not-a-key', label: 'x' }],
    admission: { ...base, administrator: true, members: [{ publicKey: memberKey }], banned: [`pid:${bannedKey}`, 'acct:gh:9'] },
    wm: { windows: { a: { id: 'a', kind: 'terminal', title: 'Shell', owner: guestKey }, b: { id: 'b', kind: 'terminal', owner: memberKey, seats: [{ author: guestKey }, null] } } },
    procs: { p1: { pid: 'p1', procTopic: 'proc-tree/root', owner: guestKey, status: 'yielded' }, p2: { pid: 'p2', procTopic: 'proc-tree/root', owner: guestKey, status: 'exited' } },
  });
  assert.deepEqual(list.map(g => [g.key, g.name, g.says, g.banned, g.windows, g.seats, g.pids]), [
    [guestKey, m.nameOfKey(guestKey), 'Page Owner', false, ['Shell'], 1, [{ pid: 'p1', procTopic: 'proc-tree/root' }]],
    [bannedKey, m.nameOfKey(bannedKey), null, true, [], 0, []],
  ]);

  // Terminals off: every bound topic but the program topics; on: every topic
  const bindings = { domains: [{ topics: ['wm', 'vfs', 'proc-tree', 'proc-tree/root', 'os/desktop', 'os/journals', 'mail'] }, { topics: ['db'] }] };
  assert.deepEqual(m.guestTopics(bindings, false), ['db', 'mail', 'vfs', 'wm']);
  assert.equal(m.guestTopics(bindings, true), null);
  assert.deepEqual(m.kickUpdates(guestKey, [{ pid: 'p1', procTopic: 'proc-tree/root' }]).procs[0][0].input, { command: 'signal', arguments: { pid: 'p1', signal: 'SIGKILL' } });
  // A program window: watch-only is typing and Ctrl-C for members (the process tree's setPermissions)
  assert.deepEqual(m.processAccessUpdate({ pid: 'p1', procTopic: 'proc-tree/root' }, true).input, { command: 'setPermissions', arguments: { pid: 'p1', permissions: { deliver: 'members', signal: 'members' } } });
  const { roomProcessPermissions } = await import('@tendriller/kit/helpers/proc-operation');
  assert.deepEqual(m.processAccessUpdate({ pid: 'p1', procTopic: 'proc-tree/root' }, false, roomProcessPermissions(anyone)).input.arguments.permissions, { deliver: 'anyone', signal: 'owner' },
    "opening it again gives back the page's rules for guests");
  assert.deepEqual(m.processAccessUpdate({ pid: 'p1', procTopic: 'proc-tree/root' }, false, roomProcessPermissions(null)).input.arguments.permissions, { deliver: 'writers', signal: 'writers' });
  assert.equal(m.processWatchOnly(fake({ permissions: { deliver: 'members', signal: 'members', compute: 'anyone' } })), true);
  assert.equal(m.processWatchOnly(fake({ permissions: { deliver: 'members', signal: 'anyone' } })), false, 'a guest who can still stop it is not only watching');
});

test('two guest devices and a fresh reader agree on demo close after an ordinary page reopen', async t => {
  const { owner, open } = await fixture(t, desktopInitialTopics({ demoMode: true }));
  const first = await open();
  const id = 'shell';
  assert.equal((await settle(first, update('wm', 'openWindow', { id, kind: 'terminal' }))).outcome, 'accepted');
  await owner.sync();
  // Later agent/browser opens bind the ordinary topic map, without another initial state.
  await bindPageTopics(owner as unknown as LogApplicationSession, { cas: owner.cas, topics, imports });
  const second = await open();
  const { order } = (await windows(second))[id];
  assert.equal((await settle(second, update('wm', 'closeWindow', { id, order }))).outcome, 'accepted');
  for (const app of [first, second, owner, await open(), await open(undefined, undefined, TRUST)]) {
    assert.equal((await windows(app))[id], undefined);
    assert.equal(((await app.query('wm', { query: 'wm', arguments: {} })) as { demoMode?: boolean }).demoMode, true);
  }
});

test('withdrawSince pages to the end even when commands carry no author time', async () => {
  const by = 'ab'.repeat(32);
  // 300 final commands; the first page ends in commands without an author time (a cursor read
  // from those as time 0 restarted the walk from the start, forever)
  const all = Array.from({ length: 300 }, (_, i) => ({
    factId: i.toString(16).padStart(64, '0'), authorHex: by,
    authorTimeMs: i >= 250 && i < 256 ? null : 1_000 + i, parts: [{ topic: 'chat', outcome: 'accepted' as const }],
  }));
  let calls = 0;
  const finalCommands = (_domain: string, { after, limit = Infinity }: { after?: { factId: string; authorTimeMs: number | null }; limit?: number } = {}) => {
    if (++calls > 50) throw new Error('withdrawSince kept paging');
    const at = after ? all.findIndex(c => c.factId === after.factId && c.authorTimeMs === after.authorTimeMs) : -1;
    return all.slice(at + 1, at + 1 + limit);
  };
  let withdrawn: string[] | null = null;
  const app = {
    genesis: { settings: {} },
    session: { domains: [{ domain: '/' }], finalCommands, provisionalCommands: () => [] },
    withdraw: async (ids: string[]) => { withdrawn = ids; },
    sync: async () => {},
  };
  const result = await withdrawSince(fake<LogApplicationSession>(app as unknown as Partial<LogApplicationSession>), { by, sinceMs: 0 });
  assert.equal(result.withdrawn, 300, 'every command once, the undated ones included');
  assert.equal(new Set(withdrawn).size, 300);
  assert.equal(calls, 4, 'two pages for the walk before the undo, two for the one after');
});

test('room controls follow process input admission: guests type and fork, and end only their own processes', async () => {
  const { roomProcessPermissions } = await import('@tendriller/kit/helpers/proc-operation');
  const writers = { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' };
  for (const guests of [null, { who: 'signed-in', topics: ['wm'] }, { who: 'anyone', topics: [] }]) {
    assert.deepEqual(roomProcessPermissions(guests), writers);
  }
  for (const guests of [{ who: 'signed-in', topics: ['procs'] }, { who: 'anyone', topics: null }]) {
    assert.deepEqual(roomProcessPermissions(guests), { compute: 'anyone', deliver: 'anyone', signal: 'owner', fork: 'anyone' });
    const restricted: import('@chronolog/wasm-os/shapes').ProcPermissions = { compute: 'binders', deliver: { principals: ['one'] }, signal: 'binders', fork: 'owner' };
    assert.deepEqual(roomProcessPermissions(guests, restricted), restricted);
  }
});
