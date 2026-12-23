import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { validateSchema, schemas } from '../../contract/index.mjs';
import { localProcessBranch, localSandboxExtensions } from '../../docs/tutorial/shared/helpers/local-sandbox.mjs';
import { resolveWasmArtifact } from '../../tools/cli/lib/wasm-os-runtime.mjs';
import { captureForkSeed, seedForkLog } from '../../session/log-forks.mjs';
import { bindPageTopics, contentImports, pageLogDomains } from '../../session/log-page.mjs';
import { setGrant } from '../../session/log-grants.mjs';

/**
 * Who writes in the OS domain without joining (`anyone`, `signed-in`, or null: nobody): a `writer`
 * grant on `domain:os`, not the page, so visitors write as guests (within the guest limits) and
 * never become members.
 */
async function setOsGuestWrites(app, who) {
  const want = who === 'anyone' ? '@anyone' : who === 'signed-in' ? '@signed-in' : null;
  for (const subject of ['@anyone', '@signed-in']) await setGrant(app, subject, subject === want ? 'writer' : null, 'domain:app');
}
import { createBuiltinRuntime, createLog, createLogIdentity, createLogServiceHandler, LogApplicationSession, LogService, machineProvider, notaryPolicy, sqliteProvider } from '@chronolog/peer-session/log-service';
import { MemoryBytesStore, putBlobDag, putWasmContinuationProgram, putWasiProcV3Descriptor, seedStandardModules, WASI_PROC_V3_DESCRIPTOR_FORMAT, WASI_PROC_V3_PROFILE } from '@chronolog/peer-session/kernel';
import { bindOsServices } from '@chronolog/wasm-os';
import { putProcTreeProgram } from '@chronolog/wasm-os/proc-tree';
import { observeRows } from '@chronolog/wasm-os/persistent-surface';
import { imports, topics } from '../../docs/tutorial/templates/desktop/domain.mjs';
import { resultMoment } from '../../docs/tutorial/shared/helpers/trust.mjs';
import { fake } from './helpers/fake.mjs';
import { present } from './helpers/present.mjs';
// `names` is read only if present.

/** @typedef {{ stdout: string, checkpointRoot: string, permissions?: unknown }} ProcRead the parts of a process record these tests read */
/** @typedef {{ procs: Record<string, ProcRead> }} TreeRead */
/** The process trees of a sandbox answer, by topic. @param {unknown} answer */
const treesOf = answer => /** @type {{ states: Record<string, TreeRead> }} */ (answer).states;
/** @typedef {import('../../docs/tutorial/templates/desktop/step-program.mjs').StepSession} StepSession */
/** @typedef {import('../../docs/tutorial/templates/desktop/step-program.mjs').StepWindow} StepWindow */
/** @typedef {import('../../docs/tutorial/shared/helpers/local-sandbox.mjs').SandboxUpdate} SandboxUpdate */
/** @typedef {import('../../docs/tutorial/templates/desktop/shared-points.mjs').PointSession} PointSession */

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
  can: cap => cap === 'administrator' ? admin : false,
  topic: name => topics[name],
});

const tx = (author, command, args = {}, at = 10_000, opId = 'op-1') => ({
  author,
  account: author,
  authorTimestampMs: at,
  opId,
  payload: { command, arguments: args },
});

test('desktop wm guardrails protect pinned windows and enforce owner-only close', async () => {
  const wm = await loadWm();
  let state = null;

  // Non-admin cannot registerApp. The window manager has no demo lock or reset.
  assert.equal(wm.reduce(state, tx('bob', 'registerApp', { name: 'pi', descriptorRef: 'cas:sha256-' + 'a'.repeat(64) }), ctx()).code, 'wm:admin_only');
  for (const removed of ['setDemoLock', 'resetDemo', 'recordTrial', 'learn'])
    assert.equal(wm.reduce(state, tx('admin', removed, {}), ctx({ admin: true })).code, 'unknown_command');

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
});

const update = (topic, command, args) => ({ topic, command, input: { command, arguments: args } });
// The outcome as the writer folds it, pushed to the host (no page flow waits for finality)
const result = async (app, ...updates) => { const op = await app.submit({ domain: 'app', updates }); const done = await op.materialized(); await app.sync(); return done; };
const newFixture = async (t, options = {}) => {
  const hostIdentity = createLogIdentity();
  const host = new LogService({ identity: hostIdentity, store: new MemoryBytesStore() });
  const identity = createLogIdentity();
  // Anchored by its host, as a page log is by default, with windows short enough for a test
  const genesis = await createLog(host, { creator: identity, finality: notaryPolicy(hostIdentity.publicKeyHex, { slackMs: 3_000, intervalMs: 20 }), domains: (pageLogDomains(fake({ topics: { ...topics, 'os/desktop': {}, ...Object.fromEntries(['proc-tree', 'proc-tree/scratch', 'proc-tree/shared-copy', 'proc-tree/owner-copy'].map(topic => [topic, {}])) }, privateLog: false }))) });
    /** @param {any} [policy] @returns {Promise<any>} any: a partial session view, read as these tests read query answers */
    async function open(who = createLogIdentity(), store = new MemoryBytesStore(), policy = {mode:"execute"}) {
    const app = await LogApplicationSession.open({ host, genesis, identity: who, store, syncIntervalMs: 0, prefetch: false, derive: { policy, attest: true },
      builtins: createBuiltinRuntime({ providers: [sqliteProvider(), machineProvider()] }), ...options,
    });
    t.after(() => app.close());
    await app.sync();
    return app;
  }
  const owner = await open(identity);
  await bindPageTopics(owner, { cas: owner.cas, topics, imports });
  await setOsGuestWrites(owner, 'anyone');
  await owner.sync();
  return { owner, open, identity, host };
};

test('desktop native VFS enforces admin paths, home ownership and byte/CAS limits for direct and staged guest writes', async t => {
  const { owner, open } = await newFixture(t);
  const reader = await open();
  const source = `export default { reduce(state, tx) { return { ok: true, state: {
    accounts: state?.accounts ?? {}, driveOutput: { opId: tx.opId, commands: tx.payload.arguments.commands },
  } }; }, query(state) { return state; } };`;
  const module = await owner.cas.put(new TextEncoder().encode(source), [], 'public');
  const bound = await owner.session.bindTopic({ domain: 'app', topic: 'os/desktop', module: `cas:sha256-${module}`,
    initialState: { accounts: { ['sha256-' + createHash('sha256').update(reader.publicKeyHex).digest('hex')]: { user: 'guest-test' } } },
  });
  assert.equal(bound.ok, true, bound.code);
  assert.equal((await result(owner, update('os/desktop', 'stage', { commands: [] }))).outcome, 'accepted');
  await reader.sync();
  const write = (app, path, input) => result(app, update('vfs', 'writeFile', { path, ...input }));
  assert.equal((await write(reader, '/shared/app/page.tsx', { text: 'guest edit' })).outcome, 'accepted');
  assert.equal((await write(reader, '/system/config', { text: 'locked' })).rejectionCode, 'vfs:admin_only');
  assert.equal((await write(reader, '/home/another/note', { text: 'locked' })).rejectionCode, 'vfs:home_denied');
  const homeWrite = await write(reader, '/home/guest-test/note', { text: 'mine' });
  assert.equal(homeWrite.outcome, 'accepted', JSON.stringify(homeWrite));
  assert.equal((await write(owner, '/shared/app/page.tsx', { text: 'admin edit' })).outcome, 'accepted');
  assert.equal((await write(reader, '/shared/notes', { text: 'z' })).outcome, 'accepted');
  // No per-file size cap: a 300 KiB file kept by reference lands like any other file
  const blob = await putBlobDag(owner.cas, new Uint8Array(300 * 1024).fill(42), 'public');
  await owner.session.publishContent([blob.hash]);
  await reader.session.fetchContent([blob.hash]);
  const big = await write(reader, '/shared/big', { casRef: `cas:sha256-${blob.hash}`, size: 300 * 1024 });
  assert.equal(big.outcome, 'accepted', JSON.stringify(big));
  const staged = await result(reader,
    update('os/desktop', 'stage', { commands: [{ command: 'writeFile', arguments: { path: '/system/config', text: 'blocked' } }] }),
    update('vfs', 'applyFrom', { topic: 'os/desktop' }));
  assert.equal(staged.rejectionCode, 'vfs:admin_only');
});

test('desktop chronolog-db folds independent peers’ rows and exposes FTS5 and chronolog_tx', async t => {
  const { owner, open } = await newFixture(t);
  const reader = await open();
  const exec = (app, ...statements) => result(app, update('db', 'exec', { statements }));
  assert.equal((await exec(owner,
    'CREATE VIRTUAL TABLE IF NOT EXISTS tasks USING fts5(title, owner UNINDEXED, status UNINDEXED)',
    "INSERT INTO tasks (title, owner, status) SELECT 'Review the shared workspace', 'team', 'open' WHERE NOT EXISTS (SELECT 1 FROM tasks)",
  )).outcome, 'accepted');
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
  const bytes = await readFile(resolveWasmArtifact('pi.continuation.wasm'));
  const manifest = JSON.parse(await readFile(resolveWasmArtifact('pi.continuation.json'), 'utf8'));
  const program = await putWasmContinuationProgram(owner.cas, { ...manifest, bytes }, 'public');
  const descriptorRef = await putWasiProcV3Descriptor(owner.cas, {
    format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program,
    maxMemoryBytes: manifest.maxMemoryBytes, maxFuel: 30_000_000,
  });
  for (const topic of ['proc-tree', 'proc-tree/scratch', 'proc-tree/shared-copy', 'proc-tree/owner-copy'])
    assert.equal((await owner.session.bindTopic({ domain: 'app', topic, module: await putProcTreeProgram(owner.cas), imports: std,
    config: { derive: { descriptors: [descriptorRef] } },
  })).ok, true);
  await setOsGuestWrites(owner, 'signed-in');
  const store = new MemoryBytesStore();
  const reader = await open(createLogIdentity(), store);
  assert.equal(reader.can('write'), false);
  const openBranch = reader.branch.bind(reader);
  /** @type {Awaited<ReturnType<typeof openBranch>> | undefined} */
  let branch;
  reader.branch = async options => branch = await openBranch(options);
  const scratch = localSandboxExtensions({ app: reader });
  t.after(() => scratch.close());
  const programHash = program.slice('cas:sha256-'.length);
  assert.equal(await reader.cas.get(programHash, 'public'), null);
  const entries = await store.entries();
  const spawn = update('proc-tree/scratch', 'spawn', { pid: 'scratch', descriptorRef, lifecycle: 'resident', argv: ['pi'],
    halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 30_000_000, quantumFuel: 20_000_000 },
    permissions: { compute: 'writers', deliver: 'writers', signal: 'writers', fork: 'writers' },
    tty: { cols: 80, rows: 24, raw: true }, entry: '_start', wasi: true });
  const local = localProcessBranch({ extensions: { call: (name, [params]) => scratch.methods[name](params).then(result => structuredClone(result)) } });
  const privateSubmit = updates => local.submit({ updates });
  const procQuery = pid => ({ query: 'get', arguments: { pid } });
  // Pi Agent's /model command sets and shows a value without calling a model.
  const send = (pid, text) => update('proc-tree/' + pid, 'deliver', { pid, kind: 'stdin', data: `${text}\r`, step: true });
  let requestedCold = false, faultCold = true;
  const getContent = host.getContent.bind(host);
  // The host withholds the program, asked for or carried in a closure answer (a descriptor's
  // closure brings its program along)
  host.getContent = async (logId, hashes, options) => {
    if (hashes.includes(programHash)) {
      requestedCold = true;
      if (faultCold) return { nodes: [], absent: [programHash] };
    }
    const got = await getContent(logId, hashes, options);
    if (faultCold && got.nodes?.some(node => node.hash === programHash)) requestedCold = true;
    return faultCold ? { ...got, nodes: got.nodes.filter(node => node.hash !== programHash) } : got;
  };
  const nonPrivateEntries = async () => (await store.entries()).filter(e => !e.key.startsWith('lp/'));
  const privateKeys = async () => (await store.entries()).filter(e => e.key.startsWith('lp/')).map(e => e.key);
  await assert.rejects(privateSubmit([spawn]), { reason: 'missing-content' });
  assert.deepEqual(await nonPrivateEntries(), entries);
  faultCold = false;
  assert.equal((await privateSubmit([spawn])).accepted, true);
  const localPreview = await scratch.methods['sandbox.simulate']({
    mode: 'private', updates: [send('scratch', '/model Paris')],
  });
  assert.equal(localPreview.outcomes[0]?.outcome, 'accepted', localPreview.outcomes[0]?.reason);
  assert.match(treesOf(localPreview)['proc-tree/scratch'].procs.scratch.stdout, /Paris/);
  assert.match(treesOf(await privateSubmit([send('scratch', '/model Paris')]))['proc-tree/scratch'].procs.scratch.stdout, /Paris/);
  const scratchProc = /** @type {ProcRead} */ (await scratch.methods['sandbox.query']({ topic: 'proc-tree/scratch', input: procQuery('scratch') }));
  assert.deepEqual(scratchProc.permissions, { compute: 'owner', deliver: 'owner', signal: 'owner', fork: 'owner' });
  assert.equal(requestedCold, true);
  assert.equal(await reader.cas.get(programHash, 'public'), null);
  assert.equal(await reader.cas.get(scratchProc.checkpointRoot.slice(11), 'public'), null);
  // Private persisted branch writes only under its isolated `lp/` namespace, never touching shared `ls/` or parent CAS.
  assert.deepEqual(await nonPrivateEntries(), entries);
  assert.ok((await privateKeys()).length > 0, 'private persisted operations are stored under lp/');
  assert.equal(await reader.query('proc-tree/scratch', procQuery('scratch')), null);
  await assert.rejects(present(branch).exportCas([scratchProc.checkpointRoot], { maxBytes: 1 }), /BRANCH_EXPORT_LIMIT_EXCEEDED/);
  assert.deepEqual(await nonPrivateEntries(), entries);
  const share = { sourcePid: 'scratch', sourceTopic: 'proc-tree/scratch', window: { pid: 'shared-copy', appName: 'pi', kind: 'tui', title: 'Shared copy' } };
  await setOsGuestWrites(owner, null);
  await reader.sync();
  await assert.rejects(scratch.methods['sandbox.shareDesktopProcess'](share), /Sign in/);
  await setOsGuestWrites(owner, 'anyone');
  await reader.sync();
  assert.equal((await scratch.methods['sandbox.reset']()).ok, true);
  assert.deepEqual(await privateKeys(), [], 'sandbox.reset destroys persisted private branch state');
  await assert.rejects(present(branch).exportCas([scratchProc.checkpointRoot]), /BRANCH_CLOSED/);
  assert.equal(await scratch.methods['sandbox.query']({ topic: 'proc-tree/scratch', input: procQuery('scratch') }), null);

  const writable = localSandboxExtensions({ app: owner });
  t.after(() => writable.close());
  assert.equal((await writable.methods['sandbox.submit']({ updates: [spawn] })).accepted, true);
  const ran = await writable.methods['sandbox.submit']({ updates: [send('scratch', '/model Oslo')] });
  const selected = treesOf(ran)['proc-tree/scratch'].procs.scratch;
  assert.match(selected.stdout, /Oslo/);
  assert.equal(await owner.cas.get(selected.checkpointRoot.slice(11), 'public'), null);
  await writable.methods['sandbox.shareDesktopProcess']({ ...share, control: 'room' });
  // The shared copy opens on the session's own fold; nothing waited for settlement
  assert.equal((await (await owner.operations.get('proc.share.shared-copy')).inspect()).materialized?.outcome, 'accepted');
  const copy = await owner.query('proc-tree/shared-copy', procQuery('shared-copy'));
  // A shared copy follows the room's rules for every shared window: on this page guests write
  // processes, so they type into it and fork it, and only its owner ends it (596751b6)
  assert.deepEqual(copy.permissions, { compute: 'anyone', deliver: 'anyone', signal: 'owner', fork: 'anyone' },
    'a shared copy follows the room');
  assert.equal(copy.checkpointRoot, selected.checkpointRoot);
  assert.match(copy.stdout, /Oslo/);
  assert.equal(copy.step, 0, 'publication spawns from roots and executes no replay');
  assert.ok((await owner.query('wm', null)).windows['win-shared-copy']);
  await writable.methods['sandbox.shareDesktopProcess']({
    sourcePid: share.sourcePid, sourceTopic: share.sourceTopic, window: { ...share.window, pid: 'owner-copy' },
  });
  assert.equal((await owner.query('proc-tree/owner-copy', procQuery('owner-copy'))).permissions.deliver, 'owner');
  await owner.sync();
  await reader.sync();
  const forkAs = child => [
    update('proc-tree/shared-copy', 'fork', { pid: 'shared-copy', childPid: child }),
    update('wm', 'openWindow', { id: `win-${child}`, pid: child, kind: 'tui', title: 'Child' }),
  ];
  const fork = forkAs('writer-child');
  assert.equal(reader.can('write'), false);
  const guestFork = await result(reader, ...forkAs('guest-child'));
  assert.equal(guestFork.outcome, 'accepted', `a guest forks a shared copy: ${guestFork.rejectionCode}`);
  assert.equal((await reader.query('proc-tree/shared-copy', procQuery('guest-child'))).checkpointRoot, selected.checkpointRoot);
  assert.equal((await reader.query('wm', null)).windows['win-guest-child'].pid, 'guest-child');
  // Nearest refusals: a guest ends no process it did not start, and a copy shared with its
  // source's rules (`source`) stays its owner's
  const end = update('proc-tree/shared-copy', 'signal', { pid: 'shared-copy', signal: 'SIGKILL' });
  assert.equal((await result(reader, end)).rejectionCode, 'proc:signal_denied', 'a guest cannot end a shared copy');
  assert.equal((await result(reader, send('owner-copy', '/model'))).rejectionCode, 'proc:deliver_denied');
  const secondIdentity = createLogIdentity();
  await owner.admitMember({ principalHex: secondIdentity.publicKeyHex, role: 'writer' });
  const second = await open(secondIdentity);
  assert.equal((await result(second, ...fork)).outcome, 'accepted');
  assert.equal((await second.query('proc-tree/shared-copy', procQuery('writer-child'))).checkpointRoot, selected.checkpointRoot);
  assert.equal((await second.query('wm', null)).windows['win-writer-child'].pid, 'writer-child');
  assert.equal((await result(second, send('owner-copy', '/model'))).rejectionCode, 'proc:deliver_denied');
  assert.equal((await result(second, send('shared-copy', '/model'))).outcome, 'accepted');
  await reader.sync();
  const guestTyped = await result(reader, send('shared-copy', '/model'));
  assert.equal(guestTyped.outcome, 'accepted', `a guest types into a shared copy: ${guestTyped.rejectionCode}`);
  await owner.sync();
  const old = (await owner.query('proc-tree/shared-copy', procQuery('shared-copy'))).stepHistory[0];
  assert.equal(old.checkpointRoot, selected.checkpointRoot);
  const reload = await open();
  const reloaded = await reload.query('proc-tree/shared-copy', procQuery('shared-copy'));
  assert.ok(reloaded.stepHistory.length >= 2);
  assert.match(reloaded.stdout, /Oslo/);
  assert.equal((await result(owner, update('proc-tree/shared-copy', 'fork', { pid: 'shared-copy', childPid: 'historical', fromStep: old.step,
    fromCheckpointRoot: old.checkpointRoot,
  }))).outcome, 'accepted');
  const historical = await owner.query('proc-tree/shared-copy', procQuery('historical'));
  assert.equal(historical.checkpointRoot, old.checkpointRoot);
  assert.equal(historical.stdout, old.stdout);
  assert.equal(historical.fuelUsed, reloaded.fuelUsed, 'fork does not restore spent fuel');
  assert.equal((await result(owner, update('proc-tree/shared-copy', 'fork', { pid: 'shared-copy', childPid: 'missing', fromStep: 9999 }))).rejectionCode, 'proc:unknown_checkpoint');
});

test('closing a shared program window ends its process for everyone and the ended record stays for forks', async t => {
  const { owner, open } = await newFixture(t);
  const std = await seedStandardModules(owner.cas);
  const bytes = await readFile(resolveWasmArtifact('pi.continuation.wasm'));
  const manifest = JSON.parse(await readFile(resolveWasmArtifact('pi.continuation.json'), 'utf8'));
  const program = await putWasmContinuationProgram(owner.cas, { ...manifest, bytes }, 'public');
  const descriptorRef = await putWasiProcV3Descriptor(owner.cas, {
    format: WASI_PROC_V3_DESCRIPTOR_FORMAT, profile: WASI_PROC_V3_PROFILE, program,
    maxMemoryBytes: manifest.maxMemoryBytes, maxFuel: 30_000_000,
  });
  const topic = 'proc-tree/shared-copy';
  assert.equal((await owner.session.bindTopic({ domain: 'app', topic, module: await putProcTreeProgram(owner.cas), imports: std,
    config: { derive: { descriptors: [descriptorRef] } } })).ok, true);
  const procQuery = pid => ({ query: 'get', arguments: { pid } });
  const spawn = update(topic, 'spawn', { pid: 'shared-copy', descriptorRef, lifecycle: 'resident', argv: ['pi'],
    halt: { mode: 'quantum', fuelPolicy: 'per-transition', maxFuel: 30_000_000, quantumFuel: 20_000_000 },
    // The permissions a shared window's process has on a page where guests write
    permissions: { compute: 'anyone', deliver: 'anyone', signal: 'owner', fork: 'anyone' },
    tty: { cols: 80, rows: 24, raw: true }, entry: '_start', wasi: true });
  const opened = update('wm', 'openWindow', { id: 'win-shared-copy', pid: 'shared-copy', kind: 'tui', appName: 'pi', title: 'Pi' });
  assert.equal((await result(owner, spawn, opened)).outcome, 'accepted');
  assert.equal((await result(owner, update(topic, 'deliver', { pid: 'shared-copy', kind: 'stdin', data: '/model Oslo\r', step: true }))).outcome, 'accepted');
  const running = await owner.query(topic, procQuery('shared-copy'));
  assert.notEqual(running.status, 'killed');
  assert.match(running.stdout, /Oslo/);
  let win = (await owner.query('wm', null)).windows['win-shared-copy'];
  assert.equal(win.procTopic, topic, 'the window names the tree its process lives in');
  const indexed = async app => (await app.query('wm', { query: 'wm', arguments: {} })).running.map(e => e.procTopic + '/' + e.pid);
  assert.deepEqual(await indexed(owner), [topic + '/shared-copy'], 'the spawn put the process in the running index');

  // What the page submits when a window's owner closes it: its job and the window in one fact
  // (closeWindowAndProcess), the signal first so the window manager sees the process ended
  const close = guard => [
    update(topic, 'signal', { pid: 'shared-copy', signal: 'SIGKILL' }),
    update('wm', 'closeWindow', { id: win.id, order: win.order, pid: guard }),
  ];
  // Nearest rejected close: a window that was replaced under the click ends nothing, the
  // refusal takes its signal with it
  assert.equal((await result(owner, ...close('another-pid'))).rejectionCode, 'wm:window_changed');
  assert.ok((await owner.query('wm', null)).windows[win.id], 'the stale close left the window');
  assert.notEqual((await owner.query(topic, procQuery('shared-copy'))).status, 'killed', 'and its process runs on');
  assert.deepEqual(await indexed(owner), [topic + '/shared-copy'], 'and stays in the running index');
  // Closed alone (someone else's window): the process runs on, and a cold peer finds it in the
  // index without reading its tree; Open window shows it again from the index
  assert.equal((await result(owner, update('wm', 'closeWindow', { id: win.id, order: win.order }))).outcome, 'accepted');
  const cold = await open();
  assert.equal((await cold.query('wm', null)).windows[win.id], undefined);
  assert.deepEqual(await indexed(cold), [topic + '/shared-copy'], 'a running process without a window stays in the index');
  assert.equal((await result(owner, update('wm', 'openWindow', { id: win.id, kind: 'tui', pid: 'shared-copy', procTopic: topic, appName: 'pi', title: 'Pi' }))).outcome, 'accepted');
  win = (await owner.query('wm', null)).windows[win.id];
  assert.equal(win.procTopic, topic, 'the reopened window shows the indexed process');

  assert.equal((await result(owner, ...close('shared-copy'))).outcome, 'accepted');
  assert.equal((await owner.query('wm', null)).windows[win.id], undefined, 'the window is gone');
  assert.deepEqual(await indexed(owner), [], 'the ended process left the running index in the same fact');
  // The record is not deleted: the reducer keeps the ended process with its history. Only the
  // Desktop's snapshot stops reading its tree once no window shows it (desktop-store.test.mjs),
  // which is why Process Manager lists no ended process of a closed window.
  const ended = await owner.query(topic, procQuery('shared-copy'));
  assert.equal(ended.status, 'killed');
  assert.match(ended.stdout, /Oslo/, 'the output stays');
  // Its history keeps every step's checkpoint, so a fork starts from any of them
  const step = ended.stepHistory.findLast(entry => entry.checkpointRoot);
  assert.ok(step && step.step >= 1, 'with the history a fork starts from');
  assert.equal(step.checkpointRoot, running.checkpointRoot, 'including the state it ended in');
  // A peer that opens afterwards, cold, finds the same ended record and no window
  const late = await open();
  assert.equal((await late.query(topic, procQuery('shared-copy'))).status, 'killed', 'it ended for everyone');
  assert.equal((await late.query('wm', null)).windows[win.id], undefined);
  // The ended process still forks: from a step of its history
  const forked = await result(owner, update(topic, 'fork', { pid: 'shared-copy', childPid: 'after-close', fromStep: step.step, fromCheckpointRoot: step.checkpointRoot }));
  assert.equal(forked.outcome, 'accepted', `an ended process forks from its history: ${forked.rejectionCode}`);
  const child = await owner.query(topic, procQuery('after-close'));
  assert.equal(child.checkpointRoot, step.checkpointRoot);
  assert.notEqual(child.status, 'killed', 'the copy runs on its own');
  // A second close of the gone window is refused: its process already ended, and the window is gone
  assert.equal((await result(owner, ...close('shared-copy'))).rejectionCode, 'proc:already_terminated');
  assert.equal((await result(owner, close('shared-copy')[1])).rejectionCode, 'wm:window_changed');
});

test('desktop signed mail is attributed to the signer, and sudo passes only by votes of distinct accounts', async t => {
  const { owner, open } = await newFixture(t);
  const guest = await open();
  const accountModule = await owner.cas.put(new TextEncoder().encode(`export default { reduce(state) { return { ok: true, state }; }, query(state) { return state; } };`), [], 'public');
  const principalOf = key => 'sha256-' + createHash('sha256').update(key).digest('hex');
  assert.equal((await owner.session.bindTopic({ domain: 'app', topic: 'os/desktop', module: `cas:sha256-${accountModule}`,
    initialState: { accounts: { [principalOf(guest.publicKeyHex)]: { user: 'guest-test', uid: 1000 },
      [principalOf(owner.publicKeyHex)]: { user: 'owner-test', uid: 1001 } } },
  })).ok, true);
  assert.equal((await result(owner, update('os/desktop', 'activate', {}))).outcome, 'accepted');
  // The guest here is anonymous (no sign-in on its facts): by default only members and signed-in
  // guests ask for root or vote (an anonymous key costs nothing), so this page lets anyone
  await bindOsServices(owner, { name: 'desktop', domain: 'app', voters: 'anyone' });
  await owner.sync();
  await guest.sync();
  assert.equal((await result(guest, update('mail', 'send', { to: 'admin', body: 'Hello', from: 'forged' }))).rejectionCode, 'mail:invalid_message');
  assert.equal((await result(guest, update('mail', 'send', { to: 'admin', body: 'Hello' }))).outcome, 'accepted');
  assert.equal((await result(guest, update('vfs', 'writeFile', { path: '/var/mail/admin.mbox', text: 'Forged message' }),
    update('vfs', 'writeFile', { path: '/var/spool/sudo/approved.json', text: '{"status":"approved"}' }))).outcome, 'accepted');
  assert.equal((await result(guest, update('sudo', 'request', { argv: ['touch', '/mnt/shared/never-created'], cwd: '/mnt' }))).rejectionCode, 'sudo:invalid_request');
  assert.equal((await result(guest, update('sudo', 'request', { argv: ['touch', '/mnt/shared/never-created'], cwd: '/mnt', quorum: 2 }))).outcome, 'accepted');
  await owner.sync();
  const [message] = (await owner.query('mail', null)).messages;
  assert.equal((await owner.query('mail', null)).messages.length, 1);
  assert.equal(message.from.user, 'guest-test');
  assert.equal(message.from.author, guest.publicKeyHex);
  const requests = Object.values((await owner.query('sudo', null)).requests);
  assert.equal(requests.length, 1);
  const [req] = requests;
  assert.equal(req.status, 'voting', 'the requester\'s own yes is one of two votes');
  assert.equal((await result(guest, update('sudo', 'vote', { id: req.id, approve: true }))).rejectionCode, 'sudo:already_voted');
  assert.equal((await result(owner, update('sudo', 'vote', { id: req.id, approve: true }))).outcome, 'accepted');
  assert.equal((await owner.query('sudo', null)).requests[req.id].status, 'approved');
  assert.equal((await result(owner, update('sudo', 'vote', { id: req.id, approve: false }))).rejectionCode, 'sudo:voting_closed');
  assert.equal(await owner.query('vfs', { query: 'stat', arguments: { path: '/shared/never-created' } }), null);
});

test('desktop state remix retains the native reducer of an empty public signed inbox', async t => {
  const { owner: source, host } = await newFixture(t);
  await bindOsServices(source, { name: 'desktop', domain: 'app' });
  const sourceMail = source.session.authority.latest().registers.bindings.get('mail');
  const seed = await captureForkSeed(source, { parentUrl: 'https://parent.example/' });
  assert.equal(Object.hasOwn(seed.seeds, 'mail'), false);
  assert.equal(seed.publicBindings.mail.module, sourceMail.module);
  assert.equal(seed.publicBindings.mail.exportName, 'mail');
  const { owner: copy } = await newFixture(t);
  const serve = createLogServiceHandler({
    call(method, args) {
      assert.equal(method, 'getContent');
      return Reflect.apply(host.getContent, host, args);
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
  // The forks view asks for a public fork with guest writes by default; its own provider validates
  // that request before it opens the copy's window (it once refused it as "$.publicWrite: Unknown field")
  assert.deepEqual(validateSchema(schemas.pageForkRequest, { ...valid, publicWrite: true }), []);
  assert.ok(validateSchema(schemas.pageForkRequest, { ...valid, publicWrite: 'yes' }).length > 0);
  assert.ok(validateSchema(schemas.pageForkRequest, { ...valid, description: 'x'.repeat(241) }).length > 0);

  const hashA = 'a'.repeat(64);
  const hashB = 'b'.repeat(64);
  const fakeApp = ({ privateTopic = false, attachment = false } = {}) => ({
    logId: '1'.repeat(64),
    familyRootLogId: '1'.repeat(64),
    genesis: { domains: [{ domain: 'other', privacy: { content: /** @type {const} */ ('public') } }, { domain: 'os', privacy: { content: privateTopic ? { group: 'team' } : /** @type {const} */ ('public') } }] },
    session: {
      authority: {
        latest: () => ({
          registers: {
            bindings: new Map([
              ['vfs', /** @type {import('@chronolog/peer-session').BindRegister} */ (fake({ domain: 'os', module: hashA, exportName: 'default', imports: {}, builtins: {}, config: { derive: { descriptors: [`cas:sha256-${hashB}`] } } }))],
            ]),
          },
        }),
      },
      finality: domain => ({ domain, policy: null, finalThroughMs: 1, finalCount: 1, signers: [], waitingOn: [], refused: 0, equivocations: [] }),
    },
    groupOfTopic: () => null,
    holdsGroup: () => true,
    topic: () => (attachment ? { file: { profile: 'authored-content-v1', hash: hashB } } : { treeRoot: `cas:sha256-${hashB}` }),
  });

  const pubSeed = (await captureForkSeed(fake(fakeApp()), { starter: 'state', parentUrl: 'https://demo.example/', publicWrite: true }));
  assert.equal(pubSeed.parentUrl, 'https://demo.example/');
  assert.deepEqual(pubSeed.publicCasRoots, [hashA, hashB]);
  assert.equal(pubSeed.publicBindings.vfs.module, hashA);
  // Opened to readers, and anyone writes (and decides derivations) as a guest
  assert.deepEqual(pubSeed.publicAccess, { openRead: true, anyoneWrites: true });

  const roSeed = (await captureForkSeed(fake(fakeApp()), { starter: 'state', parentUrl: 'https://demo.example/', publicWrite: false }));
  assert.equal(roSeed.publicAccess, undefined);

  await assert.rejects(
    captureForkSeed(fake(fakeApp({ privateTopic: true })), { starter: 'state', parentUrl: 'https://demo.example/' }),
    { code: 'PAGE_FORK_RESOURCES_UNPORTED' },
  );

  await assert.rejects(
    captureForkSeed(fake(fakeApp({ attachment: true })), { starter: 'state', parentUrl: 'https://demo.example/' }),
    { code: 'PAGE_FORK_RESOURCES_UNPORTED' },
  );
});

test('derivation deciders: writers by default; guests decide only by the page\'s opt-in (`decider` granted to @signed-in or @anyone), and back', async t => {
  const { LogApplicationSession } = await import('@chronolog/peer-session');
  const { LogService, canDecideDerivation, createLog, createLogIdentity, notaryPolicy } = await import('@chronolog/peer-session/log-service');
  const { MemoryBytesStore } = await import('@chronolog/peer-session/kernel');
  const { guestDecidersOf, registersOf, setGuestDeciders } = await import('../../session/log-grants.mjs');

  const hostIdentity = createLogIdentity();
  const host = new LogService({ identity: hostIdentity, store: new MemoryBytesStore() });
  const owner = createLogIdentity();
  const anon = createLogIdentity();
  const genesis = await createLog(host, {
    creator: owner, creatorAccountId: 'acct:owner', finality: notaryPolicy(hostIdentity.publicKeyHex, { slackMs: 3_000, intervalMs: 20 }),
    domains: [{ domain: 'os', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['vfs', 'os/sandbox'] }],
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
  // As Chronolog's authorityGenesisOf
  const authGenesis = { logId: genesis.logId, creatorPublicKeyHex: genesis.creatorPublicKeyHex, creatorAccountId: genesis.creatorAccountId, authorityRules: genesis.authorityRules,
    roles: genesis.roles, grants: genesis.grants, trustedIssuers: genesis.trustedIssuers, maxAttestationSkewMs: genesis.maxAttestationSkewMs, domains: genesis.domains };
  const decides = hex => canDecideDerivation(authGenesis, app.session.authority.latest().registers, hex);

  // Guests writing (`writer` on the domain for @anyone) do not decide
  assert.equal(guestDecidersOf(registersOf(app)), 'none');
  await app.grant({ subject: '@anyone', role: 'writer', target: 'domain:os' });
  await app.sync();
  assert.equal(decides(owner.publicKeyHex), true);
  assert.equal(decides(anon.publicKeyHex), false);

  // Signed-in guests opted in: anonymous visitors still do not decide
  await setGuestDeciders(app, 'signed-in');
  await app.sync();
  assert.equal(guestDecidersOf(registersOf(app)), 'signed-in');
  assert.equal(decides(anon.publicKeyHex), false);

  // A public free-for-all demo: anyone decides
  await setGuestDeciders(app, 'anyone');
  await app.sync();
  assert.equal(guestDecidersOf(registersOf(app)), 'anyone');
  assert.equal(decides(anon.publicKeyHex), true);

  // Back to writers only
  await setGuestDeciders(app, 'none');
  await app.sync();
  assert.equal(guestDecidersOf(registersOf(app)), 'none');
  assert.equal(decides(anon.publicKeyHex), false);
  await assert.rejects(setGuestDeciders(app, /** @type {any} any: a deliberately unknown deciders setting */ ('everyone')), { code: 'DERIVATION_DECIDERS_INVALID' });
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
  assert.equal(next.windows[win.id].points[0].action.verdict,'saved');
  assert.equal(next.windows[win.id].points[0].action.evidence,undefined);
  // A point names only the fact that saved it, never one its client claims (previews.mjs)
  const claimed = {...args,point:{...point,factId:'f'.repeat(64)}};
  assert.equal('factId' in wm.reduce(initial,tx('bob','saveGui',claimed),ctx()).state.windows[win.id].points[0],false);
  assert.equal(wm.reduce(initial,{...tx('bob','saveGui',claimed),factId:'a'.repeat(64)},ctx()).state.windows[win.id].points[0].factId,'a'.repeat(64));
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
  const write=(app,id)=>app.submit({ domain: 'app', updates: [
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

test('simulation windows: free seats, the freeze rule in the reducer, no checkpoint saves, take-over forks',async()=>{
  const wm=await loadWm(),id='game',build='d'.repeat(64);
  const { simulations } = await import('../../docs/tutorial/templates/desktop/simulation-catalog.mjs');
  const S = simulations.find(s => s.id === 'life').segment;
  const win={id,kind:'gui',appName:'life',build};
  let state=wm.reduce(null,tx('a','openWindow',win),ctx()).state;
  assert.deepEqual(state.windows[id].sim,{start:0,sealed:0,base:0,open:[],idle:[],tail:[],tape:[],snaps:[],marks:[],split:null,origin:null});
  const join=(who,slot,epoch,join=true)=>wm.reduce(state,tx(who,'setSeat',{id,client:who,slot,epoch,join}),ctx());
  state=join('a',0,0).state;
  assert.equal(join('b',0,1).code,'wm:seat_taken');
  assert.equal(join('a',1,1).code,'wm:already_seated');
  // A join is decided on the window as the log has it: a claim made before 'a' sat still takes a free seat
  state=join('b',1,0).state;
  const runs=[[S,[0,0,0,0,0]]];
  const input=(who,seat,k,r=runs)=>wm.reduce(state,tx(who,'simInput',{id,seat,k,runs:r}),ctx());
  assert.equal(input('b',0,0).code,'wm:sim_not_seated');
  assert.equal(input('a',0,0,[[S,[12,0,0,0,0]]]).code,'wm:sim_invalid');
  // Life's ops end at 11, the glider gun
  assert.ok(input('a',0,0,[[S,[11,40,20,1,0]]]).ok);
  // Ready is the holder's own flag on the log, and changes no claim
  const ready=(who,slot,value)=>wm.reduce(state,tx(who,'setSeat',{id,slot,ready:value}),ctx());
  assert.equal(ready('a',1,true).code,'wm:seat_owner');
  const readied=ready('a',0,true).state.windows[id];
  assert.deepEqual([readied.seats[0].ready,readied.seats[1].ready,readied.epoch],[true,false,2]);
  for(let k=0;k<2;k++) state=input('a',0,k).state;
  assert.equal(state.windows[id].sim.sealed,1);
  assert.equal(input('b',1,0).code,'wm:sim_sealed');
  state=input('b',1,1).state;
  // Both holders committed segment 1: nobody seated can add to it, so it is sealed too
  assert.equal(state.windows[id].sim.sealed,2);
  const save=wm.reduce(state,tx('a','saveGui',{id,build,base:null,point:{id:'p',file:'p',parent:null,size:1,length:1,
    gzip:false,path:'/',label:'P',digest:build,action:{summary:'P'}}}),ctx());
  assert.equal(save.code,'wm:sim_window');
  assert.equal(join('other',1,2,false).code,'wm:seat_owner');
  const fork=(tick)=>wm.reduce(state,tx('c','openWindow',{id:'fork',kind:'gui',appName:'life',build,source:{id,tick}}),ctx());
  assert.equal(fork(S * 3).code,'wm:sim_unsealed');
  const forked=fork(S).state.windows.fork;
  assert.deepEqual([forked.sim.start,forked.seats,forked.sim.origin.parts[0].from],[1,[null,null,null,null],0]);
});
test('a simulation window names the device that opened it, apart from the account that owns it',async()=>{
  const wm=await loadWm(),win={id:'game',kind:'gui',appName:'life',build:'d'.repeat(64)};
  const opened=wm.reduce(null,{...tx('device-key','openWindow',win),account:'ada'},ctx()).state.windows.game;
  assert.deepEqual([opened.openedBy,opened.owner],['device-key','ada']);
});
// People who open a shared window together each take a seat: a claim without a slot is decided in
// log order on the seats as they are, so none is refused for coming second
async function checkSeats(wm) {
  const build='d'.repeat(64);
  for (const [appName,slots] of /** @type {[string, number][]} */ ([['life',4],['chess',2]])) {
    const id='w-'+appName;
    let state=wm.reduce(null,tx('a','openWindow',{id,kind:'gui',appName,build}),ctx()).state;
    // Everyone saw the window with every seat free (epoch 0) and asks for any seat at once
    const anySeat=(who,client=who)=>wm.reduce(state,tx(who,'setSeat',{id,client,join:true,epoch:0}),ctx());
    const authors=['a','b','c','d','e'].slice(0,slots+1);
    for (const who of authors) {
      const r=anySeat(who);
      assert.equal(r.ok,true,`${appName}: every claim is accepted (${who}: ${r.code ?? ''})`);
      state=r.state;
    }
    assert.deepEqual(state.windows[id].seats.map(s=>s?.author),authors.slice(0,slots),`${appName}: seats go in log order; the one left over watches`);
    const epoch=state.windows[id].epoch;
    assert.deepEqual(anySeat('a').state,state,`${appName}: asking again from the same tab changes nothing`);
    // From another tab it takes the author's own seat there
    const moved=anySeat('a','tab-2').state.windows[id];
    assert.deepEqual([moved.seats[0].author,moved.seats[0].client,moved.seats.filter(Boolean).length],['a','tab-2',slots]);
    // Leaving needs no epoch; leaving a seat already free changes nothing
    const left=wm.reduce(state,tx('a','setSeat',{id,client:'a',slot:0,join:false}),ctx());
    assert.equal(left.state.windows[id].seats[0],null);
    assert.deepEqual(wm.reduce(left.state,tx('a','setSeat',{id,client:'a',slot:0,join:false}),ctx()).state,left.state);
    // The owner frees someone else's seat only as it saw the seating
    assert.equal(wm.reduce(state,tx('a','setSeat',{id,client:'a',slot:1,join:false,epoch:epoch-1}),ctx()).code,'wm:seat_changed',
      `${appName}: freeing another's seat never frees someone who sat down since`);
    assert.equal(wm.reduce(state,tx('a','setSeat',{id,client:'a',slot:1,join:false,epoch}),ctx()).state.windows[id].seats[1],null);
  }
}
test('people who open a shared window together each take a seat: any-seat claims are decided in log order, none refused',async()=>{
  await checkSeats(await loadWm());
});
test('a chess window has White and Black seats: only a side\'s holder saves its move, a watcher saves nothing',async()=>{
  const wm=await loadWm(),id='chess-1',build='c'.repeat(64);
  let state=wm.reduce(null,tx('a','openWindow',{id,kind:'gui',appName:'chess',build}),ctx()).state;
  assert.deepEqual([state.windows[id].seats,state.windows[id].sim],[[null,null],undefined]);
  const point=(pid,parent,...steps)=>({id:pid,file:pid,parent,size:1,length:1,gzip:false,path:'/',label:pid,digest:build,
    action:{summary:pid,...(steps.length && {command:['chess','x'.repeat(64),...steps]})}});
  const save=(who,pid,...steps)=>wm.reduce(state,tx(who,'saveGui',{id,build,base:state.windows[id].points.at(-1)?.id??null,
    point:point(pid,state.windows[id].points.at(-1)?.id??null,...steps)}),ctx());
  // The first save sets the game up before anyone can sit
  state=save('a','start').state;
  assert.equal(save('a','e4','m:e2e4:w').code,'wm:not_your_seat','nobody moves a side nobody holds');
  state=wm.reduce(state,tx('a','setSeat',{id,client:'a',slot:0,epoch:0,join:true}),ctx()).state;
  state=wm.reduce(state,tx('b','setSeat',{id,client:'b',slot:1,epoch:1,join:true}),ctx()).state;
  assert.equal(save('b','e4','m:e2e4:w').code,'wm:not_your_seat','Black may not move for White');
  assert.equal(save('c','e4','m:e2e4:w').code,'wm:not_your_seat','a watcher never moves');
  assert.equal(save('c','engine','e:e2e4:20000:16').code,'wm:not_seated','a watcher never asks the engine');
  state=save('a','e4','m:e2e4:w').state;
  // Black answers a minute and a half later
  state=wm.reduce(state,tx('b','saveGui',{id,build,base:'e4',point:point('e5','e4','e:e7e5:20000:16')},100_000),ctx()).state;
  assert.deepEqual(state.windows[id].points.map(p=>[p.id,p.author]),[['start','a'],['e4','a'],['e5','b']]);
  // A holder who saved nothing for over ten minutes leaves the seat free to take; at ten minutes it stays theirs
  const take=(slot,at)=>wm.reduce(state,tx('c','setSeat',{id,client:'c',slot,epoch:state.windows[id].epoch,join:true},at),ctx());
  assert.equal(take(0,10_000+600_000).code,'wm:seat_taken');
  assert.deepEqual(take(0,10_000+600_001).state.windows[id].seats.map(x=>x?.author),['c','b']);
  assert.equal(take(1,10_000+600_001).code,'wm:seat_taken','Black saved since it sat, so its seat stays');
  assert.deepEqual(take(1,100_000+600_001).state.windows[id].seats.map(x=>x?.author),['a','c']);
  // A fork of a chess window starts with free seats
  const fork=wm.reduce(state,tx('c','openWindow',{id:'chess-2',kind:'gui',appName:'chess',build,source:{id,point:'e5'}}),ctx()).state;
  assert.deepEqual(fork.windows['chess-2'].seats,[null,null]);
  // Sitting down counts as activity: a new holder keeps the seat for ten minutes before saving anything
  const sat=wm.reduce(fork,tx('c','setSeat',{id:'chess-2',client:'c',slot:0,epoch:fork.windows['chess-2'].epoch,join:true},700_000),ctx()).state;
  const steal=wm.reduce(sat,tx('d','setSeat',{id:'chess-2',client:'d',slot:0,epoch:sat.windows['chess-2'].epoch,join:true},1_300_000),ctx());
  assert.equal(steal.code,'wm:seat_taken');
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

test('package heads and committed steps are fenced across upgrades and forks',async()=>{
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
  assert.equal(present(state).windows.window.pkg.build,build);
  assert.equal(present(state).windows.window.execution,undefined,'no provider, offer or delegated request');
  // A browser commits only its own run. Nobody can hand a step to another device.
  for(const removed of ['setProvider','requestExecution','requestBuild','endBuild'])
    assert.equal(wm.reduce(state,tx('admin',removed,{id:'window'}),ctx({admin:true})).code,'unknown_command');
  const args=[0,0,0], display={width:1,height:1,stateBytes:0,buttons:[]};
  const save={id:'window',build,base:null,point:{id:'out',file:'out',parent:null,size:4,length:4,gzip:false,path:'/',label:'Output',digest:next,
    action:{summary:'Output',command:args,display}}};
  op('writer','saveGui',save,'wm:derived_only');
  op('writer','commitStep',{id:'window'},'wm:missing_execution');
  const metadata={id:'window',build,base:null,client:'tab',args,display};
  const receipt={intent:'out',descriptor:'cas:sha256-'+build,author:'writer',root:'cas:sha256-'+next,digest:next,size:4};
  function consume(changes,expected,patch={}){
    const command={...tx('writer','commitStep',{id:'window'}),opId:'out',updateIndex:1,updates:[{topic:'runs'},{}]};
    const r=wm.reduce(structuredClone(state),command,ctx({topics:{runs:{metadata:{...metadata,...changes},receipt:{...receipt,...patch}}}}));
    if(expected)assert.equal(r.code,expected,expected);
    else {assert.equal(r.ok,true,r.code);state=r.state;}
  }
  consume({},'wm:stale_run',{intent:'stale'});
  consume({},'wm:stale_run',{author:'someone-else'});
  consume({id:'other'},'wm:stale_run');
  consume({build:next},'wm:stale_run');
  consume({base:'missing'},'wm:stale_run');
  consume({});
  assert.deepEqual(present(state).windows.window.points[0].execution,{...receipt,client:'tab'});
  consume({},'wm:stale_run');
  op('admin','installPackage',{name,base:next,remove:true});
  op('writer','openWindow',{...win,id:'fork',source:{id:'window',point:'out'}});
  assert.equal(present(state).windows.fork.pkg.build,build);
  assert.deepEqual(present(state).windows.fork.points[0].action.display,display);
});

test('a writer runs its own pinned steps and fresh and trusting readers recover the result',async t=>{
  const {createOsBridge}=await import('../../session/os-bridge.mjs');
  const {grantStep,auditStep}=await import('../../docs/tutorial/templates/desktop/step-grants.mjs');
  const {readStep,submitStep}=await import('../../docs/tutorial/templates/desktop/step-program.mjs');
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
  const read=async app=>(await app.query('wm',{query:'wm',arguments:{}})).windows[id];
  assert.equal((await read(participant)).points.length,0);
  for(let i=1;i<=3;i++){
    assert.equal(await submitStep(participant,await read(participant),'tab',[i===1?0:1,0,0]),null);
    assert.equal((await read(participant)).points.length,i);
  }
  // The steps show at once on the participant; the owner sees them once they reach it
  await participant.sync();
  await owner.sync();
  assert.equal((await read(owner)).points.length,3);
  const cold=await open();
  const w=await read(cold);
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
  const step={id,client:'owner',build,args:[1,0,0],base:w.points.at(-1).id};
  const before=await cold.query('runs',null);
  const failed=await result(cold,update('runs','run',step),update('wm','commitStep',{id:'missing'}));
  assert.equal(failed.rejectionCode,'wm:missing_execution');
  assert.deepEqual(await cold.query('runs',null),before);
  assert.deepEqual((await read(cold)).points,w.points);
  const untrusted=await open(undefined,undefined,{mode:'claims-only',trustedSigners:new Set([createLogIdentity().publicKeyHex]),threshold:1});
  assert.match(untrusted.session.interruptedFolds.get('app')?.message??'',/AWAITING_ATTESTATION/);
});

test('portable package loader rejects changed bytes before execution and undeclared imports',async()=>{
  const {loadPackage,inspectPackage}=await import('../../docs/tutorial/templates/desktop/portable-apps.mjs');
  const bytes=new TextEncoder().encode(JSON.stringify({name:'one',title:'One',format:'chronolog/rgba-wasm/v1',
    width:1,height:1,stateBytes:0,buttons:[],wasm:'AGFzbQEAAAA='}));
  await assert.rejects(loadPackage({file:()=>({readBytes:async()=>bytes})},{name:'one',title:'One',bytes:bytes.length,build:'1'.repeat(64)}),/digest mismatch/);
  await assert.rejects(inspectPackage(bytes),/env.memory/);
});

test('desktop GUI launchers use published assets and refuse external frame sources', async () => {
  const desktop = new URL('../../docs/tutorial/templates/desktop/', import.meta.url);
  const { catalog } = await import(new URL('gui-catalog.mjs', desktop).href);
  const { createAppFrame } = await import(new URL('app-frame.mjs', desktop).href);
  const { gunzipSync } = await import('node:zlib');
  const desktopAssets = new URL('../../docs/tutorial/templates/desktop-assets/', import.meta.url);
  const read = async name => {
    try { return JSON.parse(await readFile(new URL(name + '.json', desktop), 'utf8')); }
    catch { return JSON.parse(await readFile(new URL(name + '.json', desktopAssets), 'utf8')); }
  };
  const ids = new Set(catalog.map(app => app.id));
  assert.equal(ids.size, catalog.length);
  const html = await readFile(new URL('index.html', desktop), 'utf8');
  for (const [, id] of html.matchAll(/data-studio="([^"]+)"/g)) assert.ok(ids.has(id), id);
  // The Puzzles card opens the picker (not an app); the picker lists exactly the puzzle catalog,
  // and each of its cards launches that game, a catalog app with its own payload (checked below)
  assert.deepEqual([...html.matchAll(/data-picker="([^"]+)"/g)].map(([, id]) => id), ['puzzles']);
  const { puzzles } = await import(new URL('puzzle-catalog.mjs', desktop).href);
  const { puzzleGames } = await import(new URL('gui-catalog.mjs', desktop).href);
  assert.equal(puzzles.length, 40);
  assert.deepEqual(puzzleGames.map(game => game.title), puzzles.map(p => p.title));
  for (const game of puzzleGames) assert.ok(ids.has(game.id), game.id);
  const { mountPuzzlePicker } = await import(new URL('puzzle-picker.mjs', desktop).href);
  const element = () => {
    const node = { dataset: {}, children: [], hidden: false, attributes: {}, listeners: {},
      append: (...kids) => node.children.push(...kids), setAttribute: (k, v) => { node.attributes[k] = v; },
      removeAttribute: k => { delete node.attributes[k]; }, addEventListener: (t, fn) => { node.listeners[t] = fn; },
      click: () => node.onclick?.(), focus() {} };
    return node;
  };
  const previous = globalThis.document;
  globalThis.document = fake({ createElement: element });
  try {
    const chosen = [];
    const body = { replaceChildren: root => { body.root = root; } };
    mountPuzzlePicker(body, { choose: async id => { chosen.push(id); } });
    const cards = body.root.children.find(node => node.className === 'puzzle-grid').children;
    assert.deepEqual(cards.map(card => card.dataset.puzzle), puzzleGames.map(game => game.id), 'the picker lists exactly the puzzle catalog');
    for (const card of cards) { card.click(); await new Promise(r => setTimeout(r, 0)); }
    assert.deepEqual(chosen, puzzleGames.map(game => game.id), 'every puzzle launches from the picker');
  } finally {
    globalThis.document = previous;
  }
  assert.throws(() => createAppFrame(null, { src: 'https://external.invalid/' }), /bundled application/);
  for (const { id, parts, runtime } of catalog) {
    const { data, digest } = await read(id);
    const payload = parts ? (await Promise.all(Array.from({ length: parts }, (_, i) => read(id + '-' + i)))).join('') : data;
    const bytes = gunzipSync(Buffer.from(payload, 'base64'));
    assert.equal(createHash('sha256').update(bytes).digest('hex'), digest, id);
    if (runtime === 'fixed') continue;
    const csp = bytes.toString('utf8', 0, 4096).match(/Content-Security-Policy"\s+content="([^"]+)"/)?.[1];
    assert.ok(csp?.includes("default-src 'none'"), id);
    assert.doesNotMatch(csp, /https?:|wss?:|\*/, id);
  }
});

test('JSON project applications reconstruct compact source edits and reject a different predecessor', async () => {
  const { planAction, reconstruct } = await import('../../docs/tutorial/templates/desktop/app-actions.mjs');
  const encode = color => new TextEncoder().encode(JSON.stringify({source:'<svg>' + ' '.repeat(400) + color + '</svg>'}));
  const before = encode('violet'), after = encode('teal');
  const action = await planAction({id:'project',title:'Project',project:'json'}, null, 'Edit', after, before, async () => before);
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

test('process promotion refuses a split domain before exporting private bytes',async()=>{
  const scratch=localSandboxExtensions({app:fake({
    can:()=>true,
    genesis:{domains:[{domain:'os',privacy:{content:'public'}}]},
    session:{domainOfTopic:topic=>topic==='procs'?'os':'windows'},
    branch:async()=>assert.fail('accessed private checkpoint before validating the destination'),
  })});
  await assert.rejects(scratch.methods['sandbox.shareDesktopProcess']({
    sourcePid:'private',window:{pid:'shared',kind:'canvas'},
  }),/same domain/);
});

test('unrecognized Wasm package compares both orders, rebases a stale peer once, follows its profile and preserves conflicts', async t => {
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
  await owner.sync();
  await peer.sync();
  const first = await read(peer);
  const more = [1,0,0], twice = [2,0,0], tap = [-1,0,0];
  await submitStep(owner, first, 'alice', more);
  await owner.sync();
  await peer.sync();
  const compare = stepExperiments(peer);
  const second = await read(peer);
  // A tap also adds one. It differs from More, so without a profile both
  // orders run on disposable copies.
  const merged = await submitStep(peer, first, 'bob', tap, {compare});
  assert.ok('reverse' in merged, 'the step ran and was compared');
  const mergedProbes = /** @type {{ forward: { exact: string }, reverse: { exact: string } }} */ (merged);
  assert.equal(merged?.applied, true);
  assert.equal(mergedProbes.forward.exact, mergedProbes.reverse.exact);
  const third = await read(peer);
  assert.equal(third.points.length, 3);
  assert.equal(third.points.at(-1).action.rebasedFrom, first.points[0].id);
  const refusal = await submitStep(peer, second, 'bob', twice, {compare});
  assert.ok('reverse' in refusal, 'the step ran and was compared');
  const refusalProbes = /** @type {{ forward: { exact: string }, reverse: { exact: string } }} */ (refusal);
  assert.equal(refusal.applied, false);
  assert.notEqual(refusalProbes.forward.exact, refusalProbes.reverse.exact);
  const check = {id, build, base:first.points[0].id, head:third.points[2].id};
  assert.equal((await compare(check)).exact, true);
  await assert.rejects(compare({...check, build:'0'.repeat(64)}), /changed/);
  // Deliberately bypass the client to exercise admission of forged predictions.
  const {submitDerivedCommand}=await import('../../docs/tutorial/shared/helpers/derived-command.mjs');
  const forged=(w,probe)=>submitDerivedCommand(peer,{domain:'app',operationId:crypto.randomUUID(),
    compute:{topic:'runs',command:'run',args:{id,build,client:'bob',base:w.points.at(-1).id,args:more,probe}},
    consume:{topic:'wm',command:'commitStep',args:{id}}});
  await assert.rejects(forged(third,{base:second.points.at(-1).id,digest:'0'.repeat(64)}), /run:probe_mismatch/);
  const cold = await open();
  assert.deepEqual((await read(cold)).points, third.points);
  assert.deepEqual(await readStep(cold, {id}, third.points.at(-1)), new Uint8Array([3,0,0,0]));
  const many = await submitStep(peer,first,'bob',tap,{compare});
  assert.ok('compared' in many, 'the step ran and was compared');
  assert.equal(many.compared,2);
  assert.equal(many.applied,true);
  const fourth = await read(peer);
  assert.deepEqual(await readStep(peer,{id},fourth.points.at(-1)),new Uint8Array([4,0,0,0]));
  // A profile for this build lets the browser skip its comparison or hold
  // the input at once. The reducer still derives the step and checks the
  // predicted digest.
  const profile = async () => ({profileBuild:build, profile:{format:'chronolog/commutation/v1', build,
    classes:[{name:'Tap',when:[-1,null,null]},{name:'More',when:[1,0,0]},{name:'Twice',when:[2,0,0]}],
    pairs:[{a:0,b:1,outcome:'always'},{a:0,b:2,outcome:'never'},{a:1,b:2,outcome:'never'}]}});
  const reviewed = await submitStep(peer,first,'bob',twice,{compare:()=>assert.fail('unexpected comparison'),profile});
  assert.deepEqual([reviewed.applied,reviewed.review.decision,reviewed.review.pair],[false,'review',['More','Twice']]);
  assert.deepEqual(await read(peer),fourth);
  const predicted = await submitStep(peer,first,'bob',more,{compare,profile});
  assert.ok('compared' in predicted && 'plan' in predicted, 'the step ran and was compared');
  assert.deepEqual([predicted.applied,predicted.predicted,predicted.compared,/** @type {{ reason: string }} */ (predicted.plan).reason],[true,true,0,'profile']);
  const fifth = await read(peer);
  assert.equal(fifth.points.at(-1).action.rebasedFrom,first.points[0].id);
  assert.deepEqual(await readStep(peer,{id},fifth.points.at(-1)),new Uint8Array([5,0,0,0]));
  const foreign = async () => ({...await profile(),profileBuild:'0'.repeat(64)});
  const ignored = await submitStep(peer,first,'bob',twice,{compare:async()=>{throw Error('compared live')},profile:foreign});
  assert.equal(ignored.unavailable,'compared live','a profile for another build is ignored');
  const held = await submitStep(peer,first,'bob',twice,{compare:async()=>{throw Error('interrupted')}});
  assert.equal(held.unavailable,'interrupted');
  assert.deepEqual(await read(peer),fifth);
  await assert.rejects(forged(fifth,{base:'missing',digest:present('forward' in many ? many.forward : undefined).exact}), /run:invalid_probe/);
  const ordered=await submitStep(peer,first,'bob',twice,{allowOrdered:()=>true,compare:()=>assert.fail('unexpected comparison')});
  assert.deepEqual(ordered,{applied:true,ordered:true,total:4});
  const actual=(await read(peer)).points.at(-1);
  assert.equal(actual.parent,fifth.points.at(-1).id);
  assert.equal(actual.action.rebasedFrom,undefined);
  assert.deepEqual(await readStep(peer,{id},actual),new Uint8Array([10,0,0,0]));
  assert.deepEqual((await read(await open())).points.at(-1),actual);
});

test('workspace observers show keyed SQL changes and same-size VFS edits without authoring', async t => {
  const { readWorkspaceTree, workspaceComparison } =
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
      if (!keyText.trim()) return null;
      const key = keyText.split(',').map(column => column.trim());
      return observeRows({ scope: session.applicationId, resource: 'db/query', revision: view.topicLastOpId('db'), key, columns: raw.columns, rows: raw.rows });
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
  await assert.rejects(readWorkspaceTree(/** @type {Parameters<typeof readWorkspaceTree>[0]} */ (fake({ applicationId: owner.applicationId, async readView() { // partial fake: a view that fails
    return { async query() { return null; }, release() { released = true; } };
  } }))), /File tree unavailable/u);
  assert.equal(released, true);
});

test('a second stale head holds the proposal while a lost reply permits no replay', async () => {
  const {submitStep} = await import('../../docs/tutorial/templates/desktop/step-program.mjs');
  const win = /** @type {StepWindow} */ (fake({id:'w',build:'b',points:[{id:'p'}]})); // partial window
  const refused = {outcome:/** @type {const} */ ('rejected'),rejectionCode:'wm:gui_stale'};
  const compare = async () => ({exact:true,forward:{exact:'a'.repeat(64)},head:'q'});
  for(const lost of [1,2,0]){
    const requests=[];
    const session=/** @type {StepSession} */ (fake({submit:async input=>{ // partial fake: a session that only submits
      requests.push(input);
      return {materialized:async()=>{
        if (requests.length===lost) throw Error('reply lost');
        return refused;
      }};
    }}));
    const work=submitStep(session,win,'alice',[1,0,0],{compare});
    if(lost) await assert.rejects(work,/reply lost/);
    else assert.equal((await work).unavailable,'wm:gui_stale');
    assert.equal(requests.length,lost||2);
    if(requests.length===2){
      assert.notEqual(requests[0].operationId,requests[1].operationId);
      const next=requests[1].updates[0].input.arguments;
      assert.equal(next.base,'q');
      assert.equal(next.probe.base,'p');
      assert.equal(next.epoch,undefined);
    }
  }
});

test('high trust stops at a second race, changed program, missing ancestor, or uncertain receipt',async()=>{
  const {submitStep}=await import('../../docs/tutorial/templates/desktop/step-program.mjs');
  const base={id:'a',execution:{descriptor:'program'}};
  const head={...base,id:'b',parent:'a',action:{display:{buttons:['tap']}}};
  const win=/** @type {StepWindow} */ (fake({id:'room',build:'build',points:[base]})); // partial window
  for(const scenario of ['lost','gone','replaced','race','lost-retry']){
    const next={...win,points:[base,head]};
    if(scenario==='gone')next.points=[head];
    if(scenario==='replaced')next.points=[base,{...head,execution:{descriptor:'replacement'}}];
    const sent=[];
    let released=0;
    const session=/** @type {StepSession} */ (fake({ // partial fake: views one window, submits
      readView:async()=>({query:async()=>({windows:{room:next}}),release(){released++}}),
      submit:async op=>{
        sent.push(op);
        return {materialized:async()=>{
          if(scenario==='lost'||(scenario==='lost-retry'&&sent.length===2))throw Error('uncertain');
          return {outcome:'rejected',rejectionCode:'wm:gui_stale'};
        }};
      },
    }));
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
    return {ok:true,state:{driveOutput:{opId:tx.opId,commands:[]}},
      result:{opId:tx.opId,command,user:'ada',result:{stdout:command.cmd,stderr:'',exitCode:0,cwd:'/mnt'}}};
  },query(state){return state}};`;
  const hash=await owner.cas.put(new TextEncoder().encode(source),[],'public');
  assert.equal((await owner.session.bindTopic({domain:'app',topic:'os/desktop',module:'cas:sha256-'+hash})).ok,true);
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
  // Each line names its fact and time, so the Desktop can say where it came from and link that moment.
  const facts=(await cold.history({topics:['os/journals']})).commands.filter(c=>c.parts.every(p=>p.outcome==='accepted'));
  assert.equal(rows[0].factId,facts[0].factId,'a journal line names the fact that ran it');
  assert.notEqual(rows[0].opId,rows[0].factId,"and keeps its write's own id apart");
  // "Jump to that moment" opens a moment history names: the fact, never the write's id.
  const moment=resultMoment(rows[0],{window:'term'});
  assert.equal(moment?.at,facts[0].factId,'the moment link resolves to a history fact');
  assert.deepEqual(moment,{at:facts[0].factId,window:'term'});
  assert.equal(rows[0].at,facts[0].authorTimeMs,'and its time');
  assert.equal(rows[0].by,facts[0].authorHex,'and the device that signed it');
});

test('a window picture rides on a public page\'s save to the fork family, and a peer finds it by the fact the point names', async t => {
  const { writePoint } = await import('../../docs/tutorial/templates/desktop/shared-points.mjs');
  const { previewOfWrite, sessionPreviews } = await import('../../docs/tutorial/shared/helpers/previews.mjs');
  // A public page writes to its fork family (session/log-page.mjs)
  const { owner, open } = await newFixture(t, { writeTarget: 'family' });
  const win = { id: 'gui-picture', kind: 'gui', appName: 'fifteen', build: 'b'.repeat(64) };
  assert.equal((await result(owner, update('wm', 'openWindow', win))).outcome, 'accepted');
  const picture = new Uint8Array(900).map((_, i) => (i * 11 + 3) & 0xff);
  const point = await writePoint(({ session: owner, id: 'turn', win,
    branch: fake({ head: null, entries: [] }), bytes: new Uint8Array([42]), label: 'Move', route: '/', action: fake({ summary: 'Move' }), closed: () => false,
    preview: { bytes: picture, mediaType: 'image/webp' } }));
  assert.equal(point.id, 'turn');
  await owner.sync();
  const save = owner.session.heldFacts('app').find(f => f.parts.some(p => p.kind === 'command' && p.topic === 'wm' && p.input?.command === 'saveGui'));
  assert.equal(save.target.kind, 'family', 'the save goes to the fork family');
  const peer = await open();
  const saved = (await peer.query('wm', { query: 'wm', arguments: {} })).windows[win.id].points.at(-1);
  assert.equal(saved.id, 'turn');
  assert.match(saved.factId, /^[0-9a-f]{64}$/u, 'the point names the fact that saved it');
  const previews = sessionPreviews(peer);
  const found = await previewOfWrite(previews, 'wm', saved.factId);
  assert.ok(found, 'the peer lists the picture under that fact');
  assert.deepEqual([found.topic, found.bytes, found.mediaType, found.authorHex], ['wm', 900, 'image/webp', owner.publicKeyHex]);
  assert.deepEqual(new Uint8Array(await previews.read(found)), picture);
  assert.equal(await previewOfWrite(previews, 'wm', saved.id), null, 'not under the client\'s point id');
  // A point that claims a fact keeps the one that saved it
  const forged = await result(owner, update('wm', 'saveGui', { id: win.id, build: win.build, base: 'turn', point: {
    id: 'next', file: 'next', parent: 'turn', size: 1, length: 1, gzip: false, path: '/', label: 'x', factId: saved.factId,
    digest: createHash('sha256').update('x').digest('hex'), action: { summary: 'x' } } }));
  assert.equal(forged.outcome, 'accepted');
  const next = (await owner.query('wm', { query: 'wm', arguments: {} })).windows[win.id].points.at(-1);
  assert.equal(next.id, 'next');
  assert.notEqual(next.factId, saved.factId);
});

test('CAS-backed GUI saves put immutable bytes with background publish and never retry ambiguous failures', async () => {
  const { writePoint } = await import('../../docs/tutorial/templates/desktop/shared-points.mjs');
  const calls = [];
  const input = {
    session: {
      genesis: { domains: [{ domain: 'os', isDefaultDomain: true, privacy: { content: 'public' } }] },
      content: {
        unpublished: 0,
        async put(bytes, opts) {
          assert.equal(opts.domain, 'os');
          assert.equal(opts.publish, 'background');
          calls.push('content.put');
          return { visibility: 'public', hash: 'a'.repeat(64), bytes: bytes.byteLength };
        },
      },
      submit: async (/** @type {import('@chronolog/peer-session').LogSubmission} */ { operationId, updates }) => {
        assert.equal(operationId, 'gui.turn');
        const sent = /** @type {{ arguments: { base?: string, point: { content: { hash: string } } } }} */ (updates[0].input);
        calls.push(updates.map(update => update.topic).join(','));
        assert.equal(sent.arguments.base, 'old');
        assert.equal(sent.arguments.point.content.hash, 'a'.repeat(64));
        return { materialized: async () => ({ outcome: /** @type {const} */ ('accepted') }), finalized: async () => assert.fail('a point does not wait for finality') };
      },
    },
    id: 'turn', win: { id: 'game', build: 'b' }, branch: { head: 'old', entries: [] },
    bytes: new Uint8Array([42]), closed: () => false,
  };
  assert.equal((await writePoint(fake(input))).id, 'turn');
  assert.deepEqual(calls, ['content.put', 'wm']);
  calls.length = 0;
  input.session.submit = async () => { calls.push('submit'); throw Error('offline'); };
  await assert.rejects(writePoint(fake(input)), /offline/);
  assert.deepEqual(calls, ['content.put', 'submit']);
});

test('Files hides only generated shared checkpoint chunks by default', async () => {
  const { explorerEntries } = await import('../../docs/tutorial/templates/desktop/workspace-apps.mjs');
  const id = '263ac437-d7cc-48db-9a05-ac24101d20a6';
  const user = ['.env','.gui-design.txt','.gui-sim-personal-0','sub/.gui-'+id+'-0'].map(name=>({path:'/shared/'+name,kind:'file'}));
  const chunks = ['sim-','tape-','rec-',''].map(type=>({path:'/shared/.gui-'+type+id+'-11',kind:'file'}));
  const all = [...user,...chunks];
  assert.deepEqual(explorerEntries(all),user);
  assert.deepEqual(explorerEntries(all,true),all);
});

test('private process replies transfer changed rows and new scrubber frames without dropping siblings or staged effects', async t => {
  const frame = i => ({ step: i, stepId: 'batch', stdout: String(i % 10).repeat(8192), frame: { i } });
  const first = Array.from({ length: 64 }, (_, i) => frame(i));
  const idle = { step: 64, stepHistory: first, stdout: 'unchanged' };
  
  /** @type {Record<string, { step: number, [key: string]: unknown }>} */
  let procs = { editor: idle, sibling: idle, exited: idle };
  const outcomes = [{ outcome: /** @type {const} */ ('accepted') }];
  const effects = { driveOutput: { commands: [{ command: 'writeFile' }] }, staged: { topics: {} } };
  const result = () => structuredClone({ accepted: true, outcomes, states: {
    procs: { ...effects, procs }, vfs: { unused: 'x'.repeat(1 << 20) },
  } });
  let lost = false, reject = false, onlyVfs = false;
  const branch = {
    submit: async () => reject ? { ...result(), accepted: false, outcomes: [{ reason: 'denied' }] }
      : onlyVfs ? { accepted: true, outcomes, states: { vfs: {} } } : result(),
    simulate: async () => result(),
    topicState: topic => topic === 'procs' ? { procs } : null,
    async close() {},
    async destroy() {},
  };
  /** @type {import('@chronolog/peer-session').LogBranch} */
  const opened = fake({ ...branch });
  const { methods } = localSandboxExtensions({ app: fake({ branch: async () => opened }) });
  const sizes = [];
  const client = localProcessBranch({ extensions: { async call(name, [params]) {
    const packet = structuredClone(await methods[name](params));
    sizes.push(JSON.stringify(packet).length);
    if (lost) throw Error('reply lost');
    return packet;
  } } });
  const read = async () => (await client.submit({ updates: [update('procs', 'step', {pid:'editor'})] })).states.procs.procs;
  const initial = await read();
  assert.deepEqual(initial, procs);
  const updated = { ...idle, step: 65, stepHistory: [...first.slice(1), frame(64)] };
  procs = { editor: updated, sibling: idle, child: { step: 0 } };
  const next = await read();
  assert.deepEqual(next, procs);
  assert.equal(next.sibling, initial.sibling);
  const previousBytes = JSON.stringify(result()).length;
  t.diagnostic(`Serialized private update dropped from ${previousBytes} to ${sizes.at(-1)} bytes`);
  assert.ok(sizes.at(-1) < 30_000, 'one new frame crosses the port');
  assert.equal(initial.editor.step, 64);
  const committed = procs;
  procs = { ...procs, editor: { ...updated, stepHistory: [frame(1), { ...frame(2), stdout: 'changed' }] } };
  const preview = await client.simulate({ selectProcess: { topic: 'procs', pid: 'editor' } });
  assert.deepEqual(preview.states, { procs: { ...effects, procs: { editor: procs.editor } } });
  assert.deepEqual(preview.outcomes, outcomes);
  assert.ok(sizes.at(-1) < 30_000);
  procs = committed;
  onlyVfs = true;
  assert.deepEqual(await read(), procs);
  assert.ok(sizes.at(-1) < 1024, 'simulation did not replace the committed baseline');
  onlyVfs = false;
  reject = true;
  assert.deepEqual(await client.submit({}), { accepted: false, outcomes: [{ reason: 'denied' }] });
  assert.ok(sizes.at(-1) < 1024);
  reject = false;
  procs = { ...procs, sibling: { ...idle, permissions: { signal: 'owner' } } };
  assert.deepEqual(await read(), procs, 'same-step permission changes still cross the port');
  assert.ok(sizes.at(-1) < 1024);
  lost = true;
  procs = { different: idle };
  await assert.rejects(read(), /reply lost/);
  lost = false;
  assert.deepEqual(await read(), procs);
  await methods['sandbox.reset']();
  assert.deepEqual(await read(), procs);
  assert.deepEqual(await methods['sandbox.submit']({}), result(), 'unselected clients retain full responses');
});

test('private app submissions keep sibling writes in order and recover after an interrupted RPC', async () => {
  const started = [], release = Promise.withResolvers();
  
  let procs = {};
  const branch = {
    submit: async (/** @type {{ updates: readonly import('@chronolog/peer-session').LogTopicUpdate[] }} */ { updates: [update] }) => {
      const current = procs;
      started.push(update.topic);
      if (update.topic === 'first') await release.promise;
      if (update.topic === 'interrupt') throw Error('interrupted');
      procs = { ...current, [update.topic]: { step: 1 } };
      return { accepted: true, states: { procs: { procs } } };
    },
  };
  /** @type {import('@chronolog/peer-session').LogBranch} */
  const opened = fake(branch);
  const { methods } = localSandboxExtensions({ app: fake({ branch: async () => opened }) });
  const client = localProcessBranch({ extensions: { call: (name, [params]) => methods[name](params) } });
  const send = topic => client.submit({ updates: [/** @type {SandboxUpdate} */ ({ topic })] }); // partial: the fake branch reads the topic only
  const first = send('first'), second = send('second');
  await new Promise(resolve => setImmediate(resolve));
  release.resolve();
  assert.deepEqual(started, ['first']);
  assert.deepEqual(Object.keys((await first).states.procs.procs), ['first']);
  assert.deepEqual(Object.keys((await second).states.procs.procs), ['first', 'second']);
  const failed = send('interrupt'), third = send('third');
  await assert.rejects(failed, /interrupted/);
  assert.deepEqual(Object.keys((await third).states.procs.procs), ['first', 'second', 'third']);
});

test('window routes come from the process tree that created the child',async()=>{
  const wm=await loadWm(), topic='proc-tree/root';
  const open={id:'win-child',kind:'tui',pid:'child'};
  const create={...tx('bob','openWindow',open),updateIndex:1,updates:[
    {topic,input:{command:'fork',arguments:{pid:'root',childPid:'child'}}},
    {topic:'wm'},
  ]};
  const result=wm.reduce(null,create,ctx({topics:{[topic]:{procs:{child:{pid:'child'}}}}}));
  assert.equal(result.state.windows[open.id].procTopic,topic);
  assert.equal(wm.reduce(null,tx('bob','openWindow',{...open,procTopic:topic}),ctx()).ok,false);
  assert.equal(wm.reduce(null,create,ctx()).ok,false);
  assert.equal(wm.reduce(null,tx('bob','openWindow',open),ctx()).code,'wm:wrong_tree');
  assert.equal(wm.reduce(result.state,tx('bob','openWindow',open),ctx()).state.windows[open.id].procTopic,topic);
});

test('localProcessBranch strips AbortSignal for structured-clone RPC and aborts worker branch via sandbox.abort', async () => {
  let receivedSignal = null;
  const branch = {
    async submit(/** @type {{ signal?: AbortSignal }} */ { signal }) {
      receivedSignal = signal;
      return new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })), { once: true });
      });
    },
  };
  /** @type {import('@chronolog/peer-session').LogBranch} */
  const opened = fake(branch);
  const { methods } = localSandboxExtensions({ app: fake({ branch: async () => opened }) });
  const client = localProcessBranch({
    extensions: {
      call(name, args) {
        // Real Worker postMessage uses structuredClone; passing an AbortSignal directly throws DataCloneError.
        const cloned = structuredClone(args);
        return methods[name](cloned[0]);
      },
    },
  });
  const stop = new AbortController();
  const pending = client.submit({ updates: [{ topic: 'os/desktop', command: 'exec', input: {} }], signal: stop.signal });
  setTimeout(() => stop.abort(), 5);
  await assert.rejects(pending, (/** @type {import('./helpers/present.mjs').Thrown} */ error) => error.name === 'AbortError');
  assert.equal(present(receivedSignal).aborted, true, 'worker branch signal is aborted via sandbox.abort');
});

test('writeChunked stores large simulation snapshots in CAS with background publish and readChunks rejects missing CAS refs', async () => {
  const { writeChunked, readChunks } = await import('../../docs/tutorial/templates/desktop/shared-points.mjs');
  const casStore = new Map();
  let vfsWrites = 0;
  const submitted = [];
  const os = {
    async writeFiles() { vfsWrites += 1; },
  };
  const session = {
    genesis: { domains: [{ domain: 'os', isDefaultDomain: true, privacy: { content: 'public' } }] },
    content: {
      unpublished: 0,
      async put(bytes, opts) {
        assert.equal(opts.domain, 'os');
        assert.equal(opts.deduplicate, true);
        assert.equal(opts.publish, 'background');
        const hash = 'a'.repeat(64);
        casStore.set(hash, new Uint8Array(bytes));
        return { visibility: 'public', hash };
      },
      async get(ref) {
        return casStore.get(ref.hash) ?? null;
      },
    },
    async submit(req) {
      submitted.push(req);
      return { materialized: async () => ({ outcome: /** @type {const} */ ('accepted') }), finalized: async () => assert.fail('a point does not wait for finality') };
    },
  };
  // 100 KiB payload would previously have created 4 chunked vfs.writeFile facts.
  const payload = new Uint8Array(100 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;
  await writeChunked(({
    // writeChunked takes no filesystem: `os` is handed over only so that a write through it would be counted
    ...{ os }, session, operationId: 'sim.snap.test', blob: new Blob([payload]),
    wm: { command: 'simSnapshot', arguments: { id: 'w1', tick: 60, state: 'b'.repeat(64), point: { file: 'sim-test', size: payload.length, length: payload.length, digest: 'c'.repeat(64), gzip: false } } },
  }));
  assert.equal(vfsWrites, 0, 'CAS-backed snapshots must never write chunked VFS log facts');
  assert.equal(submitted.length, 1);
  assert.equal(submitted[0].updates.length, 1);
  assert.equal(submitted[0].updates[0].topic, 'wm');
  const storedPoint = submitted[0].updates[0].input.arguments.point;
  assert.deepEqual(storedPoint.content, { visibility: 'public', hash: 'a'.repeat(64) });
  const roundTripped = new Uint8Array(await (await readChunks(storedPoint, /** @type {PointSession} */ (fake(session)))).arrayBuffer());
  assert.deepEqual(roundTripped, payload);
  // Browser RPC session proxies omit `.genesis`: explicit visibility:'public' (and default on non-private pages) never throws CONTENT_KEY_MISSING.
  let seenVis = null;
  await writeChunked(({
    session: {
      content: { unpublished: 0, get: async () => assert.fail('a save reads nothing back'), async put(_b, /** @type {{ visibility: string }} */ opts) { seenVis = opts.visibility; return { visibility: opts.visibility, hash: 'd'.repeat(64) }; } },
      async submit() { return { materialized: async () => ({ outcome: /** @type {const} */ ('accepted') }), finalized: async () => assert.fail('a point does not wait for finality') }; },
    },
    operationId: 'sim.snap.proxy', blob: new Blob([new Uint8Array([9])]), visibility: 'public',
    wm: { command: 'saveGui', arguments: { id: 'w1', point: { file: 'sim-proxy' } } },
  }));
  assert.equal(seenVis, 'public');
  // Points without a CAS content reference are rejected outright (no legacy VFS chunk fallback).
  await assert.rejects(readChunks({ file: 'legacy', size: 4 }, /** @type {PointSession} */ (fake(session))), /missing CAS/);
});

test('the running index keeps a shared process from spawn until it ends, through its window closing', async () => {
  const wm = await loadWm();
  const trees = {};
  const c = ctx({ topics: trees });
  let state = null;
  const apply = (author, command, args, updates = null, opId = 'op') => {
    const r = wm.reduce(state, { ...tx(author, command, args, 1_000, opId), ...(updates && { updates, updateIndex: updates.length - 1 }) }, c);
    if (r.ok) state = r.state;
    return r;
  };
  // The fact that spawns a process and opens its window (submitProcessWindow): proc-tree, then wm
  const spawn = (pid, id = 'win-' + pid) => {
    trees['proc-tree/' + pid] = { procs: { [pid]: { pid, status: 'running' } } };
    return apply('bob', 'openWindow', { id, kind: 'tui', pid, appName: 'pi', title: 'Pi' }, [{ topic: 'proc-tree/' + pid }, { topic: 'wm' }], 'op-' + pid);
  };
  const running = () => wm.query(state, { query: 'wm', arguments: {} }, c).running;
  const listed = pid => running().some(e => e.pid === pid);

  assert.equal(spawn('pi-1').ok, true);
  assert.deepEqual(running(), [{ pid: 'pi-1', procTopic: 'proc-tree/pi-1', program: 'pi', appName: 'pi', kind: 'tui', title: 'Pi', startedAt: 1_000, owner: 'bob' }],
    'a spawned process is in the running index');
  // Closed without its process (someone else's window, or a denied signal): it runs on, listed
  assert.equal(apply('bob', 'closeWindow', { id: 'win-pi-1' }).ok, true);
  assert.equal(present(state).windows['win-pi-1'], undefined);
  assert.equal(listed('pi-1'), true, 'a process whose window closed stays in the index while it runs');
  // Open window: the index names its tree, no tree update needed; a tree it does not hold is refused
  assert.equal(apply('ada', 'openWindow', { id: 'win-again', kind: 'tui', pid: 'pi-1', procTopic: 'proc-tree/pi-1', title: 'Pi' }).ok, true);
  assert.equal(present(state).windows['win-again'].procTopic, 'proc-tree/pi-1');
  assert.equal(apply('ada', 'openWindow', { id: 'win-else', kind: 'tui', pid: 'pi-1', procTopic: 'proc-tree/other' }).code, 'wm:wrong_tree');
  assert.equal(apply('ada', 'closeWindow', { id: 'win-again' }).ok, true);
  // Only its tree says it ended: while it runs, processEnded is refused
  assert.equal(apply('ada', 'processEnded', { pid: 'pi-1', procTopic: 'proc-tree/pi-1' }).code, 'wm:process_running', 'processEnded is refused while the process runs');
  assert.equal(listed('pi-1'), true);
  // End: the signal, then processEnded, in one fact (Process Manager's End)
  trees['proc-tree/pi-1'].procs['pi-1'].status = 'killed';
  assert.equal(apply('ada', 'processEnded', { pid: 'pi-1', procTopic: 'proc-tree/pi-1' }).ok, true);
  assert.equal(listed('pi-1'), false, 'a killed process leaves the index');
  assert.equal(apply('ada', 'processEnded', { pid: 'pi-1', procTopic: 'proc-tree/pi-1' }).ok, true, 'a second End changes nothing');

  // The page's close of its own window and job: signal first, then closeWindow, in one fact
  assert.equal(spawn('pi-2').ok, true);
  trees['proc-tree/pi-2'].procs['pi-2'].status = 'killed';
  assert.equal(apply('bob', 'closeWindow', { id: 'win-pi-2', pid: 'pi-2' }).ok, true);
  assert.equal(listed('pi-2'), false, 'a window closed with its process takes it off the index');
  // A process that exited on its own leaves when its window does
  assert.equal(spawn('pi-3').ok, true);
  trees['proc-tree/pi-3'].procs['pi-3'].status = 'exited';
  assert.equal(apply('bob', 'closeWindow', { id: 'win-pi-3' }).ok, true);
  assert.equal(listed('pi-3'), false, 'an exited process leaves with its window');
  // A terminal's next job: the ended job leaves, the new one is listed
  assert.equal(spawn('job-1', 'term').ok, true);
  trees['proc-tree/job-1'].procs['job-1'].status = 'exited';
  assert.equal(spawn('job-2', 'term').ok, true);
  assert.deepEqual(running().map(e => e.pid), ['job-2'], 'a window that leaves an ended process takes it off the index');
});

test('full index: a spawn succeeds, the oldest windowless entry is dropped and counted, windowed entries are kept', async () => {
  const wm = await loadWm();
  const trees = {};
  const c = ctx({ admin: true, topics: trees });
  let state = null;
  let clock = 1_000;
  const reduce = (command, args, extra = {}) => {
    const r = wm.reduce(state, { ...tx('admin', command, args, clock++, 'op-' + clock), ...extra }, c);
    if (r.ok) state = r.state;
    return r;
  };
  const spawn = pid => {
    trees['proc-tree/' + pid] = { procs: { [pid]: { pid, status: 'waiting' } } };
    return reduce('openWindow', { id: 'win-' + pid, kind: 'tui', pid, appName: 'pi' }, { updates: [{ topic: 'proc-tree/' + pid }, { topic: 'wm' }], updateIndex: 1 });
  };
  const read = () => wm.query(state, { query: 'wm', arguments: {} }, c);
  const pids = () => read().running.map(e => e.pid);
  // The oldest twelve keep their windows; twenty more run on after theirs closed
  for (let i = 0; i < 12; i++) assert.equal(spawn('w' + i).ok, true);
  for (let i = 0; i < 20; i++) {
    assert.equal(spawn('p' + i).ok, true);
    assert.equal(reduce('closeWindow', { id: 'win-p' + i }).ok, true);
  }
  assert.equal(pids().length, 32);
  assert.equal(read().unlisted, 0);

  // Full: the spawn is never refused for the index
  assert.equal(spawn('p20').ok, true, 'a spawn into a full index succeeds');
  assert.equal(pids().length, 32);
  assert.ok(pids().includes('p20'));
  assert.ok(Array.from({ length: 12 }, (_, i) => 'w' + i).every(pid => pids().includes(pid)), 'every windowed entry stays in a full index');
  assert.equal(pids().includes('p0'), false, 'the oldest windowless entry, p0, is the one dropped');
  assert.ok(pids().includes('p19'));
  assert.equal(read().unlisted, 1, 'the dropped entry is counted');
  // The next oldest ended unseen: dropped without counting it
  trees['proc-tree/p1'].procs.p1.status = 'exited';
  assert.equal(spawn('p21').ok, true);
  assert.equal(pids().includes('p1'), false);
  assert.equal(read().unlisted, 1, 'an ended entry dropped is not counted');

  // Show all found p0 running: Open window names its tree, and it is listed again
  assert.equal(reduce('openWindow', { id: 'win-p0-again', kind: 'tui', pid: 'p0', procTopic: 'proc-tree/p0' }).ok, true);
  assert.ok(pids().includes('p0'));
  assert.equal(read().unlisted, 1, 'reopening a dropped process lists it again (and the full index drops the next oldest)');
  // Naming a tree never rebinds an open window, and needs the process in that tree
  assert.equal(reduce('openWindow', { id: 'win-p0-again', kind: 'tui', pid: 'p0', procTopic: 'proc-tree/p0' }).code, 'wm:wrong_tree');
  assert.equal(reduce('openWindow', { id: 'win-x', kind: 'tui', pid: 'p0', procTopic: 'proc-tree/p2' }).code, 'wm:wrong_tree');

  // Show all counted what really runs: the count goes down to it, never up, never past a newer drop
  assert.equal(reduce('recountUnlisted', { from: 0, count: 0 }).code, 'wm:unlisted_changed', 'a stale recount is refused');
  assert.equal(reduce('recountUnlisted', { from: 1, count: 5 }).ok, true);
  assert.equal(read().unlisted, 1, 'a recount never raises the count');
  assert.equal(reduce('recountUnlisted', { from: 1, count: 0 }).ok, true);
  assert.equal(read().unlisted, 0, 'once those processes end, the count is back to 0');
});

test('wm.openWindow rejects clobbering a running terminal job and prefers evicting idle windows', async () => {
  const wm = await loadWm();
  const procTopics = {
    'proc-tree/job-1': { procs: { 'job-1': { pid: 'job-1', status: 'waiting' } } },
    'proc-tree/job-2': { procs: { 'job-2': { pid: 'job-2', status: 'waiting' } } },
  };
  const c = ctx({ admin: true, topics: procTopics });
  let state = null;
  const run = (author, args, updates, at, opId) => {
    const t = { ...tx(author, 'openWindow', args, at, opId), updates, updateIndex: updates ? updates.length - 1 : 0 };
    const r = wm.reduce(state, t, c);
    if (r.ok) state = r.state;
    return r;
  };

  assert.equal(run('ada', { id: 'sh-race', title: 'Terminal', kind: 'terminal' }, null, 1, 'op-0').ok, true);
  const attach1 = run('ada', { id: 'sh-race', title: 'Terminal', kind: 'terminal', pid: 'job-1', expectedPid: null },
    [{ topic: 'proc-tree/job-1' }, { topic: 'wm' }], 2, 'op-1');
  assert.equal(attach1.ok, true);

  // A concurrent launch attempting to overwrite sh-race with job-2 while job-1 is live is refused.
  const clobber = run('bob', { id: 'sh-race', title: 'Terminal', kind: 'terminal', pid: 'job-2', expectedPid: null },
    [{ topic: 'proc-tree/job-2' }, { topic: 'wm' }], 3, 'op-2');
  assert.equal(clobber.ok, false);
  assert.equal(clobber.code, 'wm:job_already_running');

  // Even without expectedPid, overwriting an already-live terminal job is refused.
  const clobberUnchecked = run('bob', { id: 'sh-race', title: 'Terminal', kind: 'terminal', pid: 'job-2' },
    [{ topic: 'proc-tree/job-2' }, { topic: 'wm' }], 4, 'op-3');
  assert.equal(clobberUnchecked.ok, false);
  assert.equal(clobberUnchecked.code, 'wm:job_already_running');

  // Opening 16 more idle terminals evicts idle windows first and preserves sh-race with its live job.
  for (let i = 1; i <= 16; i++) {
    const r = run('ada', { id: `sh-idle-${i}`, title: `Terminal ${i}`, kind: 'terminal' }, null, 10 + i, `op-idle-${i}`);
    assert.equal(r.ok, true, `idle terminal ${i} opens`);
  }
  assert.ok(present(state).windows['sh-race'], 'live terminal sh-race must not be evicted while idle windows exist');
  assert.equal(present(state).windows['sh-race'].pid, 'job-1');

  // Once job-1 exits, a new job can attach cleanly.
  procTopics['proc-tree/job-1'].procs['job-1'].status = 'exited';
  const attachAfterExit = run('bob', { id: 'sh-race', title: 'Terminal', kind: 'terminal', pid: 'job-2', expectedPid: 'job-1' },
    [{ topic: 'proc-tree/job-2' }, { topic: 'wm' }], 40, 'op-4');
  assert.equal(attachAfterExit.ok, true);
  assert.equal(present(state).windows['sh-race'].pid, 'job-2');
});

test('wm setDesktopMeta validates customization, allows demo guests, and rejects unauthorized non-demo guests', async () => {
  const wm = await loadWm();
  const demoState = { format: 'chronolog-wm/v4', demoMode: true };
  const guestTx = (args, at = 1) => ({ ...tx('guest-1', 'setDesktopMeta', args, at, `op-${at}`), guest: { account: null } });

  // Non-demo room rejects guest customization, allows admin.
  const denied = wm.reduce(null, guestTx({ name: 'Nope' }, 1), ctx({ admin: false }));
  assert.equal(denied.ok, false);
  assert.equal(denied.code, 'wm:not_authorized');

  const adminOk = wm.reduce(null, tx('admin', 'setDesktopMeta', {
    name: 'Studio OS',
    description: 'Private studio',
    style: { wallpaper: 'dusk', accent: 'amber', theme: 'dark', chrome: 'retro' },
  }, 2, 'op-2'), ctx({ admin: true }));
  assert.equal(adminOk.ok, true);
  assert.deepEqual(wm.query(adminOk.state, null).desktopMeta, {
    name: 'Studio OS',
    description: 'Private studio',
    style: { wallpaper: 'dusk', accent: 'amber', theme: 'dark', chrome: 'retro' },
  });

  // Demo room allows guest customization and rejects invalid name/style.
  const guestOk = wm.reduce(demoState, guestTx({
    name: 'Matrix Room',
    description: 'Hacking together',
    style: { wallpaper: 'matrix', accent: 'emerald', chrome: 'crisp' },
  }, 3), ctx({ admin: false }));
  assert.equal(guestOk.ok, true);
  assert.deepEqual(wm.query(guestOk.state, null).desktopMeta, {
    name: 'Matrix Room',
    description: 'Hacking together',
    style: { wallpaper: 'matrix', accent: 'emerald', chrome: 'crisp' },
  });

  const badName = wm.reduce(demoState, guestTx({ name: '   ' }, 4), ctx({ admin: false }));
  assert.equal(badName.ok, false);
  assert.equal(badName.code, 'wm:invalid_name');

  const badStyle = wm.reduce(demoState, guestTx({ style: { chrome: 'invalid-chrome' } }, 5), ctx({ admin: false }));
  assert.equal(badStyle.ok, false);
  assert.equal(badStyle.code, 'wm:invalid_style');
});

test('localSandboxExtensions persists private customization and private VFS across reopen without touching shared state', async t => {
  const { owner, open } = await newFixture(t);
  const store = new MemoryBytesStore();
  const visitorIdentity = createLogIdentity();

  // Visit 1: anonymous read-only visitor customizes private OS & writes a private VFS file.
  const visit1 = await open(visitorIdentity, store);
  assert.equal(visit1.can('write'), false);
  const sb1 = localSandboxExtensions({ app: visit1 });
  const resMeta = await sb1.methods['sandbox.submit']({
    updates: [update('wm', 'setDesktopMeta', {
      scope: 'private',
      name: 'My Private OS',
      description: 'Saved locally in this browser',
      style: { wallpaper: 'nebula', accent: 'sky', theme: 'dark', chrome: 'glass' },
    })],
  });
  assert.equal(resMeta.accepted, true);
  const resFile = await sb1.methods['sandbox.submit']({
    updates: [update('vfs', 'writeFile', { path: '/shared/private-note.txt', text: 'persisted locally!' })],
  });
  assert.equal(resFile.accepted, true);
  assert.equal((await sb1.methods['sandbox.info']()).persisted, true);
  // What a private process stored is in the branch's own content, and read from there
  const at = /** @type {{ pageRoot: string }} */ (await sb1.methods['sandbox.query']({ topic: 'vfs', input: { query: 'stat', arguments: { path: '/shared/private-note.txt' } } }));
  const hash = at.pageRoot.slice('cas:sha256-'.length);
  assert.ok((await sb1.methods['sandbox.content']({ hash }))?.byteLength);
  assert.equal(await visit1.content.get(hash), null, 'the session itself does not have it');
  assert.equal(await sb1.methods['sandbox.content']({ hash: 'f'.repeat(64) }), null);
  await sb1.close();
  await visit1.close();

  // Shared log stays completely clean (zero private leakage).
  assert.equal((await owner.query('wm', null)).desktopMeta, undefined);
  assert.equal((await owner.query('wm', null)).privateMeta, undefined);
  assert.equal(await owner.query('vfs', { query: 'stat', arguments: { path: '/shared/private-note.txt' } }), null);

  // Visit 2 (simulated page reload against the same device store): private customization & file survive!
  const visit2 = await open(visitorIdentity, store);
  const sb2 = localSandboxExtensions({ app: visit2 });
  t.after(() => sb2.close());
  const restoredWm = await sb2.methods['sandbox.topicState']({ topic: 'wm' });
  assert.ok(restoredWm);
  assert.deepEqual(/** @type {{ privateMeta?: unknown }} */ (restoredWm).privateMeta, {
    name: 'My Private OS',
    description: 'Saved locally in this browser',
    style: { wallpaper: 'nebula', accent: 'sky', theme: 'dark', chrome: 'glass' },
  });
  const restoredStat = await sb2.methods['sandbox.query']({ topic: 'vfs', input: { query: 'stat', arguments: { path: '/shared/private-note.txt' } } });
  assert.ok(restoredStat);
  const stat = /** @type {{ kind?: string, size?: number }} */ (restoredStat);
  assert.equal(stat.kind, 'file');
  assert.equal(stat.size, 'persisted locally!'.length);
});

test('private reset opens the saved workspace once and surfaces deletion failures', async () => {
  const opened = [];
  let attempts = 0;
  const { methods } = localSandboxExtensions({ app: fake({
    async branch(options) {
      opened.push(options);
      /** @type {import('@chronolog/peer-session').LogBranch} */
      const opening = fake({ async destroy() { if (++attempts === 1) throw new Error('storage offline'); } });
      return opening;
    },
  }) });
  const reset = methods['sandbox.reset'];
  const first = reset();
  assert.equal(first, reset());
  await assert.rejects(first, /storage offline/);
  assert.deepEqual(opened, [{ domain: 'os', follow: false, persist: 'private-os' }]);
  assert.deepEqual(await reset(), { ok: true });
  assert.equal(attempts, 2);
});

test('private previews retain independent edits and skip dependents after a refusal', async () => {
  const calls = [];
  let released = false;
  const { methods } = localSandboxExtensions({ app: fake({ async branch() {
    /** @type {import('@chronolog/peer-session').LogBranch} */
    const branch = fake({ async openPreview() {
      return { async close() { released = true; }, async submit({ authorTimeMs }) {
        calls.push(authorTimeMs);
        if (authorTimeMs === 2) return { accepted: false, outcomes: [{ outcome: /** @type {const} */ ('rejected'), reason: 'denied' }] };
        return { accepted: true, outcomes: [{ outcome: /** @type {const} */ ('accepted') }], states: { procs: { procs: { p: { step: authorTimeMs } } } } };
      } };
    } });
    return branch;
  } }) });
  const result = await methods['sandbox.previewProvisional']({
    mode: 'private', pid: 'p',
    batches: [1, 2, 3, 4].map(id => ({
      batchId: String(id), authorTimeMs: id, dependsOn: id === 3 ? ['2'] : [], updates: [],
    })),
  });
  assert.equal(released, true);
  assert.deepEqual(calls, [1, 2, 4]);
  assert.deepEqual(result.batchResults.map(row => row.reason), [null, 'denied', 'proc:predecessor_refused', null]);
  assert.deepEqual(result.proc, { step: 4 });
});

test('a traced private sandbox times its branch open, each submit and simulation, with the work Chronolog did', async () => {
  const entries = [];
  let clock = 0;
  let counters = { 'cas.fault': 2, 'sha256Sync.bytes': 1000, 'cbor.decode': 7 };
  const branch = {
    submit: async () => { counters = { ...counters, 'cas.fault': 5, 'sha256Sync.bytes': 4000 }; return { accepted: true, states: {} }; },
    simulate: async () => ({ outcomes: [{ outcome: /** @type {const} */ ('accepted') }], states: {} }),
  };
  const trace = { now: () => (clock += 10), measure: (name, startedAt, detail) => entries.push({ name, ms: (clock += 10) - startedAt, detail }), counters: () => counters };
  /** @type {import('@chronolog/peer-session').LogBranch} */
  const opened = fake(branch);
  const { methods } = localSandboxExtensions({ app: fake({ branch: async () => opened }), trace });
  const exec = [{ topic: 'os/desktop', command: 'exec', input: {} }, { topic: 'proc-tree/a', input: { command: 'applyFrom' } }];
  await methods['sandbox.submit']({ updates: exec });
  await methods['sandbox.simulate']({ updates: exec.slice(0, 1) });
  assert.deepEqual(entries.map(e => e.name), ['sandbox:open', 'sandbox:submit', 'sandbox:simulate']);
  assert.deepEqual(entries[1].detail, { commands: 'os/desktop:exec proc-tree/a:applyFrom', accepted: true,
    work: { 'cas.fault': 3, 'sha256Sync.bytes': 3000 } });
  assert.deepEqual(entries[2].detail, { commands: 'os/desktop:exec', accepted: true });
  assert.ok(entries.every(e => e.ms > 0));
  branch.submit = async () => { throw Object.assign(new Error('gone'), { code: 'BRANCH_CLOSED' }); };
  await assert.rejects(methods['sandbox.submit']({ updates: exec }), /gone/);
  assert.equal(entries.at(-1).detail.error, 'BRANCH_CLOSED');
});
