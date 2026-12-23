import assert from 'node:assert/strict';
import test from 'node:test';
import { captureForkSeed, publicAccessAssertions } from '../../session/log-forks.mjs';
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel';
import {
  clearSavedPrivateWindows,
  loadSavedPrivateWindows,
  parsePrivateWindows,
  privateWindowsKey,
  savePrivateWindows,
} from '../../docs/tutorial/templates/desktop/private-windows.mjs';
import { fake } from './helpers/fake.mjs';

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: k => { map.delete(k); },
    size: () => map.size,
  };
}

test('private-windows rejects malformed JSON, invalid appIds, and disallowed kinds', () => {
  assert.deepEqual(parsePrivateWindows('{not-json'), { windows: [], focusedId: null });
  const bad = JSON.stringify({
    windows: [
      { id: 'ok-term', kind: 'terminal', title: 'Shell' },
      { id: 'bad-app', kind: 'local-app', appId: '../escape', title: 'Nope' },
      { id: 'bad-kind', kind: 'connect-agent', title: 'No' },
      { id: 'x'.repeat(80), kind: 'terminal', title: 'TooLong' },
    ],
    focusedId: 'bad-app',
  });
  assert.deepEqual(parsePrivateWindows(bad), {
    windows: [{ id: 'ok-term', kind: 'terminal', title: 'Shell' }],
    focusedId: 'ok-term',
  });
});

test('private-windows storage round-trip and clear remove empty keys cleanly', () => {
  const storage = makeMemoryStorage();
  const path = '/demo/';
  assert.equal(privateWindowsKey(path), 'chronolog.desktop.privateWindows:/demo/');

  savePrivateWindows([
    { id: 'local-sh-a', kind: 'terminal', title: 'Terminal', isLocal: true },
    { id: 'local-files', kind: 'file-explorer', title: 'File Explorer', isLocal: true },
  ], 'local-files', storage, path);
  assert.equal(storage.size(), 1);
  assert.deepEqual(loadSavedPrivateWindows(storage, path), {
    windows: [
      { id: 'local-sh-a', kind: 'terminal', title: 'Terminal' },
      { id: 'local-files', kind: 'file-explorer', title: 'File Explorer' },
    ],
    focusedId: 'local-files',
  });

  // Saving empty list removes the key rather than leaving stale JSON
  savePrivateWindows([], null, storage, path);
  assert.equal(storage.size(), 0);

  savePrivateWindows([{ id: 'local-sh-a', kind: 'terminal', title: 'Terminal', isLocal: true }], 'local-sh-a', storage, path);
  clearSavedPrivateWindows(storage, path);
  assert.equal(storage.size(), 0);
});

test('captureForkSeed inlines local-only derived public CAS nodes not yet held by parent host', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const leafHash = await cas.put(new TextEncoder().encode('hello vfs leaf'), [], 'public');
  const rootHash = await cas.put(new TextEncoder().encode('prolly root'), [leafHash], 'public');
  const modHash = await cas.put(new TextEncoder().encode('export default { reduce: s => ({ ok: true, state: s }) }'), [], 'public');
  const bindings = new Map([
    ['vfs', /** @type {import('@chronolog/peer-session').BindRegister} */ (fake({ domain: 'os', module: `cas:sha256-${modHash}`, exportName: 'default', imports: {}, builtins: {} }))],
  ]);
  
  const fakeApp = {
    logId: '1'.repeat(64),
    familyRootLogId: '1'.repeat(64),
    cas,
    genesis: { domains: [{ domain: 'os', isDefaultDomain: true, privacy: { content: /** @type {const} */ ('public') }, topics: ['vfs'] }] },
    groupOfTopic: () => null,
    holdsGroup: () => true,
    topic: t => (t === 'vfs' ? { format: 'chronolog-vfs/v2', treeRoot: `cas:sha256-${rootHash}` } : null),
    session: {
      authority: { latest: () => ({ registers: { bindings } }) },
      finality: () => ({ finalThroughMs: null }),
      host: {
        // Parent host holds the module reducer, but does NOT yet hold the locally folded VFS Prolly tree.
        holdsContent: async (_id, hashes) => ({ held: hashes.filter(h => h === modHash) }),
      },
    },
  };
  const reads = [];
  const transfer = cas.getTransferBodies.bind(cas);
  cas.getTransferBodies = (hashes, ...args) => {
    reads.push(...hashes);
    return transfer(hashes, ...args);
  };
  const seed = (await captureForkSeed(fake(fakeApp), { starter: 'state', parentUrl: 'https://example.test/' }));
  assert.ok(Array.isArray(seed.inlineCas), 'inlineCas should be populated');
  const inlinedHashes = new Set(seed.inlineCas.map(n => n.hash));
  assert.equal(inlinedHashes.has(rootHash), true, 'derived VFS root should be inlined');
  assert.equal(inlinedHashes.has(leafHash), true, 'derived VFS leaf should be inlined');
  assert.equal(inlinedHashes.has(modHash), false, 'parent-held module should not be inlined');
  assert.deepEqual(reads, [rootHash, leafHash]);
  fakeApp.session.host.holdsContent = async () => { throw new Error('probe failed'); };
  await assert.rejects(captureForkSeed(fake(fakeApp), { starter: 'state', parentUrl: 'https://example.test/' }), /probe failed/);
});

test('captureForkSeed preserves prefix-bound proc-tree/tpl-* warm templates and skips ad-hoc proc-tree/* when cleanWindows=true', async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const modHash = await cas.put(new TextEncoder().encode('export default { reduce: s => ({ ok: true, state: s }) }'), [], 'public');
  const ckptHash = await cas.put(new TextEncoder().encode('warm-python-ckpt'), [], 'public');
  const bindings = new Map([
    ['wm', /** @type {import('@chronolog/peer-session').BindRegister} */ (fake({ domain: 'os', module: `cas:sha256-${modHash}`, exportName: 'default', imports: {}, builtins: {} }))],
    ['proc-tree', /** @type {import('@chronolog/peer-session').BindRegister} */ (fake({ domain: 'os', module: `cas:sha256-${modHash}`, exportName: 'default', imports: {}, builtins: {} }))],
  ]);
  const engineTopics = ['wm', 'proc-tree/tpl-python-repl-1234567890ab', 'proc-tree/user-shell-99'];
  const states = {
    wm: { windows: { w1: { id: 'w1' } }, nextOrder: 2 },
    'proc-tree/tpl-python-repl-1234567890ab': {
      procs: { 'tpl-python-repl-1234567890ab': { pid: 'tpl-python-repl-1234567890ab', step: 1, checkpointRoot: `cas:sha256-${ckptHash}`, stdout: '>>> ' } },
    },
    'proc-tree/user-shell-99': { procs: { 'user-shell-99': { pid: 'user-shell-99', step: 3 } } },
  };
  const hydrated = new Set();
  
  const fakeApp = {
    logId: '2'.repeat(64),
    familyRootLogId: '2'.repeat(64),
    cas,
    genesis: { domains: [{ domain: 'os', isDefaultDomain: true, privacy: { content: /** @type {const} */ ('public') }, topics: ['wm', 'proc-tree'] }] },
    groupOfTopic: () => null,
    holdsGroup: () => true,
    topic: t => {
      if (t === 'proc-tree/tpl-python-repl-1234567890ab' && !hydrated.has(t)) throw new Error('TOPIC_NOT_RESIDENT:test');
      return states[t];
    },
    session: {
      authority: { latest: () => ({ registers: { bindings } }) },
      finality: () => ({ finalThroughMs: null }),
      getEngine: d => (d === 'os' ? {
        topics: new Set(engineTopics),
        hydrateTopics: async list => { for (const t of list) hydrated.add(t); },
      } : null),
      host: { holdsContent: async (_id, hashes) => ({ held: hashes }) },
    },
  };
  const seed = (await captureForkSeed(fake(fakeApp), { starter: 'state', parentUrl: 'https://example.test/', cleanWindows: true, publicWrite: true }));
  assert.ok(seed.seeds['proc-tree/tpl-python-repl-1234567890ab'], 'warm template subtopic must be captured');
  assert.ok(seed.publicBindings['proc-tree/tpl-python-repl-1234567890ab'], 'warm template subtopic must inherit prefix binding');
  assert.equal(seed.seeds['proc-tree/user-shell-99'], undefined, 'ad-hoc user proc-tree topic must be skipped under cleanWindows');
  assert.ok(seed.publicCasRoots.includes(ckptHash), 'warm template checkpointRoot must be included in publicCasRoots');

  const genesisAssertions = publicAccessAssertions({
    openRead: true,
    anyoneWrites: true,
    domains: fakeApp.genesis.domains,
    includeDeciderGrant: false,
  });
  assert.deepEqual(
    genesisAssertions.map((/** @type {{ relation: string, role?: string, name?: string, target?: string }} */ a) => `${a.relation}:${a.role ?? a.name}:${a.target ?? ''}`),
    ['grant:reader:page', 'role:decider:', 'grant:writer:domain:os'],
  );
  const followUpAssertions = publicAccessAssertions({
    openRead: true,
    anyoneWrites: true,
    domains: fakeApp.genesis.domains,
    existingRoles: [{ name: 'decider' }],
    existingGrants: [
      { subject: '@anyone', role: 'reader', target: 'page' },
      { subject: '@anyone', role: 'writer', target: 'domain:os' },
    ],
  });
  assert.deepEqual(
    followUpAssertions.map((/** @type {{ relation: string, role?: string, name?: string, target?: string }} */ a) => `${a.relation}:${a.role ?? a.name}:${a.target ?? ''}`),
    ['grant:decider:page'],
  );
});

test('a stalled terminal job offers the way out: retry the network wait, or stop the program', async () => {
  const { diagnoseStalledJob } = await import('../../docs/tutorial/templates/desktop/shell-window.mjs');
  /** @type {Parameters<typeof diagnoseStalledJob>[0]} */
  const waiting = fake({ argv: ['npm', 'install'], status: 'waiting', waitReason: 'http:r', owner: 'me', httpRequest: { id: 'r', url: 'https://registry.npmjs.org/x' } });
  assert.equal(diagnoseStalledJob(waiting, { pid: 'npm-1', elapsedMs: 5_000, me: ['me'] }), null);
  assert.equal(diagnoseStalledJob(waiting, { pid: 'npm-1', elapsedMs: 16_000, me: ['me'] })?.action, 'retry-network');
  assert.equal(diagnoseStalledJob(fake({ argv: ['npm'], status: 'yielded', step: 12 }), { pid: 'npm-1', elapsedMs: 25_000 })?.action, 'stop');
});

test('the shell keeps what a program printed when it ends, but not the screen of an editor', async () => {
  const { printedText } = await import('../../docs/tutorial/templates/desktop/shell-window.mjs');
  const ended = (/** @type {string} */ stdout) => printedText(/** @type {import('@chronolog/wasm-os/shapes').ProcRecord} */ ({ status: 'exited', stdout }));
  assert.equal(ended('total 119999995\n'), 'total 119999995');
  assert.equal(ended('\x1b[2K\r\x1b[32mdone\x1b[0m\r\n'), '\x1b[2K\r\x1b[32mdone\x1b[0m', 'a progress line and colours stay');
  for (const screen of ['\x1b[?1049hGNU nano\x1b[?1049l', '\x1b[H\x1b[2Jtop', 'a\x1b[12;4Hb']) assert.equal(ended(screen), '');
});
