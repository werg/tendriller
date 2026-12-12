import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { validateSchema, schemas } from '../../contract/index.mjs';
import { localSandboxExtensions } from '../../docs/tutorial/shared/helpers/local-sandbox.mjs';
import { resolveWasmArtifact } from '../../tools/cli/lib/wasm-os-runtime.mjs';
import { captureForkSeed, seedForkLog } from '../../session/log-forks.mjs';
import { bindPageTopics, contentImports, pageLogDomains } from '../../session/log-page.mjs';
import { createBuiltinRuntime, createLog, createLogIdentity, createLogServiceHandler, LogApplicationSession, LogService, machineProvider, sqliteProvider } from '@chronolog/peer-session/log-service';
import { MemoryBytesStore, putBlobDag, putWasmContinuationProgram, putWasiProcV3Descriptor, seedStandardModules, WASI_PROC_V3_DESCRIPTOR_FORMAT, WASI_PROC_V3_PROFILE } from '@chronolog/peer-session/kernel';
import { bindOsServices } from '@chronolog/wasm-os';
import { putProcTreeProgram } from '@chronolog/wasm-os/proc-tree';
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
  const source = imports['app/wm'].replace("import { open as openImage } from 'chronolog:pages';",'')
    .replace("import { sha256 } from 'chronolog:crypto';", "")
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
  const genesis = await createLog(host, { creator: identity, watermarkLagMs: 10, domains: pageLogDomains({ topics: { ...topics, 'os/desktop': { domain: 'os' }, procs: { domain: 'os' } }, privateLog: false }) });
  async function open(who = createLogIdentity(), store = new MemoryBytesStore(), policy = {mode:"execute"}) {
    const app = await LogApplicationSession.open({ host, genesis, identity: who, store, syncIntervalMs: 0, prefetch: false, derive: { policy, attest: true },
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
  assert.equal((await owner.session.bindTopic({ domain: 'os', topic: 'procs', module: await putProcTreeProgram(owner.cas), imports: std,
    config: { derive: { descriptors: [descriptorRef] } },
  })).ok, true);
  await owner.setGuestWrites({ who: 'signed-in', topics: null });
  const store = new MemoryBytesStore();
  const reader = await open(createLogIdentity(), store);
  assert.equal(reader.can('write'), false);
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
  const localPreview = await scratch.methods['sandbox.simulate']({
    mode: 'private', updates: [send('scratch', 'set city Paris')],
  });
  assert.equal(localPreview.outcomes[0]?.outcome, 'accepted', localPreview.outcomes[0]?.reason);
  assert.match(localPreview.states.procs.procs.scratch.stdout, /Paris/);
  assert.match((await privateSubmit([send('scratch', 'set city Paris')])).states.procs.procs.scratch.stdout, /Paris/);
  const scratchProc = await scratch.methods['sandbox.query']({ topic: 'procs', input: procQuery('scratch') });
  assert.deepEqual(scratchProc.permissions, { compute: 'owner', deliver: 'owner', signal: 'owner', fork: 'owner' });
  assert.equal(requestedCold, true);
  assert.equal(await reader.cas.get(programHash, 'public'), null);
  assert.equal(await reader.cas.get(scratchProc.checkpointRoot.slice(11), 'public'), null);
  assert.deepEqual(await store.entries(), entries);
  assert.equal(await reader.query('procs', procQuery('scratch')), null);
  await assert.rejects(branch.exportCas([scratchProc.checkpointRoot], { maxBytes: 1 }), /BRANCH_EXPORT_LIMIT_EXCEEDED/);
  assert.deepEqual(await store.entries(), entries);
  const share = { sourcePid: 'scratch', window: { pid: 'shared-copy', appName: 'tui-repl', kind: 'tui', title: 'Shared copy' } };
  await owner.setGuestWrites(null);
  await reader.sync();
  await assert.rejects(scratch.methods['sandbox.shareDesktopProcess'](share), /Sign in/);
  await owner.setGuestWrites({ who: 'anyone', topics: null });
  await reader.sync();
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
  await writable.methods['sandbox.shareDesktopProcess']({ ...share, control: 'room-writers' });
  assert.equal((await (await owner.operations.get('proc.share.shared-copy')).inspect()).finalized, true);
  const copy = await owner.query('procs', procQuery('shared-copy'));
  assert.deepEqual(copy.permissions, { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' });
  assert.equal(copy.checkpointRoot, selected.checkpointRoot);
  assert.match(copy.stdout, /Oslo/);
  assert.equal(copy.step, 0, 'publication spawns from roots and executes no replay');
  assert.ok((await owner.query('wm', null)).windows['win-shared-copy']);
  await writable.methods['sandbox.shareDesktopProcess']({
    sourcePid: share.sourcePid, window: { ...share.window, pid: 'owner-copy' },
  });
  assert.equal((await owner.query('procs', procQuery('owner-copy'))).permissions.deliver, 'owner');
  await reader.sync();
  const fork = [
    update('procs', 'fork', { pid: 'shared-copy', childPid: 'writer-child' }),
    update('wm', 'openWindow', { id: 'win-writer-child', pid: 'writer-child', kind: 'tui', title: 'Child' }),
  ];
  assert.equal((await result(reader, ...fork)).rejectionCode, 'proc:fork_denied');
  assert.equal(await reader.query('procs', procQuery('writer-child')), null);
  assert.equal((await reader.query('wm', null)).windows['win-writer-child'], undefined);
  const secondIdentity = createLogIdentity();
  await owner.admitMember({ principalHex: secondIdentity.publicKeyHex, role: 'writer' });
  const second = await open(secondIdentity);
  assert.equal((await result(second, ...fork)).outcome, 'accepted');
  assert.equal((await second.query('procs', procQuery('writer-child'))).checkpointRoot, selected.checkpointRoot);
  assert.equal((await second.query('wm', null)).windows['win-writer-child'].pid, 'writer-child');
  assert.equal((await result(second, send('owner-copy', 'get city'))).rejectionCode, 'proc:deliver_denied');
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
  const serve = createLogServiceHandler({
    call(method, args) {
      assert.equal(method, 'getContent');
      return host.getContent(...args);
    },
  }, {prefix:'/_tendril/log', methods:['getContent']});
  const seeded = await seedForkLog(copy, new MemoryBytesStore(), seed, { contentImports,
    async fetch(url, init) {
      assert.equal(init.credentials, 'omit');
      return serve(new Request(url, init));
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
      watermarkOf: () => ({ throughMs: 1, count: 1 }),
    },
    groupOfTopic: () => null,
    holdsGroup: () => true,
    topic: () => (attachment ? { file: { profile: 'authored-content-v1', hash: hashB } } : { treeRoot: `cas:sha256-${hashB}` }),
  });

  const pubSeed = await captureForkSeed(fakeApp(), { starter: 'state', parentUrl: 'https://demo.example/', publicWrite: true });
  assert.equal(pubSeed.parentUrl, 'https://demo.example/');
  assert.deepEqual(pubSeed.publicCasRoots, [hashA, hashB]);
  assert.equal(pubSeed.publicBindings.vfs.module, hashA);
  assert.deepEqual(pubSeed.publicAccess, {
    guestWrites: { who: 'anyone', topics: null },
    derivationDeciders: { roles: ['writer'], guests: 'anyone' },
  });

  const roSeed = await captureForkSeed(fakeApp(), { starter: 'state', parentUrl: 'https://demo.example/', publicWrite: false });
  assert.equal(roSeed.publicAccess, undefined);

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
    creator: owner, watermarkLagMs: 10,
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

test('shared GUI rejects a stale cascade and forks a retained point without changing the source', async () => {
  const wm = await loadWm();
  const build = 'd'.repeat(64);
  const win = {id:'gui-a',kind:'gui',appName:'fifteen',build};
  const initial = wm.reduce(null,tx('ada','openWindow',win),ctx()).state;
  const point = {id:'move',file:'move',parent:null,path:'/',size:2,length:2,gzip:false,digest:build,label:'Start',action:{summary:'Start'}};
  point.action.verdict='matched';
  point.action.evidence={checks:['another writer checked']};
  const args = {id:win.id,build,base:null,point};
  const next = wm.reduce(initial,tx('bob','saveGui',args),ctx()).state;
  assert.equal(next.windows[win.id].points[0].author,'bob');
  const observe=(state,who,row,origin={})=>wm.reduce(state,tx(who,'recordTrial',{id:win.id,build,point:'move',row,...origin}),ctx({admin:true}));
  assert.equal(observe(next,'ada',[1,2,1]).code,'wm:invalid_trial_origin');
  assert.equal(observe(next,'bob',[1,2,1],{build:'e'.repeat(64)}).code,'wm:invalid_trial_origin');
  assert.equal(observe(next,'bob',[1,2,'private input']).code,'wm:invalid_trial');
  const first=observe(next,'bob',[2,1,1]).state;
  const again=observe(first,'bob',[1,2,1]).state;
  assert.equal(again.trialRevision,1);
  const mixed=observe(again,'bob',[1,2,2]).state;
  assert.equal(mixed.trialRevision,2);
  assert.deepEqual(JSON.parse(JSON.stringify(mixed.trials['trial.'+build])),[[1,2,3]]);
  assert.deepEqual(mixed.windows,next.windows);
  assert.equal(next.windows[win.id].points[0].action.verdict,'saved');
  assert.equal(next.windows[win.id].points[0].action.evidence,undefined);
  assert.equal(wm.reduce(next,tx('ada','saveGui',{...args,point:{...point,id:'late',file:'late',parent:'move'}}),ctx()).code,'wm:gui_stale');
  const fork = wm.reduce(next,tx('ada','openWindow',{...win,id:'gui-b',source:{id:win.id,point:'move'}}),ctx()).state;
  assert.equal(fork.windows['gui-b'].points[0].parent,'move');
  assert.equal(next.windows[win.id].points.length,1);
});

test('two shared GUI writers publish exactly one successor, atomically with its VFS bytes, visible after cold reopen',async t=>{
  const {owner,open}=await newFixture(t);
  const win={id:'gui-race',kind:'gui',appName:'fifteen',build:'b'.repeat(64)};
  assert.equal((await result(owner,update('wm','openWindow',win))).outcome,'accepted');
  const peer=await open();
  const write=(app,id)=>app.submit({ domain: 'os', updates: [
    update('vfs','writeFile',{path:'/shared/.gui-'+id+'-0',text:id}),
    update('wm','saveGui',{id:win.id,build:win.build,base:null,point:{
      id,file:id,parent:null,size:id.length,length:id.length,gzip:false,path:'/',label:id,
      digest:createHash('sha256').update(id).digest('hex'),action:{summary:id},
    }}),
  ] });
  const writes=await Promise.all([write(owner,'first'),write(peer,'second')]);
  // In authored order a later receipt can precede the local fold. Compare outcomes
  // at a common cut after both peers have submitted, not their first local cuts.
  await Promise.all(writes.map(write=>write.finalized()));
  await Promise.all([owner.sync(),peer.sync()]);
  const outcomes=await Promise.all(writes.map(write=>write.finalized()));
  assert.deepEqual(outcomes.map(o=>o.outcome).sort(),['accepted','rejected']);
  assert.equal(outcomes.find(o=>o.outcome==='rejected').rejectionCode,'wm:gui_stale');
  const winner=outcomes[0].outcome==='accepted'?'first':'second';
  const loser=winner==='first'?'second':'first';
  const cold=await open();
  for(const replica of [owner,peer,cold]) {
    await replica.sync();
    const snapshot=await replica.query('wm',{query:'wm',arguments:{}});
    assert.deepEqual(snapshot.windows[win.id].points.map(p=>p.id),[winner]);
    const read=path=>replica.query('vfs',{query:'readRange',arguments:{path:'/shared/.gui-'+path+'-0',encoding:'utf8'}});
    assert.equal((await read(winner)).text,winner);
    assert.equal(await read(loser),null);
  }
});

test('fixed session seats bind the clock to one writer and retire the previous epoch on handoff',async()=>{
  const wm=await loadWm(),id='game',build='d'.repeat(64);
  const win={id,kind:'gui',appName:'freedoom',build};
  let state=wm.reduce(null,tx('a','openWindow',win),ctx()).state;
  const join=(who,slot,epoch,join=true)=>wm.reduce(state,tx(who,'setSeat',{id,client:who,slot,epoch,join}),ctx());
  state=join('a',0,0).state;
  assert.equal(join('b',0,1).code,'wm:seat_taken');
  assert.equal(join('a',1,1).code,'wm:already_seated');
  assert.equal(join('b',1,0).code,'wm:seat_changed');
  state=join('b',1,1).state;
  const save=(who,epoch)=>wm.reduce(state,tx(who,'saveGui',{id,build,epoch,client:who,base:null,
    point:{id:'tick',file:'tick',parent:null,size:1,length:1,gzip:false,path:'/',label:'Tick',digest:build,action:{summary:'Tick'}}}),ctx());
  assert.equal(save('b',2).code,'wm:stale_clock');
  assert.equal(save('a',2).ok,true);
  assert.equal(join('other',1,2,false).code,'wm:seat_owner');
  state=join('b',1,2,false).state;
  assert.equal(save('a',2).code,'wm:stale_clock');
  assert.equal(save('a',3).ok,true);
});

test('small repetitive shared checkpoints compress, round trip and reject a false digest', async () => {
  const {encode,decodePoint}=await import('../../docs/tutorial/templates/desktop/app-saves.mjs');
  const bytes=new TextEncoder().encode(JSON.stringify({
    version:1, build:'a'.repeat(64),tick:350,digest:'0123456789abcdef',
    runs:Array.from({length:50},(_,i)=>[7,[[i%2,0,0,0,0],[0,0,820,0,0]]]),
  }));
  const encoded=await encode(bytes);
  const entry={...encoded,size:encoded.blob.size,length:bytes.length};
  assert.ok(encoded.blob.size < bytes.length/3,'small run lists must compress before replication');
  assert.deepEqual(await decodePoint(encoded.blob,entry),bytes);
  await assert.rejects(decodePoint(encoded.blob,{...entry,digest:'0'.repeat(64)}),/integrity/);
  const tiny=await encode(bytes.subarray(0,40));
  assert.equal(tiny.gzip,false);
});

test('package heads, delegated actions and release are fenced across upgrades and forks',async()=>{
  const wm=await loadWm(),name='pkg-small',build='a'.repeat(64),next='b'.repeat(64);
  const pkg={name,build,bytes:1024,title:'Small',base:null};
  let state=null;
  function op(who,cmd,body,expected) {
    const result=wm.reduce(structuredClone(state),tx(who,cmd,body),ctx({admin:who==='admin'}));
    if(expected)assert.equal(result.code,expected,expected);
    else {assert.equal(result.ok,true,result.code);state=result.state;}
  }
  op('writer','installPackage',pkg,'wm:admin_only');
  op('admin','installPackage',{...pkg,name:'__proto__'},'wm:invalid_package');
  op('admin','installPackage',pkg);
  op('admin','installPackage',pkg,'wm:package_changed');
  const win={id:'window',kind:'gui',appName:name,build};
  op('writer','openWindow',win);
  op('admin','installPackage',{...pkg,base:build,build:next});
  op('writer','openWindow',{...win,id:'old'},'wm:gui_invalid');
  assert.equal(state.windows.window.pkg.build,build);
  const route={id:'window',client:'executor',build,epoch:0};
  op('node','setProvider',{...route,mode:'offer'});
  op('node','setProvider',{...route,mode:'accept',epoch:1},'wm:execution_owner');
  op('writer','setProvider',{...route,mode:'accept',epoch:1});
  const request={...route,epoch:2,request:'stable',base:null,args:[0,0,0]};
  op('writer','requestExecution',{...request,args:[1,0,0]},'wm:invalid_request');
  op('writer','requestExecution',request);
  op('writer','requestExecution',request,'wm:execution_busy');
  const save={...request,point:{id:'out',file:'out',parent:null,size:4,length:4,gzip:false,path:'/',label:'Output',digest:next,
    action:{summary:'Output',command:request.args,display:{width:1,height:1,stateBytes:0,buttons:[]}}}};
  op('writer','saveGui',save,'wm:derived_only');
  op('node','saveGui',save,'wm:derived_only');
  op('node','commitStep',{id:'window'},'wm:missing_execution');
  const metadata={...request,display:save.point.action.display};
  const receipt={intent:'out',descriptor:'cas:sha256-'+build,author:'node',root:'cas:sha256-'+next,digest:next,size:4};
  function consume(changes,expected,patch={}){
    const command={...tx('node','commitStep',{id:'window'}),opId:'out',updateIndex:1,updates:[{topic:'runs'},{}]};
    const r=wm.reduce(structuredClone(state),command,ctx({topics:{runs:{metadata:{...metadata,...changes},receipt:{...receipt,...patch}}}}));
    if(expected)assert.equal(r.code,expected,expected);
    else {assert.equal(r.ok,true,r.code);state=r.state;}
  }
  consume({},'wm:stale_provider',{intent:'stale'});
  consume({},'wm:stale_provider',{author:'writer'});
  consume({epoch:1},'wm:stale_provider');
  consume({client:'different'},'wm:stale_provider');
  consume({request:'different'},'wm:stale_provider');
  consume({args:[1,0,0]},'wm:stale_provider');
  consume({});
  assert.equal(state.windows.window.execution.pending,null);
  assert.deepEqual(state.windows.window.points[0].execution,{...receipt,epoch:2,request:'stable',client:'executor'});
  op('writer','requestExecution',{...request,base:'out',args:[-1,1,0]},'wm:invalid_request');
  op('writer','requestExecution',{...request,base:'out',args:[-1,0,0],request:'second'});
  op('writer','setProvider',{...route,epoch:2,mode:'release'});
  consume({base:'out',request:'second'},'wm:stale_provider');
  op('admin','installPackage',{name,base:next,remove:true});
  op('writer','openWindow',{...win,id:'fork',source:{id:'window',point:'out'}});
  assert.equal(state.windows.fork.pkg.build,build);
  assert.equal(state.windows.fork.execution.runner,null);
  assert.deepEqual(state.windows.fork.points[0].action.display,save.point.action.display);
});

test('execution driver discards late results after cancellation and coalesces repeated observations', async()=>{
  const {executionDriver}=await import('../../docs/tutorial/shared/helpers/execution-provider.mjs');
  const delayed=Promise.withResolvers(), results=[];
  let starts=0;
  const driver=executionDriver({mine:r=>r==='self',async dispatch(snapshot,pending,signal){
      assert.equal(snapshot.execution.pending,pending);
      starts++;
      const value=await delayed.promise;
      signal.throwIfAborted();
      results.push(value);
    },onError:err=>assert.fail(err)});
  const pending={id:'1',args:[0],base:null};
  const job={build:'a',execution:{epoch:1,runner:'self',pending}};
  driver.update(job,null,true);
  driver.update(job,null,true);
  await Promise.resolve();
  assert.equal(starts,1);
  driver.update(job,null,false);
  delayed.resolve(42);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(results,[]);
  driver.update(job,null,true);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(results,[42]);
  driver.close();
});

test('an optional Node participant runs only a pinned, accepted job and a fresh reader recovers its result',async t=>{
  const {createOsBridge}=await import('../../session/os-bridge.mjs');
  const {offerNodeProvider}=await import('../../docs/tutorial/templates/desktop/node-provider.mjs');
  const {grantStep,auditStep}=await import('../../docs/tutorial/templates/desktop/step-grants.mjs');
  const {readStep}=await import('../../docs/tutorial/templates/desktop/step-program.mjs');
  const {record}=await import('../../docs/tutorial/templates/desktop/shared-points.mjs');
  const {owner,open}=await newFixture(t);
  const identity=createLogIdentity();
  await owner.admitMember({principalHex:identity.publicKeyHex,role:'writer'});
  const participant=await open(identity);
  // A one-pixel module incrementing the first word of the imported image.
  const bytes=new TextEncoder().encode(JSON.stringify({name:'one',title:'One',format:'chronolog/rgba-wasm/v1',
    width:1,height:1,stateBytes:0,buttons:['Increment'],wasm:'AGFzbQEAAAABBwFgA39/fwACEAEDZW52Bm1lbW9yeQIBAQEDAgEABwgBBHN0ZXAAAAoRAQ8AQQBBACgCAEEBajYCAAs='}));
  const build=createHash('sha256').update(bytes).digest('hex');
  const name='pkg-one',id='window';
  const manifest={name,build,base:null,title:'One',bytes:bytes.length};
  const command=async(cmd,args)=>{
    const done=await result(owner,update('wm',cmd,args));
    assert.equal(done.outcome,'accepted',done.rejectionCode);
  };
  await createOsBridge(owner).writeFiles([{path:'/system/pkg-'+build+'-0',bytes}]);
  await assert.rejects(grantStep(participant,bytes),/administrator/);
  const descriptor=await grantStep(owner,bytes);
  assert.equal(await grantStep(owner,bytes),descriptor);
  await command('installPackage',manifest);
  await command('openWindow',{id,kind:'gui',appName:name,build});
  await participant.sync();
  const options={id,session:participant,os:createOsBridge(participant)};
  await assert.rejects(offerNodeProvider({...options,build:'a'.repeat(64)}),/exact window/);
  const errors=[];
  const provider=await offerNodeProvider({...options,build,onError:e=>errors.push(e.message)});
  t.after(()=>provider.close());
  await owner.sync();
  const read=async app=>(await app.query('wm',{query:'wm',arguments:{}})).windows[id];
  assert.equal((await read(owner)).points.length,0);
  await command('setProvider',{id,client:'owner',build,mode:'accept',epoch:1});
  for(let i=1;i<=3;i++){
    const base=record(await read(owner)).head;
    await command('requestExecution',{id,client:'owner',build,epoch:2,request:'op'+i,base,args:[i===1?0:1,0,0]});
    await participant.sync(); await provider.scan();
    for(let n=0;n<100;n++){
      await owner.sync();
      if((await read(owner)).points.length===i||errors.length)break;
      await new Promise(resolve=>setTimeout(resolve,30));
    }
    assert.deepEqual(errors,[]);
    assert.equal((await read(owner)).points.length,i);
  }
  await participant.sync();
  await provider.scan();
  await provider.flush();
  assert.deepEqual(errors,[]);
  await provider.close();
  const cold=await open();
  const w=await read(cold);
  assert.equal(w.execution.runner,null);
  assert.deepEqual((await cold.query('wm',{query:'experience',arguments:{id}})).rows,[[1,1,1,[]]]);
  assert.deepEqual(await readStep(cold,record(w),w.points.at(-1)),new Uint8Array([3,0,0,0]));
  for(const point of w.points){
    assert.equal(point.execution.descriptor,descriptor);
    assert.ok(point.execution.usage.wasmOps>0);
    assert.equal(point.execution.author,participant.publicKeyHex);
  }
  const claimsOnly=await open(undefined,undefined,{mode:'claims-only',trustedSigners:new Set([participant.publicKeyHex]),threshold:1});
  assert.equal(claimsOnly.session.interruptedFolds.size,0);
  assert.deepEqual((await read(claimsOnly)).points,w.points);
  assert.deepEqual(await readStep(claimsOnly,record(w),w.points.at(-1)),new Uint8Array([3,0,0,0]));
  const audited=await auditStep(claimsOnly,{id,point:w.points.at(-1).id});
  assert.equal(audited.digest,w.points.at(-1).digest);
  assert.deepEqual(audited.usage,w.points.at(-1).execution.usage);
  await assert.rejects(auditStep(claimsOnly,{id,point:w.points[0].id}),/no longer available/);
  const {auditWasiCommand}=await import('../../docs/tutorial/shared/helpers/derived-binding.mjs');
  const receipt=structuredClone(w.points.at(-1).execution);
  receipt.usage.wasmOps++;
  await assert.rejects(auditWasiCommand(cold,'runs',build,receipt,'AQAAAgAAAA=='),/Replay mismatch/);
  const step={id,client:'owner',epoch:w.execution.epoch,build,args:[1,0,0],base:w.points.at(-1).id};
  const before=await cold.query('runs',null);
  const failed=await result(cold,update('runs','run',step),update('wm','commitStep',{id:'missing'}));
  assert.equal(failed.rejectionCode,'wm:missing_execution');
  assert.deepEqual(await cold.query('runs',null),before);
  assert.deepEqual((await read(cold)).points,w.points);
  const untrusted=await open(undefined,undefined,{mode:'claims-only',trustedSigners:new Set([createLogIdentity().publicKeyHex]),threshold:1});
  assert.match(untrusted.session.interruptedFolds.get('os')?.message??'',/AWAITING_ATTESTATION/);
});

test('portable package loader rejects changed bytes before execution and undeclared imports',async()=>{
  const {loadPackage,inspectPackage}=await import('../../docs/tutorial/templates/desktop/portable-apps.mjs');
  const bytes=new TextEncoder().encode(JSON.stringify({name:'one',title:'One',format:'chronolog/rgba-wasm/v1',
    width:1,height:1,stateBytes:0,buttons:[],wasm:'AGFzbQEAAAA='}));
  await assert.rejects(loadPackage({file:()=>({readBytes:async()=>bytes})},{bytes:bytes.length,build:'1'.repeat(64)}),/digest mismatch/);
  await assert.rejects(inspectPackage(bytes),/env.memory/);
});

test('desktop GUI launchers use published assets and refuse external frame sources', async () => {
  const desktop = new URL('../../docs/tutorial/templates/desktop/', import.meta.url);
  const { catalog } = await import(new URL('gui-catalog.mjs', desktop));
  const { createAppFrame } = await import(new URL('app-frame.mjs', desktop));
  const { gunzipSync } = await import('node:zlib');
  const read = async name => JSON.parse(await readFile(new URL(name + '.json', desktop), 'utf8'));
  const ids = new Set(catalog.map(app => app.id));
  assert.equal(ids.size, catalog.length);
  const html = await readFile(new URL('index.html', desktop), 'utf8');
  for (const [, id] of html.matchAll(/data-studio="([^"]+)"/g)) assert.ok(ids.has(id), id);
  assert.throws(() => createAppFrame(null, { src: 'https://external.invalid/' }), /bundled application/);
  for (const { id, parts, runtime } of catalog) {
    const { data, digest } = await read(id);
    const payload = parts ? (await Promise.all(Array.from({ length: parts }, (_, i) => read(id + '-' + i)))).join('') : data;
    const bytes = gunzipSync(Buffer.from(payload, 'base64'));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), digest, id);
    if (runtime === 'fixed') continue;
    const csp = bytes.toString('utf8', 0, 4096).match(/Content-Security-Policy"\s+content="([^"]+)"/)?.[1];
    assert.ok(csp?.includes("default-src 'none'"), id);
    // OpenSCAD uses a reserved .invalid base for resolving virtual paths.
    for (const directive of csp.split(';')) {
      if (directive.trim() === 'base-uri https://chronolog-assets.invalid') continue;
      assert.doesNotMatch(directive, /https?:|wss?:|\*/, id);
    }
  }
});

test('JSON project applications reconstruct compact source edits and reject a different predecessor', async () => {
  const { planAction, reconstruct } = await import('../../docs/tutorial/templates/desktop/app-actions.mjs');
  const encode = color => new TextEncoder().encode(JSON.stringify({source:'<svg>' + ' '.repeat(400) + color + '</svg>'}));
  const before = encode('violet'), after = encode('teal');
  const action = await planAction({project:'json'}, null, 'Edit', after, before, () => before);
  assert.equal(action.verdict, 'exact');
  const digest = createHash('sha256').update(after).digest('hex');
  assert.deepEqual(await reconstruct(before, action.command, digest), after);
  const changed = before.slice();
  changed[30] = 65;
  await assert.rejects(reconstruct(changed, action.command, digest), /did not match/);
});

test('a publisher cannot self-certify a compiler result',async t=>{
  const {owner,open}=await newFixture(t);
  const identity=createLogIdentity();
  await owner.admitMember({principalHex:identity.publicKeyHex,role:'writer'});
  const alice=await open(identity);
  const input={name:'pkg-plasma',build:'a'.repeat(64),title:'Plasma',base:null,bytes:1024,prefix:'/shared/packages'};
  assert.equal((await result(alice,update('wm','installPackage',{...input,derivation:{drvHash:'b'.repeat(64)}}))).rejectionCode,'wm:admin_only');
  assert.equal((await result(alice,update('wm','installPackage',{...input,recipe:'b'.repeat(64)}))).rejectionCode,'wm:invalid_artifact');
  assert.equal((await result(alice,update('wm','recordBuild',{recipe:'{}'}))).rejectionCode,'wm:missing_build');
  assert.deepEqual((await alice.query('wm',{query:'wm',arguments:{}})).builds,{});
});


test('chronolog/registry search and all 4 global-cache trust policies enforce verification strictly', async () => {
  const pkgReg = await import('../../docs/tutorial/shared/helpers/pkg-registry.mjs');
  const hits = pkgReg.searchRegistryPackages('cmark');
  assert.equal(hits[0].name, 'cmark');
  assert.equal(pkgReg.getRegistryPackageInfo('xxd')?.nixpkgsAttr, 'xxd');
  assert.equal(pkgReg.getRegistryPackageInfo('brotli')?.casRef, 'cas:sha256-7cc24c054564aec58e58b794fd474a1de289ed60598e95c890adf41e9f295dbb');

  const sample = {
    name: 'cmark',
    abi: 'wasi-proc-v3',
    publisher: 'chronolog-official',
    publisherKey: 'mldsa65:chronolog-official-v1',
    drvHash: '1'.repeat(64),
    outputSha256: '2'.repeat(64),
    verdict: 'active',
    attestations: [
      { builder: 'builder-a', outputSha256: '2'.repeat(64) },
      { builder: 'builder-b', outputSha256: '2'.repeat(64) },
    ],
  };

  // 1. local-only refuses external binary cache without matching localOutputSha256
  assert.equal(pkgReg.evaluatePackageTrust(sample, { policy: 'local-only' }).allowed, false);
  assert.equal(pkgReg.evaluatePackageTrust({ ...sample, localOutputSha256: '2'.repeat(64) }, { policy: 'local-only' }).allowed, true);

  // 2. reproducible-quorum accepts >= 2 distinct builders, rejects 1 builder or duplicate builder
  assert.equal(pkgReg.evaluatePackageTrust(sample, { policy: 'reproducible-quorum', quorum: 2 }).allowed, true);
  assert.equal(pkgReg.evaluatePackageTrust({ ...sample, attestations: [{ builder: 'builder-a', outputSha256: '2'.repeat(64) }, { builder: 'builder-a', outputSha256: '2'.repeat(64) }] }, { policy: 'reproducible-quorum', quorum: 2 }).allowed, false);

  // 3. signed-channel accepts trusted publisher, rejects untrusted or revoked
  assert.equal(pkgReg.evaluatePackageTrust(sample, { policy: 'signed-channel', trustedPublishers: ['chronolog-official'] }).allowed, true);
  assert.equal(pkgReg.evaluatePackageTrust(sample, { policy: 'signed-channel', trustedPublishers: ['other-org'] }).allowed, false);
  assert.equal(pkgReg.evaluatePackageTrust({ ...sample, verdict: 'revoked' }, { policy: 'signed-channel', trustedPublishers: ['chronolog-official'] }).allowed, false);

  // 4. optimistic-audit accepts single-builder ABI-sandboxed binary with auditRequired, rejects fault challenge
  const optOk = pkgReg.evaluatePackageTrust({ ...sample, attestations: [{ builder: 'builder-a', outputSha256: '2'.repeat(64) }] }, { policy: 'optimistic-audit' });
  assert.equal(optOk.allowed, true);
  assert.equal(optOk.auditRequired, true);
  assert.equal(pkgReg.evaluatePackageTrust(sample, { policy: 'optimistic-audit', faultChallenges: ['1'.repeat(64)] }).allowed, false);
});

test('trusted native publisher is explicit, bound to one request and survives reopen',async t=>{
  const {owner,open}=await newFixture(t);
  const {createOsBridge}=await import('../../session/os-bridge.mjs');
  const {serveBuildRequests}=await import('../../docs/tutorial/shared/helpers/native-build.mjs');
  const opts={name:'one',title:'One',source:'hello',language:'test',display:{width:1,height:1,stateBytes:0,buttons:[]}};
  const request=async app=>result(app,update('wm','requestBuild',opts));
  const read=app=>app.query('wm',{query:'wm',arguments:{}});
  const identity=createLogIdentity();
  await owner.admitMember({principalHex:identity.publicKeyHex,role:'writer'});
  const reader=await open(identity);
  assert.equal((await request(reader)).rejectionCode,'wm:admin_only');
  assert.equal((await request(owner)).outcome,'accepted');
  assert.equal((await request(owner)).rejectionCode,'wm:build_busy');
  const second=await result(owner,update('wm','requestBuild',{...opts,name:'two',language:'other'}));
  assert.equal(second.outcome,'accepted');
  const {id}= (await read(owner)).requests['pkg-one'];
  assert.equal((await result(owner,update('wm','endBuild',{id}))).outcome,'accepted');
  assert.equal((await request(owner)).outcome,'accepted');
  const current=(await read(owner)).requests['pkg-one'];
  assert.notEqual(current.id,id);
  const stale=await result(owner,update('wm','installPackage',{name:'pkg-one',base:null,recipe:current.drvHash,native:{id,compiler:'test'}}));
  assert.equal(stale.rejectionCode,'wm:stale_build');
  const errors=[];
  let calls=0;
  const provider=serveBuildRequests({session:owner,os:createOsBridge(owner),onError:e=>errors.push(e.message),
    compilers:new Map([['test',async({source})=>{
      calls++;
      return {wasm:Buffer.from('AGFzbQEAAAABBwFgA39/fwACEAEDZW52Bm1lbW9yeQIBAQEDAgEABwgBBHN0ZXAAAAoRAQ8AQQBBACgCAEEBajYCAAs=','base64'),
        sourceSha256:createHash('sha256').update(source).digest('hex'),compiler:'test-v1'};
    }]])});
  t.after(()=>provider.close());
  for(let n=0;n<100 && !errors.length;n++){await reader.sync();if((await read(reader)).packages["pkg-one"])break;await new Promise(r=>setTimeout(r,40));}
  assert.deepEqual(errors,[]);
  assert.equal(calls,1);
  const wm=await read(await open());
  assert.deepEqual(Object.keys(wm.requests),['pkg-two']);
  const receipt=wm.packages['pkg-one'].derivation;
  assert.equal(receipt.authority,'release-publisher');
  assert.equal(receipt.engine,'test-v1');
  assert.equal(receipt.author,owner.publicKeyHex);
  assert.equal(receipt.usage,undefined);
  assert.equal(receipt.drv.sourceSha256,current.drv.sourceSha256);
});

test('process promotion refuses a split domain before exporting private bytes',async()=>{
  const scratch=localSandboxExtensions({app:{
    guestWrites:()=>null,can:()=>true,
    genesis:{domains:[{domain:'os',label:'public'}]},
    session:{domainOfTopic:topic=>topic==='procs'?'os':'windows'},
    branch:async()=>assert.fail('accessed private checkpoint before validating the destination'),
  }});
  await assert.rejects(scratch.methods['sandbox.shareDesktopProcess']({
    sourcePid:'private',window:{pid:'shared',kind:'canvas'},
  }),/same domain/);
});

test('unrecognized Wasm package compares both orders, rebases a stale peer once, and preserves conflicts', async t => {
  const { grantStep, stepExperiments } = await import('../../docs/tutorial/templates/desktop/step-grants.mjs');
  const { submitStep, readStep } = await import('../../docs/tutorial/templates/desktop/step-program.mjs');
  const { createOsBridge } = await import('../../session/os-bridge.mjs');
  const { owner, open } = await newFixture(t);
  const identity = createLogIdentity();
  await owner.admitMember({principalHex:identity.publicKeyHex, role:'writer'});
  const peer = await open(identity);
  // One RGBA word. action 2 doubles, all others add one. No collaboration hooks.
  const bytes = new TextEncoder().encode(JSON.stringify({
    format:'chronolog/rgba-wasm/v1', name:'unknown', title:'Unknown', width:1, height:1, stateBytes:0,
    buttons:['More','Twice'], wasm:'AGFzbQEAAAABBwFgA39/fwACEAEDZW52Bm1lbW9yeQIBAQEDAgEABwgBBHN0ZXAAAAofAR0AQQBBACgCAEECbEEAKAIAQQFqIABBAkYbNgIACw==',
  }));
  const build = createHash('sha256').update(bytes).digest('hex');
  const id = 'testwindow', name = 'pkg-unknown';
  await createOsBridge(owner).writeFiles([{path:'/system/pkg-'+build+'-0',bytes}]);
  await grantStep(owner,bytes);
  for (const [command, args] of [
    ['installPackage',{name,build,base:null,title:'Unknown',bytes:bytes.length}],
    ['openWindow',{id,kind:'gui',appName:name,build}],
  ]) assert.equal((await result(owner, update('wm',command,args))).outcome, 'accepted');
  const read = async app => (await app.query('wm',{query:'wm',arguments:{}})).windows[id];
  await submitStep(owner, await read(owner), 'alice', [0,0,0]);
  await peer.sync();
  const first = await read(peer);
  const more = [1,0,0], twice = [2,0,0];
  await submitStep(owner, first, 'alice', more);
  await peer.sync();
  const compare = stepExperiments(peer);
  const second = await read(peer);
  const merged = await submitStep(peer, first, 'bob', more, {compare});
  assert.equal(merged?.applied, true);
  assert.equal(merged.forward.exact, merged.reverse.exact);
  const third = await read(peer);
  assert.equal(third.points.length, 3);
  assert.equal(third.points.at(-1).action.rebasedFrom, first.points[0].id);
  const refusal = await submitStep(peer, second, 'bob', twice, {compare});
  assert.equal(refusal.applied, false);
  assert.notEqual(refusal.forward.exact, refusal.reverse.exact);
  const check = {id, build, base:first.points[0].id, epoch:0, head:third.points[2].id};
  assert.equal((await compare(check)).exact, true);
  await assert.rejects(compare({...check, epoch:1}), /changed/);
  // Deliberately bypass the client to exercise admission of forged predictions.
  const {submitDerivedCommand}=await import('../../docs/tutorial/shared/helpers/derived-command.mjs');
  const forged=(w,probe)=>submitDerivedCommand(peer,{domain:'os',operationId:crypto.randomUUID(),
    compute:{topic:'runs',command:'run',args:{id,build,epoch:0,client:'bob',base:w.points.at(-1).id,args:more,probe}},
    consume:{topic:'wm',command:'commitStep',args:{id}}});
  await assert.rejects(forged(third,{base:second.points.at(-1).id,digest:'0'.repeat(64)}), /run:probe_mismatch/);
  const experience = app => app.query('wm',{query:'experience',arguments:{id}});
  const learned = await experience(peer);
  assert.equal(third.experienceRevision,1);
  assert.deepEqual(learned.rows,[[1,1,1,[]]],'rejected drafts stay private');
  const observation = {id,build,descriptor:learned.descriptor,point:third.points.at(-1).id,outcome:2,path:[2,2,1]};
  const learn = patch => result(peer,update('wm','learn',{...observation,...patch}));
  assert.equal((await learn({path:[-1]})).rejectionCode,'wm:invalid_evidence');
  assert.equal((await learn({descriptor:'wrong'})).rejectionCode,'wm:invalid_pair');
  assert.equal((await learn({point:'unknown'})).rejectionCode,'wm:missing_pair');
  assert.equal((await learn({})).outcome,'accepted');
  assert.equal((await learn({})).outcome,'accepted');
  assert.deepEqual((await experience(peer)).rows,[[1,1,3,[2,2,1]]]);
  assert.equal((await read(peer)).experienceRevision,2,'duplicate reports do not invalidate panels');
  const cold = await open();
  assert.deepEqual(await experience(cold),await experience(peer));
  assert.deepEqual((await read(cold)).points, third.points);
  assert.deepEqual(await readStep(cold, {id}, third.points.at(-1)), new Uint8Array([3,0,0,0]));
  const many = await submitStep(peer,first,'bob',more,{compare});
  assert.equal(many.compared,2);
  assert.equal(many.applied,true);
  const fourth = await read(peer);
  assert.deepEqual(await readStep(peer,{id},fourth.points.at(-1)),new Uint8Array([4,0,0,0]));
  const held = await submitStep(peer,first,'bob',twice,{compare:async()=>{throw Error('interrupted')}});
  assert.equal(held.unavailable,'interrupted');
  assert.deepEqual(await read(peer),fourth);
  await assert.rejects(forged(fourth,{base:'missing',digest:many.forward.exact}), /run:invalid_probe/);
  const ordered=await submitStep(peer,first,'bob',twice,{allowOrdered:()=>true,compare:()=>assert.fail('unexpected comparison')});
  assert.deepEqual(ordered,{applied:true,ordered:true,total:3});
  const actual=(await read(peer)).points.at(-1);
  assert.equal(actual.parent,fourth.points.at(-1).id);
  assert.equal(actual.action.rebasedFrom,undefined);
  assert.deepEqual(await readStep(peer,{id},actual),new Uint8Array([8,0,0,0]));
  assert.deepEqual((await read(await open())).points.at(-1),actual);
  // From 1, (1+1)*2 and 1*2+1 differ. Discover it from receipts alone.
  for(const [child,commands] of [['forward',[more,twice]],['reverse',[twice,more]]]){
    assert.equal((await result(peer,update('wm','openWindow',{id:child,kind:'gui',appName:name,build,
      source:{id,point:first.points[0].id}}))).outcome,'accepted');
    for(const args of commands){
      const win = (await peer.query('wm',{query:'wm',arguments:{}})).windows[child];
      await submitStep(peer,win,'bob',args);
    }
  }
  assert.deepEqual((await experience(await open())).rows,[[1,1,3,[2,2,1]],[1,2,2,[]]]);
});

test('portable evidence imports require canonical content and a matching target', async () => {
  const {joinEvidence,packEvidence,unpackEvidence} = await import('../../docs/tutorial/shared/helpers/interaction.mjs');
  const scope={build:'a',descriptor:'b',controls:2};
  const empty=joinEvidence(scope);
  const payload=await packEvidence(scope,{...empty,rows:[[2,1,2,[2,1]]]});
  const text=JSON.stringify(payload);
  assert.deepEqual((await unpackEvidence(scope,text)).rows,[[1,2,2,[2,1]]]);
  await assert.rejects(unpackEvidence({...scope,build:'c'},text), /incompatible/);
  await assert.rejects(unpackEvidence(scope,text.replace('[2,1]', '[1,1]')), /checksum/);
  await assert.rejects(unpackEvidence(scope,' '.repeat(32769)), /size/);
});

test('workspace observers show keyed SQL changes and same-size VFS edits without authoring', async t => {
  const { observeWorkspaceRows, readWorkspaceTree, workspaceComparison } =
    await import('../../docs/tutorial/templates/desktop/workspace-apps.mjs');
  const { owner, open } = await newFixture(t);
  const file = (path, text) => update('vfs', 'writeFile', { path, text });
  const exec = (...statements) => update('db', 'exec', { statements });
  assert.equal((await result(owner, file('/shared/observed.txt', 'before'), exec(
    'CREATE TABLE observed (repo TEXT, id INTEGER, title TEXT, PRIMARY KEY(repo, id))',
    "INSERT INTO observed VALUES ('a', 1, 'draft'), ('b', 1, 'old')",
  ))).outcome, 'accepted');
  const rows = async (session, sql, keyText = 'repo, id') => {
    const view = await session.readView();
    try {
      const raw = await view.query('db', { query: 'sql', arguments: { sql } });
      return observeWorkspaceRows({ scope: session.applicationId, revision: view.topicLastOpId('db'), result: raw, keyText });
    } finally { view.release(); }
  };
  const statement = 'SELECT repo, id, title FROM observed ORDER BY repo DESC';
  const before = await Promise.all([readWorkspaceTree(owner), rows(owner, statement)]);
  assert.equal(workspaceComparison(null, before[0].observed).phase, 'baseline');
  assert.equal(await rows(owner, statement, ' '), null, 'the query is not compared without an explicit key');
  await assert.rejects(rows(owner, statement, 'id'), /duplicate row key/u);
  await assert.rejects(rows(owner, statement, 'repo,'), /ambiguous row schema/u);
  await assert.rejects(rows(owner, 'SELECT id AS item, id AS item FROM observed', 'item'), /ambiguous row schema/u);
  assert.equal((await result(owner, file('/shared/observed.txt', 'after!'), exec(
    "UPDATE observed SET title='ready' WHERE repo='a' AND id=1",
    "DELETE FROM observed WHERE repo='b'",
    "INSERT INTO observed VALUES ('c', 1, 'new')",
  ))).outcome, 'accepted');
  const authored = owner.history({ limit: 64 }).commands;
  const after = await Promise.all([readWorkspaceTree(owner), rows(owner, statement)]);
  const fileChanges = workspaceComparison(before[0].observed, after[0].observed);
  assert.deepEqual(fileChanges.changes, [{ key: '/shared/observed.txt', label: 'Changed' }]);
  assert.equal(before[0].entries.find(e => e.path === '/shared/observed.txt').size,
    after[0].entries.find(e => e.path === '/shared/observed.txt').size);
  const rowChanges = workspaceComparison(before[1], after[1]);
  assert.deepEqual(rowChanges.changes, [
    { key: ['a', 1], label: 'Changed' }, { key: ['b', 1], label: 'Removed' }, { key: ['c', 1], label: 'Added' },
  ]);
  assert.deepEqual(workspaceComparison(after[1], after[1], rowChanges), rowChanges);
  assert.equal(workspaceComparison(after[1], await rows(owner, 'SELECT repo, id, title AS label FROM observed')).phase, 'schema');
  assert.deepEqual(owner.history({ limit: 64 }).commands, authored, 'observations do not author an update');
  const cold = await open();
  assert.deepEqual(await readWorkspaceTree(cold), after[0]);
  assert.deepEqual(await rows(cold, statement), after[1]);
  let released = false;
  await assert.rejects(readWorkspaceTree({ applicationId: owner.applicationId, async readView() {
    return { async query() { return null; }, release() { released = true; } };
  } }), /File tree unavailable/u);
  assert.equal(released, true);
});


test('a second stale head holds the proposal while a lost reply permits no replay', async () => {
  const {submitStep} = await import('../../docs/tutorial/templates/desktop/step-program.mjs');
  const win = {id:'w',build:'b',execution:{epoch:3},points:[{id:'p'}]};
  const refused = {outcome:'rejected',rejectionCode:'wm:gui_stale'};
  const compare = async () => ({exact:true,forward:{exact:'a'.repeat(64)},head:'q'});
  for(const lost of [1,2,0]){
    const requests=[];
    const session={submit:async input=>{
      requests.push(input);
      return {finalized:async()=>{
        if (requests.length===lost) throw Error('reply lost');
        return refused;
      }};
    }};
    const work=submitStep(session,win,'alice',[1,0,0],{compare});
    if(lost) await assert.rejects(work,/reply lost/);
    else assert.equal((await work).unavailable,'wm:gui_stale');
    assert.equal(requests.length,lost||2);
    if(requests.length===2){
      assert.notEqual(requests[0].operationId,requests[1].operationId);
      const next=requests[1].updates[0].input.arguments;
      assert.equal(next.base,'q');
      assert.equal(next.probe.base,'p');
      assert.equal(next.epoch,3);
    }
  }
});

test('device evidence survives new views and isolates profiles, signers and blocked storage', async () => {
  const {joinEvidence,deviceEvidence}=await import('../../docs/tutorial/shared/helpers/interaction.mjs');
  const scope={build:'a',descriptor:'b',controls:2};
  const empty=joinEvidence(scope);
  const a={...empty,rows:[[1,2,1,[]]]}, b={...empty,rows:[[1,2,2,[2,1]]]};
  const data=new Map();
  const storage={getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v)};
  const open=(principal='alice',store=storage)=>deviceEvidence({storage:store,principal});
  const first=open(),second=open();
  await Promise.all([first.remember(a),second.remember(b)]);
  assert.deepEqual(open().read(scope),joinEvidence(scope,a,b));
  assert.deepEqual(open('bob').read(scope),empty);
  assert.deepEqual(open('alice',{}).read(scope),empty);
  const blocked=open('alice',{getItem:()=>'{',setItem:()=>{throw Error('quota')}});
  await blocked.remember(a);
  assert.deepEqual(blocked.read(scope),a);
});

test('only the executing client samples and a closed window cannot publish',async()=>{
  const {stepLearning}=await import('../../docs/tutorial/templates/desktop/step-program.mjs');
  const calls=[],writes=[],errors=[];
  const gate=Promise.withResolvers();
  const client=stepLearning({session:{submit:input=>writes.push(input)},author:'alice',client:'tab',
    compare:async input=>{calls.push(input);return gate.promise},onError:e=>errors.push(e)});
  const win={id:'w',build:'b',execution:{epoch:1},points:[
    {id:'p'},{id:'a',parent:'p',action:{command:[1,0,0]}},
    {id:'b',parent:'a',execution:{client:'other',author:'alice',descriptor:'d'},action:{command:[2,0,0]}},
  ]};
  client.update(win);
  win.points[2].execution={author:'bob',client:'tab',descriptor:'d'};
  client.update(win);
  await client.flush();
  assert.deepEqual(calls,[]);
  win.points[2].execution.author='alice';
  client.update(win);
  client.update(win);
  await Promise.resolve();
  assert.deepEqual(calls,[{id:'w',build:'b',base:'p',head:'b',epoch:1,sample:true}]);
  client.close();
  gate.resolve({novel:true});
  await client.flush();
  assert.deepEqual(writes,[]);
  assert.deepEqual(errors,[]);
});

test('high trust stops at a second race, changed grant, missing ancestor, or uncertain receipt',async()=>{
  const {submitStep}=await import('../../docs/tutorial/templates/desktop/step-program.mjs');
  const base={id:'a',execution:{epoch:2,descriptor:'program'}};
  const head={...base,id:'b',parent:'a',action:{display:{buttons:['tap']}}};
  const win={id:'room',build:'build',execution:{epoch:2},points:[base]};
  for(const scenario of ['lost','changed','gone','replaced','pending','race','lost-retry']){
    const next={...win,points:[base,head]};
    if(scenario==='changed')next.execution={epoch:3};
    if(scenario==='gone')next.points=[head];
    if(scenario==='pending')next.execution={epoch:2,pending:{id:'other'}};
    if(scenario==='replaced')next.points=[base,{...head,execution:{epoch:2,descriptor:'replacement'}}];
    const sent=[];
    let released=0;
    const session={
      readView:async()=>({query:async()=>({windows:{room:next}}),release(){released++}}),
      submit:async op=>{
        sent.push(op);
        return {finalized:async()=>{
          if(scenario==='lost'||(scenario==='lost-retry'&&sent.length===2))throw Error('uncertain');
          return {outcome:'rejected',rejectionCode:'wm:gui_stale'};
        }};
      },
    };
    const work=submitStep(session,win,'tab',[1,0,0],{allowOrdered:()=>true});
    if(scenario.startsWith('lost'))await assert.rejects(work,/uncertain/);
    else assert.equal((await work).applied,false);
    assert.equal(released,scenario==='lost'?0:1);
    assert.equal(sent.length,['race','lost-retry'].includes(scenario)?2:1,scenario);
    if(sent.length===2){
      const args=sent[1].updates[0].input.arguments;
      assert.equal(args.base,'b');
      assert.equal(args.probe,undefined);
    }
  }
});

test('room app labels accept compact receipts without interrupting desktop updates', async () => {
  const { packageLabel } = await import('../../docs/tutorial/templates/desktop/portable-apps.mjs');
  const pkg = { build: 'a'.repeat(64), bytes: 42, derivation: { drvHash: 'b'.repeat(64) } };
  assert.equal(packageLabel(pkg).text, 'Build · bbbbbbb · 1 KiB');
  pkg.derivation.drv = { language: 'wat', compiler: { tool: 'wasm-tools' } };
  assert.equal(packageLabel(pkg).text, 'Metered · bbbbbbb · WAT · 1 KiB');
  assert.match(packageLabel(pkg).title, /compiler:wasm-tools/);
});

test('command journals survive unrelated runs, reject forged output and fence stale directories', async t=>{
  const {owner,open}=await newFixture(t);
  const source=`export default {reduce(state,tx){
    const command=tx.payload.command;
    return {ok:true,state:{driveOutput:{opId:tx.opId,commands:[]},results:[
      {operationId:tx.operationId,command,user:'ada',result:{stdout:command.cmd,stderr:'',exitCode:0,cwd:'/mnt'}}
    ]}};
  },query(state){return state}};`;
  const hash=await owner.cas.put(new TextEncoder().encode(source),[],'public');
  assert.equal((await owner.session.bindTopic({domain:'os',topic:'os/desktop',module:'cas:sha256-'+hash})).ok,true);
  await owner.sync();
  const run=(cmd,cwd='/mnt/shared')=>({topic:'os/desktop',command:'run',input:{command:{cmd,cwd}}});
  const apply=update('vfs','applyFrom',{topic:'os/desktop'});
  const record=update('os/journals','record',{stream:'a',stdout:'forged'});
  assert.equal((await result(owner,run('cd ..'),apply,record)).outcome,'accepted');
  assert.equal((await result(owner,record)).outcome,'rejected');
  assert.equal((await result(owner,run('rm stale'),apply,record)).rejectionCode,'journal:directory_changed');
  await result(owner,run('unrelated'),apply);
  const cold=await open();
  const rows=await cold.query('os/journals',{stream:'a'});
  assert.deepEqual(rows.map(row=>[row.result.stdout,row.result.cwd]),[['cd ..','/mnt']]);
  assert.deepEqual(await cold.query('os/journals',{stream:'b'}),[]);
});

test('split-domain GUI saves stage bytes before the conditional pointer and never retry ambiguous failures', async () => {
  const { writePoint } = await import('../../docs/tutorial/templates/desktop/shared-points.mjs');
  const calls = [];
  const input = {
    os:{writeFiles:async (files,options)=>{
      assert.equal(files[0].expectedVersion,0);
      assert.equal(options.settle,true);
      calls.push(files[0].path);
    }},
    session:{submit:async ({operationId,updates})=>{
      assert.equal(operationId,'gui.turn');
      calls.push(updates.map(update=>update.topic).join(','));
      if (updates.length===2) throw Error('CROSS_DOMAIN_WRITE:vfs,wm');
      assert.equal(updates[0].input.arguments.base,'old');
      return {materialized:async()=>({outcome:'accepted'})};
    }},
    id:'turn',win:{id:'game',build:'b'},branch:{head:'old',entries:[]},
    bytes:new Uint8Array([42]),closed:()=>false
  };
  assert.equal((await writePoint(input)).id,'turn');
  assert.deepEqual(calls,['vfs,wm','/shared/.gui-turn-0','wm']);
  calls.length=0;
  input.session.submit=async()=>{calls.push('submit');throw Error('offline');};
  await assert.rejects(writePoint(input),/offline/);
  assert.deepEqual(calls,['submit']);
});
