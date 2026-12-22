import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { sessionMeasurement, verifyOperationHistory, verifiedAuthority, nativeMeasurement, probe } from '../agent-acceptance/observer-native.mjs';
import { StarterObserver, verifyBrowserPublication, verifyPublicationLineage, browserLocalMeasurement } from '../agent-acceptance/observer.mjs';
import { loadObserverConfig, publicationAddress } from '../agent-acceptance/observer-data.mjs';
import { Evidence } from '../agent-acceptance/evidence.mjs';
import { ownedTempDir } from './helpers/temp-dir.mjs';

// The observer's native proof verifies a page log's exported history (`exportHistory`, `verifyLogHistory`):
// the agent's signed write and the sequencer's statement that settled it, against the pinned genesis.
const p = await import(process.env.AGENT_ACCEPTANCE_AUTHORITY_SOURCE ?? '@chronolog/peer-session');
const revision = { digest: 'ca'.repeat(32), view: 'local', stateRoot: 'ed'.repeat(32), historyDigest: 'fd'.repeat(32) };
const clone = value => structuredClone(value);
const notesProgram = { hash: 'n'.repeat(64), reduce: (state, _command, input) => ({ state: [...(Array.isArray(state) ? state : []), input] }) };

/** A page log with a sealed `notes` domain: the agent's device (its creator) and the browser's (a writer). */
async function pageLog() {
  const service = new p.LogService({ identity: p.createLogIdentity(), store: new p.MemoryBytesStore() });
  const agent = p.createLogIdentity(), browser = p.createLogIdentity();
  const group = 'e'.repeat(64), key = p.generateEpochKey();
  const genesis = await p.createLog(service, {
    creator: agent, creatorAccountId: 'acct:agent', domains: [{ domain: 'notes', privacy: { content: { group } }, isDefaultDomain: true, topics: ['notes'] }],
    initialGroups: [p.groupEpoch(group, key)],
  });
  const lockbox = await p.sealGroupLockbox({ logId: genesis.logId, group, epoch: 1, epochKey: key, recipientPublicKeyHex: browser.publicKeyHex, recipientWrapPublicKey: browser.wrapPublicKey });
  await p.admitPrincipal(service, genesis.logId, { admitter: agent, principalHex: browser.publicKeyHex, role: 'writer', lockboxes: [lockbox] });
  const session = await p.LogSession.open({ logId: genesis.logId, identity: agent, host: service, domains: genesis.domains, programs: [notesProgram],
    initialBindings: [{ domain: 'notes', topic: 'notes', programHash: notesProgram.hash, initialState: [] }], store: new p.MemoryBytesStore() });
  session.setGroupKey(group, 1, key);
  const write = (text, commandId) => session.authorCommand({ domain: 'notes', topic: 'notes', command: 'addNote', input: { text }, ...(commandId ? { commandId } : {}) });
  return { service, agent, browser, genesis, session, write };
}

async function fixture(t, { native = true, settle = true } = {}) {
  const directory = ownedTempDir('authored-observer-'), runDirectory = join(directory, 'run'), project = join(runDirectory, 'project');
  mkdirSync(project, { recursive: true }); t.after(() => rmSync(directory, { recursive: true, force: true }));
  const log = await pageLog(), operationId = 'original-local-operation';
  const written = await log.write('Observer marker', operationId);
  if (settle) await log.session.syncWithHost();
  const root = { publicKey: log.agent.publicKeyHex }, browserSigner = { publicKey: log.browser.publicKeyHex };
  const applicationId = log.genesis.logId, opId = written.factId;
  const state = {
    applicationId, opId, operationId, author: root.publicKey, authorTimestampMs: String(written.fact.authorTime), stored: true, pending: null,
    materialized: { opId, revision, outcome: 'accepted', rejectionCode: null, failingStatementIndex: null }, retained: [], finalized: false, excluded: false,
  };
  const rows = [{ operationId, author: root.publicKey, text: 'Observer marker' }];
  const event = { id: opId + ':0', opId, operationId, author: root.publicKey, authorTimestampMs: '123', topic: 'note', payload: { text: 'Observer marker' } };
  const stats = { releases: 0, inspections: 0 };
  const handle = {
    id: opId, operationId,
    inspect: async () => { stats.inspections++; return clone(state); },
    materialized: async options => { if (options?.signal?.aborted) throw options.signal.reason; return clone(state.materialized); },
  };
  const session = {
    applicationId,
    identity: { publicKey: root.publicKey },
    query: async () => ({ applicationId, revision, value: clone(rows) }),
    status: { connectedPeers: 1, canAuthor: true },
    can: (capability, principal) => principal === browserSigner.publicKey && ['read', 'write'].includes(capability),
    operations: { get: async id => [opId, operationId].includes(id) ? handle : null, retry: async id => { assert.equal(id, opId); return handle; } },
    exportHistory: request => log.session.exportHistory(request),
    command: async (_command, _input, options) => { assert.deepEqual(options, { operationId }); return handle; },
    readView: async () => ({ applicationId, revision, readEvents: async () => ({ revision, events: [event], hasMore: false }), release: () => { stats.releases++; } }),
  };
  const release = { entry: 'index.html', treeRoot: 'cas:sha256-' + 'ee'.repeat(32), files: [{ path: 'index.html', hash: 'ff'.repeat(32), size: 3, type: 'text/html' }] };
  const served = { version: 1, logId: null };
  const credential = { service: 'https://staging.example', agent: { id: 'ag_' + 'a'.repeat(26), name: 'fixture' }, token: 'ta_' + 'p'.repeat(32) };
  const hostHandle = { id: 'a'.repeat(12), application: { id: applicationId }, page_url: 'https://' + 'a'.repeat(12) + '.staging.example/s/' + 'a'.repeat(26) + '/' };
  const saveRecord = (name, value) => writeFileSync(join(project, name), JSON.stringify(value), { mode: 0o600 });
  saveRecord('descriptor.json', log.genesis); saveRecord('handle.json', hostHandle); saveRecord('credential.json', credential);
  saveRecord('release.json', release); saveRecord('assets.json', []);
  const config = {
    protocol: 'tendriller-starter-observer-v2', origin: 'https://staging.example', project, applicationId,
    descriptor: { file: 'descriptor.json' }, handle: { file: 'handle.json' }, credential: { file: 'credential.json' },
    ...(native ? { native: { deviceId: root.publicKey, deviceStore: 'device.sqlite' } } : {}), ownerAccountId: 'fixture-owner',
    query: { name: 'notes', sql: 'SELECT operationId, author, text FROM notes', rows: '/value', marker: '/text', author: '/author', operationId: '/operationId' },
    browser: { device: { selector: '#device', read: 'value' }, rows: '#rows li' },
    publication: { release: { file: 'release.json' }, assets: { file: 'assets.json' } },
    commands: {
      'browser-to-agent': { name: 'addNote' },
      'agent-to-browser': { name: 'addNote', input: { text: 'Observer marker' }, marker: 'Observer marker', operationId },
      'lost-command-response': { name: 'addNote', input: { text: 'Observer marker' }, marker: 'Observer marker', operationId },
    },
  };
  const configPath = join(directory, 'observer.json'), request = { project, origin: config.origin };
  const save = () => writeFileSync(configPath, JSON.stringify(config)); save();
  const loaded = loadObserverConfig(configPath, request);
  let browserLocal, browserOffline = false;
  const page = {
    url: () => hostHandle.page_url,
    evaluate: async (_fn, args) => args?.applicationId ? clone(browserLocal) : String(_fn).includes('navigator.onLine') ? browserOffline
      : { page: hostHandle.id, publication: '1', version: 1, documentPath: 'index.html' },
    locator: () => ({ count: async () => 1, inputValue: async () => browserSigner.publicKey, allInnerTexts: async () => ['Observer marker · operation ' + operationId] }),
  };
  const lifecycle = { owner: null };
  const packages = async () => ({
    session: p,
    publication: {
      publishPageRelease: async ({ files, assets, treeRoot, entry }) => {
        assert.deepEqual({ files, assets, treeRoot, entry }, { files: release.files, assets: [], treeRoot: release.treeRoot, entry: release.entry });
        return { branch: 'main', treeRoot, uploaded: 0, version: served.version, bootstrap: true };
      },
    },
    core: {
      createAgentClient: auth => {
        assert.equal(auth.token, credential.token);
        return {
          page: (id, options) => {
            assert.equal(id, hostHandle.id); assert.equal(options.applicationId, applicationId);
            return {
              request: async path => { assert.equal(path, '/log/page'); return { logId: served.logId }; },
              info: async () => ({ id: hostHandle.id, application: hostHandle.application, page_url: hostHandle.page_url, owner_account_id: lifecycle.owner,
                version: { current: served.version, latest: served.version } }),
            };
          },
        };
      },
    },
  });
  const owner = { page, actions: [] };
  const observer = new StarterObserver({ ...request, runDirectory, configPath, owner, native: async (_config, options) => sessionMeasurement(session, loaded, p, options), packages });
  const browserState = clone(state); browserState.author = browserSigner.publicKey;
  browserLocal = {
    applicationId, deviceId: browserSigner.publicKey, revision,
    rows: [{ ...rows[0], author: browserSigner.publicKey }],
    events: [{ ...event, author: browserSigner.publicKey }],
    operation: { state: browserState },
  };
  return {
    directory, project, runDirectory, config, configPath, loaded, request, save, saveRecord, session, state, handle,
    log, applicationId, root, browserSigner, release, served, lifecycle, owner,
    observer, page, stats, credential, browserLocal, setOffline: value => { browserOffline = value; },
  };
}

test('page-log genesis pins the log id; an exported write verifies against the sequencer and its author\'s write grant', async t => {
  const f = await fixture(t), authority = await verifiedAuthority(f.log.genesis, f.loaded.descriptor, p);
  assert.equal(authority.logId, f.applicationId);
  assert.deepEqual(authority.finality, { kind: 'anchors', verifier: f.log.genesis.authorityFinality ?? null });
  const other = await pageLog();
  await assert.rejects(verifiedAuthority(other.genesis, f.loaded.descriptor, p), /pinned-genesis-mismatch/);
  await assert.rejects(verifiedAuthority({ ...f.log.genesis, createdAtMs: f.log.genesis.createdAtMs + 1 }, f.loaded.descriptor, p), /genesis-record-format/);
  const history = await f.log.session.exportHistory({ factIds: [f.state.opId] });
  const proof = await verifyOperationHistory(history, authority, { opId: f.state.opId, author: f.root.publicKey }, p);
  assert.equal(proof.fact.operationId, f.state.operationId);
  assert.equal(proof.settlement.binding, 'envelope');
  assert.equal(proof.authorityTimeMs, null);
  await assert.rejects(verifyOperationHistory(history, authority, { opId: f.state.opId, author: f.browserSigner.publicKey }, p), /operation-signer/);
  // Another log's history, and a history with an entry taken out, do not verify
  const foreign = await other.session.exportHistory({ factIds: [(await other.write('elsewhere')).factId] });
  await assert.rejects(verifyOperationHistory(foreign, authority, { opId: f.state.opId, author: f.root.publicKey }, p), /operation-history-log-history-genesis/);
  const cut = clone(history); cut.runs.find(run => run.domain === 'notes').entries.pop();
  await assert.rejects(verifyOperationHistory(cut, authority, { opId: f.state.opId, author: f.root.publicKey }, p), /operation-history-log-history-fact/);
});

test('measurement uses get/inspect, coherent top-level applicationId and independent operation facts', async t => {
  const f = await fixture(t), measured = await sessionMeasurement(f.session, f.loaded, p, { operationId: f.state.operationId, author: f.root.publicKey });
  assert.equal(measured.operation.state.opId, f.state.opId);
  assert.equal(measured.operation.signatureVerified, true);
  assert.equal(measured.operation.settlement.binding, 'envelope');
  assert.match(measured.operation.proofScope, /not decrypted/);
  assert.equal(p.computeFactId(p.decodeSignedFact(Buffer.from(measured.operation.fact.record, 'hex'))), f.state.opId);
  assert.equal(measured.operation.state.stored, true);
  assert.equal(measured.operation.state.finalized, false);
  assert.deepEqual(measured.operation.state.retained, []);
  assert.equal(JSON.stringify(measured).includes('privateKey'), false);
  assert.equal(JSON.stringify(measured).includes('signingSeed'), false);
  f.session.query = async () => ({ applicationId: '00'.repeat(32), revision, value: [] });
  await assert.rejects(sessionMeasurement(f.session, f.loaded, p), /query-application/);
});

test('read-only facade without exportHistory precisely blocks crypto evidence, not ordinary coherent reads', async t => {
  const f = await fixture(t); delete f.session.exportHistory;
  const read = await sessionMeasurement(f.session, f.loaded, p); assert.equal(read.rows.length, 1);
  await assert.rejects(sessionMeasurement(f.session, f.loaded, p, { operationId: f.state.operationId, author: f.root.publicKey }), /operation-history-unsupported/);
  assert.equal(f.stats.inspections, 1);
});

test('coherent event evidence binds stable proposal, author and operation, releases pinned view on error', async t => {
  const f = await fixture(t); f.loaded.query.operationId = null;
  const measured = await sessionMeasurement(f.session, f.loaded, p, { operationId: f.state.opId, author: f.root.publicKey });
  assert.equal(measured.events[0].opId, f.state.opId); assert.equal(f.stats.releases, 1);
  f.session.readView = /** @type {any} */ (async () => ({ applicationId: f.state.applicationId, revision: { ...revision, digest: 'changed' }, release: () => { f.stats.releases++; } }));
  await assert.rejects(sessionMeasurement(f.session, f.loaded, p, { operationId: f.state.operationId, author: f.root.publicKey }), /coherent-query-event-view/);
  assert.equal(f.stats.releases, 2);
});

test('round trip requires a verified signed operation fact and coherent domain row, not applied/status labels', async t => {
  const f = await fixture(t), evidence = new Evidence(f.runDirectory, {});
  const passed = await f.observer.observe({ check: 'agent-to-browser' });
  assert.equal(passed.status, 'passed', JSON.stringify(passed)); evidence.observation(passed, 'unit-observer');
  assert.equal(passed.evidence.opId, f.state.opId);
  f.page.locator = () => ({ count: async () => 1, inputValue: async () => f.browserSigner.publicKey, allInnerTexts: async () => ['Observer marker unrelated'] });
  const wrong = await f.observer.observe({ check: 'agent-to-browser' }); assert.equal(wrong.status, 'failed'); assert.deepEqual(wrong.evidence.mismatches, ['browser-operation-row']);
  evidence.finish(); assert.equal(evidence.data.outcome, 'blocked'); assert(!readFileSync(join(f.runDirectory, 'report.json'), 'utf8').includes(f.credential.token));
});

test('lost response checkpoint preserves proposal, timestamp and exact signed-fact witness on retry', async t => {
  const f = await fixture(t), measured = await sessionMeasurement(f.session, f.loaded, p, { operationId: f.state.operationId, author: f.root.publicKey });
  const actions = [];
  /** @type {any} */ (f.observer).native = async (_config, options) => { actions.push(options); return { ...clone(measured), waiterInterrupted: options.action === 'submit-lost' }; };
  assert.equal((await f.observer.observe({ check: 'lost-command-response', options: { action: 'retry' } })).status, 'blocked');
  assert.equal((await f.observer.observe({ check: 'lost-command-response', options: { action: 'submit-lost' } })).status, 'blocked');
  const passed = await f.observer.observe({ check: 'lost-command-response', options: { action: 'retry' } });
  assert.equal(passed.status, 'passed', JSON.stringify(passed));
  assert.equal(passed.evidence.opId, passed.evidence.retryOpId); assert.equal(passed.evidence.proofHash, passed.evidence.retryProofHash);
  assert.equal(actions.at(-1).expectedOpId, f.state.opId);
  new Evidence(f.directory, {}).observation(passed, 'unit-observer');
  /** @type {any} */ (f.observer).native = async () => ({ ...clone(measured), operation: { ...clone(measured.operation), proofHash: '00'.repeat(32) } });
  assert.equal((await f.observer.observe({ check: 'lost-command-response', options: { action: 'retry' } })).status, 'failed');
});

test('preclaim publication needs no data root/native/descriptor; the claim keeps the served version', async t => {
  const f = await fixture(t, { native: false }); delete f.config.descriptor; f.save();
  const result = await f.observer.observe({ check: 'preclaim-publication' });
  assert.equal(result.status, 'passed', JSON.stringify(result)); assert.equal(result.evidence.version, 1);
  assert.equal(result.evidence.treeRoot, f.release.treeRoot);
  new Evidence(f.directory, {}).observation(result, 'unit-observer');
  assert.equal((await f.observer.observe({ check: 'authority' })).status, 'blocked');
  f.lifecycle.owner = 'foreign-owner';
  assert.equal((await f.observer.observe({ check: 'publication', options: { phase: 'claim-boundary' } })).status, 'failed');
  f.lifecycle.owner = 'fixture-owner'; f.served.logId = f.applicationId;
  assert.equal((await f.observer.observe({ check: 'publication', options: { phase: 'claim-boundary' } })).status, 'passed');
  assert.equal((await f.observer.observe({ check: 'agent-to-browser' })).evidence.missing[0], 'optional-native-observer-not-configured');
});

test('a page log that is not the pinned genesis fails the authority check', async t => {
  const f = await fixture(t, { native: false });
  f.served.logId = f.applicationId;
  assert.equal((await f.observer.observe({ check: 'authority' })).status, 'passed');
  f.served.logId = '00'.repeat(32);
  assert.equal((await f.observer.observe({ check: 'authority' })).status, 'failed');
});

test('publishing the saved release again keeps its served version, not a new one', async t => {
  const f = await fixture(t, { native: false });
  assert.equal((await f.observer.observe({ check: 'lost-publication-response' })).status, 'blocked');
  assert.equal((await f.observer.observe({ check: 'lost-publication-response', options: { action: 'drop' } })).status, 'blocked');
  const passed = await f.observer.observe({ check: 'lost-publication-response' });
  assert.equal(passed.status, 'passed', JSON.stringify(passed)); assert.equal(passed.evidence.receiptCount, 1);
  assert.equal(passed.evidence.releaseHash, passed.evidence.retryReleaseHash);
  assert.equal(passed.evidence.version, passed.evidence.retryVersion);
  new Evidence(f.directory, {}).observation(passed, 'unit-observer');
  f.served.version = 2; assert.equal((await f.observer.observe({ check: 'lost-publication-response' })).status, 'failed');
});

test('served versions only move forward from the claimed one', () => {
  const claimed = { version: 2, treeRoot: 'cas:sha256-' + 'aa'.repeat(32) };
  assert.deepEqual(verifyPublicationLineage({ version: 3, treeRoot: 'cas:sha256-' + 'bb'.repeat(32) }, claimed).currentVersion, 3);
  assert.equal(verifyPublicationLineage(claimed, claimed).currentVersion, 2);
  assert.throws(() => verifyPublicationLineage({ version: 1 }, claimed), /publication-version-regressed/);
  assert.throws(() => verifyPublicationLineage({ version: null }, claimed), /publication-version-format/);
});

test('native-optional browser reload checks same local identity/proposal and actual reload action', async t => {
  const f = await fixture(t, { native: false }), options = { operationId: f.state.operationId, author: f.browserSigner.publicKey, marker: 'Observer marker' };
  const measured = await browserLocalMeasurement(f.owner, f.loaded, options); assert.equal(measured.local.operation.state.stored, true);
  assert.equal((await f.observer.observe({ check: 'browser-reload', options: { ...options, phase: 'before' } })).status, 'blocked');
  assert.equal((await f.observer.observe({ check: 'browser-reload', options })).evidence.missing[0], 'browser-reload-not-observed');
  f.owner.actions.push({ action: 'reload' });
  const passed = await f.observer.observe({ check: 'browser-reload', options });
  assert.equal(passed.status, 'passed', JSON.stringify(passed)); assert.equal(passed.evidence.nativeRequired, false);
  new Evidence(f.directory, {}).observation(passed, 'unit-observer');
});

test('offline browser authoring needs a new stored/materialized proposal and does not claim convergence/finality', async t => {
  const f = await fixture(t, { native: false }), options = { operationId: f.state.operationId, author: f.browserSigner.publicKey, marker: 'Observer marker' };
  f.browserLocal.events = [];
  assert.equal((await f.observer.observe({ check: 'unavailable-peer', options: { phase: 'before' } })).status, 'blocked');
  f.browserLocal.events = [{ opId: f.state.opId }]; f.setOffline(true);
  assert.equal((await f.observer.observe({ check: 'unavailable-peer', options: { ...options, phase: 'offline' } })).status, 'blocked');
  const passed = await f.observer.observe({ check: 'unavailable-peer', options });
  assert.equal(passed.status, 'passed', JSON.stringify(passed)); assert.match(passed.evidence.convergence, /Not established/);
  assert.equal(passed.evidence.browserNetworkOffline, true); assert.equal(passed.evidence.localDurable, true);
  new Evidence(f.directory, {}).observation(passed, 'unit-observer');
});

test('private config pins run/project/origin and rejects old-profile config, signer substitution and module escapes', async t => {
  const f = await fixture(t);
  assert.throws(() => loadObserverConfig(f.configPath, { ...f.request, origin: 'https://other.example' }), /observer-origin/);
  f.config.protocol = 'tendriller-starter-observer-v1'; f.save(); assert.throws(() => loadObserverConfig(f.configPath, f.request), /observer-config-version/);
  f.config.protocol = 'tendriller-starter-observer-v2'; f.save();
  for (const key of ['module', 'export', 'profile']) {
    f.config.native[key] = 'escape.mjs'; f.save();
    assert.throws(() => loadObserverConfig(f.configPath, f.request), /native-workspace-attachment-required/);
    delete f.config.native[key]; f.save();
  }
  delete f.config.credential; f.save();
  assert.throws(() => loadObserverConfig(f.configPath, f.request), /agent-credential/);
  f.config.credential = { file: 'credential.json' }; writeFileSync(join(f.project, 'handle.json'), JSON.stringify({ ...JSON.parse(readFileSync(join(f.project, 'handle.json'), 'utf8')), token: 'ta_' + 'p'.repeat(32) })); f.save();
  assert.throws(() => loadObserverConfig(f.configPath, f.request), /page-record-must-not-hold-agent-credential/);
  await assert.rejects(nativeMeasurement({}), /optional-native-observer-not-configured/);
});

test('publication selection binds immutable URL ordinal, runtime identity and a published HTML path', async t => {
  const f = await fixture(t), pageUrl = f.loaded.handle.page_url;
  assert.deepEqual(publicationAddress(pageUrl, pageUrl), { version: null, documentPath: null });
  assert.deepEqual(publicationAddress(pageUrl + '_publications/2/nested/index.html', pageUrl), { version: 2, documentPath: 'nested/index.html' });
  for (const url of [pageUrl + '?other=1', pageUrl + '_publications/0/index.html', pageUrl + '_publications/2/%2e%2e/index.html', 'https://foreign.example/']) assert.throws(() => publicationAddress(url, pageUrl));
  const receipt = { version: 1, ...f.release };
  verifyBrowserPublication({ runtime: { version: 1, publication: '1', documentPath: 'index.html' } }, receipt);
  assert.throws(() => verifyBrowserPublication({ runtime: { version: 2, publication: '2', documentPath: 'index.html' } }, receipt), /selected-version/);
  assert.throws(() => verifyBrowserPublication({ runtime: { version: 1, publication: '1', documentPath: 'unsigned.html' } }, receipt), /unpublished-document/);
});

test('probe only attaches/detaches; current retry uses the original proposal handle and never resubmits', async t => {
  const f = await fixture(t); let detached = 0, submitted = 0;
  const command = f.session.command;
  f.session.command = (...args) => { submitted++; return command(...args); };
  const attachments = [];
  const dependencies = {
    packages: async () => ({ session: p }),
    workspaceTools: async () => ({
      openWorkspace: async ({ root }) => ({ root }),
      attachPage: async (workspace, page, { signal }) => {
        attachments.push([workspace.root, page]); assert(signal instanceof AbortSignal);
        return { session: f.session, detach: async () => { detached++; } };
      },
    }),
  };
  const options = { operationId: f.state.operationId, command: 'addNote', input: { text: 'Observer marker' } };
  const lost = await probe(f.loaded, { ...options, action: 'submit-lost' }, dependencies);
  assert.equal(lost.waiterInterrupted, true); assert.equal(submitted, 1); assert.equal(detached, 1);
  const retried = await probe(f.loaded, { ...options, action: 'retry', author: f.root.publicKey,
    expectedOpId: f.state.opId, expectedProofHash: lost.operation.proofHash }, dependencies);
  assert.equal(retried.operation.state.opId, lost.operation.state.opId);
  assert.equal(retried.operation.state.authorTimestampMs, lost.operation.state.authorTimestampMs);
  assert.equal(retried.operation.proofHash, lost.operation.proofHash); assert.equal(submitted, 1); assert.equal(detached, 2);
  delete f.session.exportHistory;
  await assert.rejects(probe(f.loaded, { ...options, action: 'submit' }, dependencies), /operation-history-unsupported/);
  assert.equal(submitted, 1); assert.equal(detached, 3);
  assert.deepEqual([...new Set(attachments.map(entry => entry.join('|')))], [f.project + '|' + f.loaded.handle.id], 'only the workspace page attachment is used');
});

test('the proof hash is the signed fact: unchanged once the service settles the write, and a substituted fact is no proof', async t => {
  const f = await fixture(t, { settle: false }), options = { operationId: f.state.operationId, author: f.root.publicKey };
  const before = await sessionMeasurement(f.session, f.loaded, p, options);
  assert.equal(before.operation.settlement, null);
  await f.log.session.syncWithHost();
  const measured = await sessionMeasurement(f.session, f.loaded, p, options);
  assert.equal(measured.operation.proofHash, before.operation.proofHash);
  assert.equal(measured.operation.state.opId, before.operation.state.opId);
  assert.equal(measured.operation.settlement.binding, 'envelope');
  const other = await f.log.write('Another marker');
  f.session.exportHistory = () => f.log.session.exportHistory({ factIds: [other.factId] });
  await assert.rejects(sessionMeasurement(f.session, f.loaded, p, options), /signed-operation-fact/);
});

test('the log\'s signed entry, not a peer retention record, makes the write durable, independently of finality', async t => {
  const f = await fixture(t), options = { operationId: f.state.operationId, author: f.root.publicKey };
  const measured = await sessionMeasurement(f.session, f.loaded, p, options);
  assert.equal(measured.operation.state.finalized, false); assert.deepEqual(measured.operation.state.retained, []);
  assert.equal(measured.operation.settlement.domain, 'notes'); assert.match(measured.operation.settlement.entryId, /^[0-9a-f]{64}$/u);
  const forge = change => { f.session.exportHistory = async request => { const history = await f.log.session.exportHistory(request); change(history); return history; }; };
  // The entry the log holds is signed by its author: a changed signature is no entry of this log
  forge(history => { history.runs.find(run => run.domain === 'notes').entries[0].encryptedEnvelope.authorSignature[3] ^= 1; });
  await assert.rejects(sessionMeasurement(f.session, f.loaded, p, options), /operation-history-log-history-entries/);
  forge(history => { history.facts[0].settled = { ...history.facts[0].settled, entryId: '0'.repeat(64) }; });
  await assert.rejects(sessionMeasurement(f.session, f.loaded, p, options), /operation-history-log-history-fact/);
});

test('browser callback actually consumes the installed backend and releases one coherent read view', async t => {
  const f = await fixture(t, { native: false }), options = { operationId: f.state.operationId, author: f.browserSigner.publicKey, marker: 'Observer marker' };
  const evaluate = f.page.evaluate; let releases = 0;
  const backend = {
    applicationId: f.state.applicationId, identity: { publicKey: f.browserSigner.publicKey },
    operations: { get: async id => { assert.equal(id, f.state.operationId); return { inspect: async () => clone(f.browserLocal.operation.state) }; } },
    readView: async () => ({
      applicationId: f.state.applicationId, revision,
      query: async (sql, parameters) => {
        assert.equal(sql, f.loaded.query.sql); assert.deepEqual(parameters, []);
        return { columns: [{ name: 'operationId' }, { name: 'author' }, { name: 'text' }], rows: [[f.state.operationId, f.browserSigner.publicKey, 'Observer marker']] };
      },
      readEvents: async () => ({ revision, events: f.browserLocal.events, hasMore: false }),
      release: async () => { releases++; },
    }),
  };
  f.page.evaluate = async (fn, args) => {
    if (!args?.applicationId) return evaluate(fn, args);
    const previous = globalThis.window;
    globalThis.window = /** @type {any} */ ({ tendril: { application: { available: true, backend } } });
    try { return await fn(args); } finally { if (previous === undefined) delete globalThis.window; else globalThis.window = previous; }
  };
  const measured = await browserLocalMeasurement(f.owner, f.loaded, options);
  assert.equal(measured.local.rows[0].text, 'Observer marker'); assert.equal(releases, 1);
  backend.applicationId = '00'.repeat(32);
  await assert.rejects(browserLocalMeasurement(f.owner, f.loaded, options), /browser-backend-application/);
});
