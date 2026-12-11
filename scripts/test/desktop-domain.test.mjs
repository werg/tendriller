import test from 'node:test';
import assert from 'node:assert/strict';
import { validateSchema, schemas } from '../../contract/index.mjs';
import { captureForkSeed } from '../../session/log-forks.mjs';
import { imports } from '../../docs/tutorial/templates/desktop/domain.mjs';

let loads = 0;

async function loadWm() {
  const stub = `const defineApplicationReducer = spec => ({
    reduce: (state, tx, ctx) => {
      const cmd = tx?.payload?.command;
      const entry = spec.commands?.[cmd];
      if (!entry) return { ok: false, code: 'unknown_command' };
      return entry.run(state, tx.payload.arguments, tx, ctx);
    },
    query: (state, req, ctx) => spec.queries?.[req?.query ?? 'wm']?.run(state, req?.arguments ?? {}, ctx) ?? null,
  });`;
  const source = imports['app/wm']
    .replace("import { defineReducer as defineApplicationReducer } from 'chronolog/reducer';", stub);
  const mod = await import(`data:text/javascript,${encodeURIComponent(`${source}\n// load ${++loads}`)}`);
  return mod.default;
}

async function loadVfs() {
  const reached = [];
  globalThis.__desktopVfsStub = {
    reduce(state, tx, ctx) {
      if (!ctx.can('writer', tx.author)) return { ok: false, code: 'writer_required' };
      reached.push(tx.payload);
      return { ok: true, state: { treeRoot: 'cas:x', ...(state ?? {}) }, events: [] };
    },
    query: () => null,
    describe: () => ({ commands: [], queries: [] }),
  };
  const source = imports['app/vfs']
    .replace("import { vfsComponent } from 'chronolog/vfs';", 'const vfsComponent = globalThis.__desktopVfsStub;')
    .replace("import { componentProgram } from 'chronolog/reducer';", 'const componentProgram = c => c;');
  const mod = await import(`data:text/javascript,${encodeURIComponent(`${source}\n// load ${++loads}`)}`);
  return { vfs: mod.default, reached };
}

const ctx = ({ admin = false, topics = {} } = {}) => ({
  can: (cap, actor) => cap === 'administrator' ? admin : false,
  topic: name => topics[name],
});

const tx = (author, command, args = {}, at = 10_000, opId = 'op-1') => ({
  author,
  account: author,
  authorTimestampMs: at,
  opId,
  payload: { command, arguments: args },
});

test('desktop wm guardrails protect pinned windows, enforce owner-only close, rate-limit proposals, and support admin demoLock + resetDemo', async () => {
  const wm = await loadWm();
  let state = null;

  // Non-admin cannot registerApp, setDemoLock, or resetDemo
  assert.equal(wm.reduce(state, tx('bob', 'registerApp', { name: 'chip8', descriptorRef: 'cas:sha256-' + 'a'.repeat(64) }), ctx()).code, 'wm:admin_only');
  assert.equal(wm.reduce(state, tx('bob', 'setDemoLock', { lockLiveApp: true }), ctx()).code, 'wm:admin_only');
  assert.equal(wm.reduce(state, tx('bob', 'resetDemo', {}), ctx()).code, 'wm:admin_only');

  // Admin opens a pinned starter window
  let res = wm.reduce(state, tx('admin', 'openWindow', { id: 'win-starter', title: 'Canvas Demo', kind: 'canvas', pinned: true }), ctx({ admin: true }));
  assert.equal(res.ok, true);
  state = res.state;
  assert.equal(state.windows['win-starter'].pinned, true);

  // Guest cannot close admin's pinned window
  assert.equal(wm.reduce(state, tx('bob', 'closeWindow', { id: 'win-starter' }), ctx()).code, 'wm:pinned_window');

  // Bob opens a window (non-admin pinned flag is ignored); Alice cannot close Bob's window; Bob can close his own
  res = wm.reduce(state, tx('bob', 'openWindow', { id: 'win-bob', title: 'Bob Canvas', kind: 'canvas', pinned: true }), ctx());
  assert.equal(res.ok, true);
  state = res.state;
  assert.equal(state.windows['win-bob'].pinned, false);
  assert.equal(wm.reduce(state, tx('alice', 'closeWindow', { id: 'win-bob' }), ctx()).code, 'wm:not_window_owner');

  // Per-user window cap (10 windows max for non-admin)
  for (let i = 1; i < 10; i++) {
    res = wm.reduce(state, tx('bob', 'openWindow', { id: `win-bob-${i}`, kind: 'terminal' }), ctx());
    assert.equal(res.ok, true);
    state = res.state;
  }
  assert.equal(wm.reduce(state, tx('bob', 'openWindow', { id: 'win-bob-over', kind: 'terminal' }), ctx()).code, 'wm:window_limit');

  // Proposal cooldown & demoLock
  res = wm.reduce(state, tx('bob', 'openProposal', { id: 'prop-1', title: 'First' }, 10_000), ctx());
  assert.equal(res.ok, true);
  state = res.state;
  assert.equal(wm.reduce(state, tx('bob', 'openProposal', { id: 'prop-2', title: 'Too fast' }, 10_500), ctx()).code, 'wm:rate_limited');
  res = wm.reduce(state, tx('bob', 'openProposal', { id: 'prop-2', title: 'After cooldown' }, 13_000), ctx());
  assert.equal(res.ok, true);
  state = res.state;

  // Admin locks live demo -> non-admin cannot acceptProposal, admin can
  state = wm.reduce(state, tx('admin', 'setDemoLock', { lockLiveApp: true }), ctx({ admin: true })).state;
  assert.equal(wm.reduce(state, tx('bob', 'acceptProposal', { id: 'prop-1' }), ctx()).code, 'wm:demo_locked');
  res = wm.reduce(state, tx('admin', 'acceptProposal', { id: 'prop-1' }), ctx({ admin: true }));
  assert.equal(res.ok, true);
  state = res.state;

  // Admin resetDemo preserves pinned windows and accepted proposals while clearing unpinned clutter
  res = wm.reduce(state, tx('admin', 'resetDemo', {}), ctx({ admin: true }));
  assert.equal(res.ok, true);
  state = res.state;
  assert.ok(state.windows['win-starter']);
  assert.equal(state.windows['win-bob'], undefined);
  assert.ok(state.proposals['prop-1']);
  assert.equal(state.proposals['prop-2'], undefined);
});

test('desktop vfs guardrails block /system writes, oversized blobs, and /shared/app writes under demoLock', async () => {
  const { vfs } = await loadVfs();
  const write = (author, path, text, opts = {}) =>
    vfs.reduce(null, { author, opId: 'op-vfs', payload: { action: 'writeFile', path, text } }, ctx(opts));

  assert.equal(write('bob', '/system/hooks/evil', 'rm -rf /').code, 'vfs:admin_only');
  assert.equal(write('admin', '/system/hooks/ok', 'echo hi', { admin: true }).ok, true);
  assert.equal(write('bob', '/shared/huge.txt', 'a'.repeat(300 * 1024)).code, 'vfs:file_too_large');
  assert.equal(write('bob', '/shared/app/page.tsx', 'ok when unlocked', { topics: { wm: { demoLock: false } } }).ok, true);
  assert.equal(write('bob', '/shared/app/page.tsx', 'blocked when locked', { topics: { wm: { demoLock: true } } }).code, 'vfs:demo_locked');
  assert.equal(write('admin', '/shared/app/page.tsx', 'admin always allowed', { admin: true, topics: { wm: { demoLock: true } } }).ok, true);
});

test('pageForkRequest schema and captureForkSeed carry public CAS OS state while refusing private attachments', async () => {
  const valid = {
    requestId: 'req-12345678',
    name: 'My Cool Fork',
    description: 'Built a multiplayer fractal canvas and SQLite notes app.',
    mode: 'closed',
    announce: true,
    publicRead: true,
    keepParentWriters: false,
    starter: 'state',
  };
  assert.deepEqual(validateSchema(schemas.pageForkRequest, valid), []);
  assert.ok(validateSchema(schemas.pageForkRequest, { ...valid, description: 'x'.repeat(241) }).length > 0);

  const hashA = 'a'.repeat(64);
  const hashB = 'b'.repeat(64);
  const fakeApp = ({ privateTopic = false, attachment = false } = {}) => ({
    logId: '1'.repeat(64),
    familyRootLogId: '1'.repeat(64),
    genesis: { domains: [{ domain: 'os', label: privateTopic ? 'team' : 'public' }] },
    session: {
      authority: {
        latest: () => ({
          registers: {
            bindings: new Map([
              ['vfs', { domain: 'os', module: hashA, exportName: 'default', imports: {}, builtins: {}, config: { derive: { descriptors: [`cas:sha256-${hashB}`] } } }],
            ]),
          },
        }),
      },
      chainTipOf: () => ({ height: 1, to: 1 }),
    },
    groupOfTopic: () => (privateTopic ? 'team' : null),
    holdsGroup: () => true,
    topic: () => (attachment ? { file: { profile: 'authored-content-v1', hash: hashB } } : { treeRoot: `cas:sha256-${hashB}` }),
  });

  const pubSeed = await captureForkSeed(fakeApp(), { starter: 'state', parentUrl: 'https://demo.example/' });
  assert.equal(pubSeed.parentUrl, 'https://demo.example/');
  assert.deepEqual(pubSeed.publicCasRoots, [hashA, hashB]);
  assert.equal(pubSeed.publicBindings.vfs.module, hashA);

  await assert.rejects(
    captureForkSeed(fakeApp({ privateTopic: true }), { starter: 'state', parentUrl: 'https://demo.example/' }),
    { code: 'PAGE_FORK_RESOURCES_UNPORTED' },
  );

  await assert.rejects(
    captureForkSeed(fakeApp({ attachment: true }), { starter: 'state', parentUrl: 'https://demo.example/' }),
    { code: 'PAGE_FORK_RESOURCES_UNPORTED' },
  );
});

test('per-log derivation_deciders defaults to writer+ only and supports signed-in, public demo opt-in, and reset', async t => {
  const { LogApplicationSession } = await import('@chronolog/peer-session');
  const { LogService, canDecideDerivation, createLog, createLogIdentity } = await import('@chronolog/peer-session/log-service');
  const { MemoryBytesStore } = await import('@chronolog/peer-session/kernel');

  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const owner = createLogIdentity({ accountId: 'acct:owner' });
  const anon = createLogIdentity();
  const genesis = await createLog(host, {
    creator: owner,
    domains: [{ domain: 'os', label: 'public', isDefaultDomain: true, topics: ['vfs', 'os/sandbox'], order: 'arrival' }],
  });
  const app = await LogApplicationSession.open({
    genesis,
    identity: owner,
    host,
    store: new MemoryBytesStore(),
    syncIntervalMs: 0,
    derive: { policy: { mode: 'execute' }, attest: true },
  });
  t.after(() => app.close());
  await app.sync();

  const authGenesis = {
    logId: genesis.logId,
    trustedIssuers: [],
    creatorPublicKeyHex: owner.publicKeyHex,
    defaultSelfAdmitRole: 'reader',
  };

  // Default per-log derivation_deciders excludes guests even after guest_writes is opened
  assert.deepEqual(app.derivationDeciders(), { roles: ['writer'], guests: 'none' });
  await app.setGuestWrites({ who: 'anyone', topics: null });
  await app.sync();
  assert.equal(canDecideDerivation(authGenesis, app.session.authority.latest().registers.toRecord(), owner.publicKeyHex), true);
  assert.equal(canDecideDerivation(authGenesis, app.session.authority.latest().registers.toRecord(), anon.publicKeyHex), false);

  // Signed-in guest opt-in keeps anonymous visitors excluded
  await app.setDerivationDeciders({ roles: ['writer'], guests: 'signed-in' });
  await app.sync();
  assert.deepEqual(app.derivationDeciders(), { roles: ['writer'], guests: 'signed-in' });
  assert.equal(canDecideDerivation(authGenesis, app.session.authority.latest().registers.toRecord(), anon.publicKeyHex), false);

  // Public free-for-all demo opt-in permits anonymous visitors
  await app.setDerivationDeciders({ roles: ['writer'], guests: 'anyone' });
  await app.sync();
  assert.deepEqual(app.derivationDeciders(), { roles: ['writer'], guests: 'anyone' });
  assert.equal(canDecideDerivation(authGenesis, app.session.authority.latest().registers.toRecord(), anon.publicKeyHex), true);

  // Resetting via null restores default writer+ policy
  await app.setDerivationDeciders(null);
  await app.sync();
  assert.deepEqual(app.derivationDeciders(), { roles: ['writer'], guests: 'none' });
  assert.equal(canDecideDerivation(authGenesis, app.session.authority.latest().registers.toRecord(), anon.publicKeyHex), false);
});
