import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { validateSchema, schemas } from '../../contract/index.mjs';
import { localSandboxExtensions } from '../../docs/tutorial/shared/helpers/local-sandbox.mjs';
import { resolveWasmArtifact } from '../../tools/cli/lib/wasm-os-runtime.mjs';
import { captureForkSeed, seedForkLog } from '../../session/log-forks.mjs';
import { bindPageTopics, contentImports, pageLogDomains } from '../../session/log-page.mjs';
import { createBuiltinRuntime, createLog, createLogIdentity, decodeLogWire, encodeLogWire, LogApplicationSession, LogService, machineProvider, sqliteProvider } from '@chronolog/peer-session/log-service';
import { MemoryBytesStore, putBlobDag, putWasmContinuationProgram, putWasiProcV3Descriptor, seedStandardModules, WASI_PROC_V3_DESCRIPTOR_FORMAT, WASI_PROC_V3_PROFILE } from '@chronolog/peer-session/kernel';
import { bindOsServices } from '@chronolog/wasm-os';
import { SQLITE_SAMPLE_STATEMENTS } from '../../docs/tutorial/templates/desktop/workspace-apps.mjs';
import { imports, topics } from '../../docs/tutorial/templates/desktop/domain.mjs';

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

const update = (topic, command, args) => ({ topic, command, input: { command, arguments: args } });
const result = async (app, ...updates) => (await app.submit({ domain: 'os', updates })).finalized();
const newFixture = async t => {
  const host = new LogService({ identity: createLogIdentity(), store: new MemoryBytesStore() });
  const identity = createLogIdentity();
  const genesis = await createLog(host, { creator: identity, domains: pageLogDomains({ topics: { ...topics, 'os/desktop': { domain: 'os' }, procs: { domain: 'os' } }, privateLog: false }) });
  async function open(who = createLogIdentity(), store = new MemoryBytesStore()) {
    const app = await LogApplicationSession.open({ host, genesis, identity: who, store, syncIntervalMs: 0, prefetch: false, derive: { policy: { mode: 'execute' }, attest: true },
      builtins: createBuiltinRuntime({ providers: [sqliteProvider(), machineProvider()] }),
    });
    t.after(() => app.close());
    await app.sync();
    return app;
  }
  const owner = await open(identity);
  await bindPageTopics(owner, { cas: owner.cas, topics, imports });
  await owner.setGuestWrites({ who: 'anyone', topics: null });
  await owner.sync();
  return { owner, open, identity, host };
};

test('desktop native VFS enforces demoLock, home ownership and byte/CAS limits for direct and staged guest writes', async t => {
  const { owner, open } = await newFixture(t);
  const reader = await open();
  const source = `export default { reduce(state, tx) { return { ok: true, state: {
    accounts: state?.accounts ?? {}, driveOutput: { opId: tx.opId, commands: tx.payload.arguments.commands },
  } }; }, query(state) { return state; } };`;
  const module = await owner.cas.put(new TextEncoder().encode(source), [], 'public');
  const bound = await owner.session.bindTopic({ domain: 'os', topic: 'os/desktop', module: `cas:sha256-${module}`,
    initialState: { accounts: { ['sha256-' + createHash('sha256').update(reader.publicKeyHex).digest('hex')]: { user: 'guest-test' } } },
  });
  assert.equal(bound.ok, true, bound.code);
  assert.equal((await result(owner, update('os/desktop', 'stage', { commands: [] }))).outcome, 'accepted');
  await reader.sync();
  const write = (app, path, input) => result(app, update('vfs', 'writeFile', { path, ...input }));
  assert.equal((await write(reader, '/shared/app/page.tsx', { text: 'unlocked' })).outcome, 'accepted');
  assert.equal((await result(owner, update('wm', 'setDemoLock', { locked: true }))).outcome, 'accepted');
  await reader.sync();
  assert.equal((await write(reader, '/shared/app/page.tsx', { text: 'locked' })).rejectionCode, 'vfs:path_locked');
  assert.equal((await result(reader, update('vfs', 'delete', { path: '/shared' }))).rejectionCode, 'vfs:path_locked');
  assert.equal((await write(reader, '/system/config', { text: 'locked' })).rejectionCode, 'vfs:admin_only');
  assert.equal((await write(reader, '/home/another/note', { text: 'locked' })).rejectionCode, 'vfs:home_denied');
  const homeWrite = await write(reader, '/home/guest-test/note', { text: 'mine' });
  assert.equal(homeWrite.outcome, 'accepted', JSON.stringify(homeWrite));
  assert.equal((await write(owner, '/shared/app/page.tsx', { text: 'admin edit' })).outcome, 'accepted');
  assert.equal((await write(reader, '/shared/notes', { text: 'z' })).outcome, 'accepted');
  assert.equal((await write(owner, '/shared/big', { text: 'é'.repeat(140 * 1024) })).rejectionCode, 'vfs:file_too_large');
  const blob = await putBlobDag(owner.cas, new Uint8Array(300 * 1024).fill(42), 'public');
  await owner.session.publishContent([blob.hash]);
  await reader.session.fetchContent([blob.hash]);
  assert.equal((await write(reader, '/shared/big', { casRef: `cas:sha256-${blob.hash}`, size: 1 })).rejectionCode, 'vfs:file_too_large');
  const staged = await result(reader,
    update('os/desktop', 'stage', { commands: [{ command: 'writeFile', arguments: { path: '/shared/app/page.tsx', text: 'blocked' } }] }),
    update('vfs', 'applyFrom', { topic: 'os/desktop' }));
  assert.equal(staged.rejectionCode, 'vfs:path_locked');
});

test('desktop chronolog-db folds independent peers’ rows and exposes FTS5 and chronolog_tx', async t => {
  const { owner, open } = await newFixture(t);
  const reader = await open();
  const exec = (app, ...statements) => result(app, update('db', 'exec', { statements }));
  assert.equal((await exec(owner, ...SQLITE_SAMPLE_STATEMENTS)).outcome, 'accepted');
  await reader.sync();
  const insert = (app, title) => exec(app,
    { sql: "INSERT INTO tasks (title, owner, status) SELECT ?, author, 'open' FROM chronolog_tx", params: [title] },
  );
  const outcomes = await Promise.all([insert(owner, 'shared apples'), insert(reader, 'shared bananas')]);
  assert.deepEqual(outcomes.map(o => o.outcome), ['accepted', 'accepted']);
  await Promise.all([owner.sync(), reader.sync()]);
  const rows = await reader.query('db', { query: 'sql', arguments: { sql: 'SELECT title, owner FROM tasks ORDER BY title', format: 'objects' } });
  assert.deepEqual(rows.rows, [{ title: 'Review the shared workspace', owner: 'team' },
    { title: 'shared apples', owner: owner.publicKeyHex }, { title: 'shared bananas', owner: reader.publicKeyHex }]);
  const search = { query: 'sql', arguments: { sql: "SELECT title FROM tasks WHERE tasks MATCH 'bananas'" } };
  assert.deepEqual(await owner.query('db', search), await reader.query('db', search));
  assert.deepEqual((await reader.query('db', search)).rows, [['shared bananas']]);
  assert.equal((await exec(reader, 'DELETE FROM chronolog_tx')).outcome, 'rejected');
  assert.equal(await reader.query('vfs', { query: 'stat', arguments: { path: '/shared/workspace.db' } }), null);
});

test('desktop scratchpad faults in cold CAS, keeps all nodes local, and shares one ANSI checkpoint with no replay', async t => {
  const { owner, open, host } = await newFixture(t);
  const std = await seedStandardModules(owner.cas);
  const bytes = await readFile(resolveWasmArtifact('tui-repl.continuation.wasm'));
  const manifest = JSON.parse(await readFile(resolveWasmArtifact('tui-repl.continuation.json'), 'utf8'));
  const program = await putWasmContinuationProgram(owner.cas, { ...manifest, bytes }, 'public');
  const descriptorRef = await putWasiProcV3Descriptor(owner.cas, {
    format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program,
    maxMemoryBytes: 4 * 1024 * 1024, maxFuel: 5_000_000,
  });
  assert.equal((await owner.session.bindTopic({ domain: 'os', topic: 'procs', module: std['chronolog/proc-tree'], imports: std,
    config: { derive: { descriptors: [descriptorRef] } },
  })).ok, true);
  const store = new MemoryBytesStore();
  const reader = await open(createLogIdentity(), store);
  const openBranch = reader.branch.bind(reader);
  let branch;
  reader.branch = async options => branch = await openBranch(options);
  const scratch = localSandboxExtensions({ app: reader });
  t.after(() => scratch.close());
  const programHash = program.slice('cas:sha256-'.length);
  assert.equal(await reader.cas.get(programHash, 'public'), null);
  const entries = await store.entries();
  const spawn = update('procs', 'spawn', { pid: 'scratch', descriptorRef, lifecycle: 'resident',
    halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 4_000_000, quantumFuel: 2_000_000 },
    permissions: { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' },
    tty: { cols: 80, rows: 24, raw: true }, entry: '_start', wasi: true });
  const privateSubmit = updates => scratch.methods['sandbox.submit']({ updates });
  const procQuery = pid => ({ query: 'get', arguments: { pid } });
  const send = (pid, text) => update('procs', 'deliver', { pid, kind: 'stdin', data: `${text}\n`, step: true });
  let requestedCold = false, faultCold = true;
  const getContent = host.getContent.bind(host);
  host.getContent = (logId, hashes, options) => {
    if (hashes.includes(programHash)) {
      requestedCold = true;
      if (faultCold) return Promise.resolve({ nodes: [], absent: [programHash] });
    }
    return getContent(logId, hashes, options);
  };
  await assert.rejects(privateSubmit([spawn]), { reason: 'missing-content' });
  assert.deepEqual(await store.entries(), entries);
  faultCold = false;
  assert.equal((await privateSubmit([spawn])).accepted, true);
  assert.match((await privateSubmit([send('scratch', 'set city Paris')])).states.procs.procs.scratch.stdout, /Paris/);
  const scratchProc = await scratch.methods['sandbox.query']({ topic: 'procs', input: procQuery('scratch') });
  assert.equal(requestedCold, true);
  assert.equal(await reader.cas.get(programHash, 'public'), null);
  assert.equal(await reader.cas.get(scratchProc.checkpointRoot.slice(11), 'public'), null);
  assert.deepEqual(await store.entries(), entries);
  assert.equal(await reader.query('procs', procQuery('scratch')), null);
  await assert.rejects(branch.exportCas([scratchProc.checkpointRoot], { maxBytes: 1 }), /BRANCH_EXPORT_LIMIT_EXCEEDED/);
  assert.deepEqual(await store.entries(), entries);
  const share = { sourcePid: 'scratch', window: { pid: 'shared-copy', appName: 'tui-repl', kind: 'tui', title: 'Shared copy' } };
  await assert.rejects(scratch.methods['sandbox.shareDesktopProcess'](share), /Sign in/);
  assert.equal((await scratch.methods['sandbox.reset']()).ok, true);
  await assert.rejects(branch.exportCas([scratchProc.checkpointRoot]), /BRANCH_CLOSED/);
  assert.equal(await scratch.methods['sandbox.query']({ topic: 'procs', input: procQuery('scratch') }), null);

  const writable = localSandboxExtensions({ app: owner });
  t.after(() => writable.close());
  assert.equal((await writable.methods['sandbox.submit']({ updates: [spawn] })).accepted, true);
  const ran = await writable.methods['sandbox.submit']({ updates: [send('scratch', 'set city Oslo')] });
  const selected = ran.states.procs.procs.scratch;
  assert.match(selected.stdout, /Oslo/);
  assert.equal(await owner.cas.get(selected.checkpointRoot.slice(11), 'public'), null);
  await writable.methods['sandbox.shareDesktopProcess'](share);
  const copy = await owner.query('procs', procQuery('shared-copy'));
  assert.equal(copy.checkpointRoot, selected.checkpointRoot);
  assert.match(copy.stdout, /Oslo/);
  assert.equal(copy.step, 0, 'publication spawns from roots and executes no replay');
  assert.ok((await owner.query('wm', null)).windows['win-shared-copy']);
  const secondIdentity = createLogIdentity();
  await owner.admitMember({ principalHex: secondIdentity.publicKeyHex, role: 'writer' });
  const second = await open(secondIdentity);
  assert.equal((await result(second, send('shared-copy', 'get city'))).outcome, 'accepted');
  await owner.sync();
  const old = (await owner.query('procs', procQuery('shared-copy'))).stepHistory[0];
  assert.equal(old.checkpointRoot, selected.checkpointRoot);
  const reload = await open();
  const reloaded = await reload.query('procs', procQuery('shared-copy'));
  assert.ok(reloaded.stepHistory.length >= 2);
  assert.match(reloaded.stdout, /Oslo/);
  assert.equal((await result(owner, update('procs', 'fork', { pid: 'shared-copy', childPid: 'historical', fromStep: old.step,
    fromCheckpointRoot: old.checkpointRoot,
  }))).outcome, 'accepted');
  const historical = await owner.query('procs', procQuery('historical'));
  assert.equal(historical.checkpointRoot, old.checkpointRoot);
  assert.equal(historical.stdout, old.stdout);
  assert.equal(historical.fuelUsed, reloaded.fuelUsed, 'fork does not restore spent fuel');
  assert.equal((await result(owner, update('procs', 'fork', { pid: 'shared-copy', childPid: 'missing', fromStep: 9999 }))).rejectionCode, 'proc:unknown_checkpoint');
});

test('desktop signed mail is attributed to the signer, and only admins can record a sudo decision', async t => {
  const { owner, open } = await newFixture(t);
  const guest = await open();
  const accountModule = await owner.cas.put(new TextEncoder().encode(`export default { reduce(state) { return { ok: true, state }; }, query(state) { return state; } };`), [], 'public');
  const principal = 'sha256-' + createHash('sha256').update(guest.publicKeyHex).digest('hex');
  assert.equal((await owner.session.bindTopic({ domain: 'os', topic: 'os/desktop', module: `cas:sha256-${accountModule}`,
    initialState: { accounts: { [principal]: { user: 'guest-test', uid: 1000 } } },
  })).ok, true);
  assert.equal((await result(owner, update('os/desktop', 'activate', {}))).outcome, 'accepted');
  await bindOsServices(owner, { name: 'desktop' });
  await guest.sync();
  assert.equal((await result(guest, update('mail', 'send', { to: 'admin', body: 'Hello', from: 'forged' }))).rejectionCode, 'mail:invalid_message');
  assert.equal((await result(guest, update('mail', 'send', { to: 'admin', body: 'Hello' }))).outcome, 'accepted');
  assert.equal((await result(guest, update('vfs', 'writeFile', { path: '/var/mail/admin.mbox', text: 'Forged message' }),
    update('vfs', 'writeFile', { path: '/var/spool/sudo/approved.json', text: '{"status":"approved"}' }))).outcome, 'accepted');
  assert.equal((await result(guest, update('sudo', 'request', { argv: ['touch', '/mnt/shared/never-created'], cwd: '/mnt' }))).outcome, 'accepted');
  await owner.sync();
  const [message] = (await owner.query('mail', null)).messages;
  assert.equal((await owner.query('mail', null)).messages.length, 1);
  assert.equal(message.from.user, 'guest-test');
  assert.equal(message.from.author, guest.publicKeyHex);
  const requests = Object.values((await owner.query('sudo', null)).requests);
  assert.equal(requests.length, 1);
  const [req] = requests;
  assert.equal((await result(guest, update('sudo', 'approve', { id: req.id }))).rejectionCode, 'sudo:admin_only');
  assert.equal((await result(owner, update('sudo', 'approve', { id: req.id }))).outcome, 'accepted');
  assert.equal((await owner.query('sudo', null)).requests[req.id].status, 'approved');
  assert.equal((await result(owner, update('sudo', 'deny', { id: req.id }))).rejectionCode, 'sudo:already_decided');
  assert.equal(await owner.query('vfs', { query: 'stat', arguments: { path: '/shared/never-created' } }), null);
});

test('desktop state remix retains the native reducer of an empty public signed inbox', async t => {
  const { owner: source, host } = await newFixture(t);
  await bindOsServices(source, { name: 'desktop' });
  const sourceMail = source.session.authority.latest().registers.bindings.get('mail');
  const seed = await captureForkSeed(source, { parentUrl: 'https://parent.example/' });
  assert.equal(Object.hasOwn(seed.seeds, 'mail'), false);
  assert.equal(seed.publicBindings.mail.module, sourceMail.module);
  assert.equal(seed.publicBindings.mail.exportName, 'mail');
  const { owner: copy } = await newFixture(t);
  const seeded = await seedForkLog(copy, new MemoryBytesStore(), seed, { contentImports,
    async fetch(_url, init) {
      assert.equal(init.credentials, 'omit');
      const content = await host.getContent(...decodeLogWire(init.body));
      return new Response(encodeLogWire({ result: content }));
    },
  });
  await seeded.finish();
  await bindPageTopics(copy, { cas: copy.cas, topics, imports });
  const binding = copy.session.authority.latest().registers.bindings.get('mail');
  assert.equal(binding.module, sourceMail.module);
  assert.equal(binding.exportName, 'mail');
  assert.deepEqual((await copy.query('mail', null)).messages, []);
  assert.equal((await result(copy, update('mail', 'send', { to: 'admin', body: 'No OS account yet' }))).rejectionCode, 'mail:no_account');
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
    genesis: { domains: [{ domain: 'other', label: 'public' }, { domain: 'os', label: privateTopic ? 'team' : 'public' }] },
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
    groupOfTopic: () => null,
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
