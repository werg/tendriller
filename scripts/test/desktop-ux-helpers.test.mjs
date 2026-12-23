import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { iconKey, paintIcon } from '../../docs/tutorial/templates/desktop/desktop-icons.mjs';
import { captureForkSeed, publicAccessAssertions, pullPublicCasFromParent } from '../../session/log-forks.mjs';
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel';
import {
  clearSavedPrivateWindows,
  loadSavedPrivateWindows,
  parsePrivateWindows,
  privateWindowsKey,
  savePrivateWindows,
  serializePrivateWindows,
} from '../../docs/tutorial/templates/desktop/private-windows.mjs';
import { fake } from './helpers/fake.mjs';
/** @typedef {import('../../docs/tutorial/shared/helpers/local-sandbox.mjs').ProcRecord} ProcRecord a test's holds only what it reads */

function makeStubEl() {
  const attrs = new Map();
  const styles = new Map();
  const classes = new Set();
  return {
    dataset: {},
    innerHTML: '',
    classList: { add: c => classes.add(c), has: c => classes.has(c) },
    setAttribute: (k, v) => attrs.set(k, v),
    getAttribute: k => attrs.get(k),
    style: { setProperty: (k, v) => styles.set(k, v), getProperty: k => styles.get(k) },
    replaceChildren() { this.innerHTML = ''; },
  };
}

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: k => { map.delete(k); },
    size: () => map.size,
  };
}

test('desktop-icons provides dedicated glyphs for live-preview, rooms, and palette', () => {
  assert.equal(iconKey({ kind: 'live-preview' }), 'globe');
  assert.equal(iconKey({ kind: 'file-explorer' }), 'folder');
  assert.equal(iconKey({ kind: 'terminal', isLocal: true }), 'terminal');
  assert.equal(iconKey({ kind: 'terminal', isLocal: false }), 'shared');

  for (const key of ['globe', 'rooms', 'palette']) {
    const el = makeStubEl();
    paintIcon(fake(el), key, key);
    assert.equal(el.dataset.icon, key, `icon ${key} should register as first-class glyph`);
    assert.match(el.innerHTML, /<svg viewBox="0 0 24 24"><path d="[^"]+"/u, `icon ${key} renders SVG path`);
    assert.equal(el.dataset.mono, undefined, `icon ${key} should not fall back to monogram`);
  }
});

test('a window\'s own actions reach the palette while it is focused, never as another title-bar menu item', async () => {
  const { addWindowCommand, windowCommands, windowMenuItems } = await import('../../docs/tutorial/templates/desktop/window-menu.mjs');
  let playing = true;
  const off = addWindowCommand(win => win?.id !== 'game' ? null
    : playing ? { id: 'stop-playing', text: 'Stop playing', run() { playing = false; } } : { id: 'join-game', text: 'Join the game', run() {} });
  assert.deepEqual(windowCommands({ id: 'game', kind: 'gui' }).map(item => item.text), ['Stop playing']);
  assert.deepEqual(windowCommands({ id: 'notes', kind: 'gui' }), [], 'only the window it belongs to');
  assert.equal(windowMenuItems({ id: 'game', kind: 'gui' }).length, 0, 'the title-bar ⋯ menu does not grow');
  windowCommands({ id: 'game', kind: 'gui' })[0].run();
  assert.deepEqual(windowCommands({ id: 'game', kind: 'gui' }).map(item => item.text), ['Join the game'], 'read afresh each time the palette opens');
  off();
  assert.deepEqual(windowCommands({ id: 'game', kind: 'gui' }), [], 'gone once the view is');
});

test('private-windows serializes local restorable windows, drops shared/ephemeral ones, and caps count', () => {
  const wins = [
    { id: 'sh-shared', kind: 'terminal', title: 'Shared', isLocal: false },
    { id: 'local-sh-1', kind: 'terminal', title: 'Terminal', isLocal: true },
    { id: 'local-files', kind: 'file-explorer', title: 'File Explorer', isLocal: true },
    { id: 'local-preview', kind: 'live-preview', title: 'Live Preview', isLocal: true },
    { id: 'local-connect-agent', kind: 'connect-agent', title: 'Connect', isLocal: true },
    { id: 'local-app-life', kind: 'local-app', title: 'Game of Life', app: { id: 'life' }, isLocal: true },
    { id: 'local-sh-1', kind: 'terminal', title: 'Duplicate', isLocal: true },
  ];
  const serialized = serializePrivateWindows(wins, 'local-files');
  assert.deepEqual(serialized, {
    windows: [
      { id: 'local-sh-1', kind: 'terminal', title: 'Terminal' },
      { id: 'local-files', kind: 'file-explorer', title: 'File Explorer' },
      { id: 'local-preview', kind: 'live-preview', title: 'Live Preview' },
      { id: 'local-app-life', kind: 'local-app', appId: 'life', title: 'Game of Life' },
    ],
    focusedId: 'local-files',
  });

  // Cap at 6 saved windows
  const many = Array.from({ length: 10 }, (_, i) => ({ id: `local-sh-${i}`, kind: 'terminal', title: `T${i}`, isLocal: true }));
  assert.equal(serializePrivateWindows(many, 'local-sh-9').windows.length, 6);
  assert.equal(serializePrivateWindows(many, 'local-sh-9').focusedId, 'local-sh-5');
});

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

test('pullPublicCasFromParent skips shared image roots already held by target host without fetching parent', async () => {
  const heldHash = 'a'.repeat(64);
  const parentLogId = 'b'.repeat(64);
  let fetchCalls = 0;
  let holdsCalls = 0;
  
  const fakeApp = {
    logId: 'c'.repeat(64),
    session: {
      host: {
        async holdsContent(_logId, hashes) {
          holdsCalls += 1;
          return { held: hashes.filter(h => h === heldHash) };
        },
      },
    },
    cas: {
      async getTransferBody() { return null; },
    },
  };
  const out = await pullPublicCasFromParent(fake(fakeApp), {
    parentUrl: 'https://example.test/',
    parentLogId,
    roots: [heldHash],
    fetch: async () => { fetchCalls += 1; throw new Error('Should not fetch held root from parent'); },
  });
  assert.equal(holdsCalls, 1);
  assert.equal(fetchCalls, 0);
  assert.deepEqual(out, { pulledRoots: [] });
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

test('localVfsAdapter tree.list handles array readdir responses and tree.walk scopes to prefix', async () => {
  const { localVfsAdapter } = await import('../../docs/tutorial/shared/helpers/local-sandbox.mjs');
  const branch = {
    async query(_topic, req) {
      if (req.query === 'readdir') {
        return [
          { path: '/shared/app/index.html', kind: 'file', size: 262 },
          { path: '/shared/app/page.mjs', kind: 'file', size: 814 },
        ];
      }
      if (req.query === 'tree') {
        return {
          entries: [
            { path: '/', kind: 'dir', size: 0 },
            { path: '/shared/notes.txt', kind: 'file', size: 12 },
            { path: '/pkg/python', kind: 'file', size: 99 },
          ],
        };
      }
      return null;
    },
  };
  const vfs = localVfsAdapter(fake(branch), 'vfs');
  const listed = await vfs.tree('/shared/app').list();
  assert.deepEqual(listed.map(e => e.name), ['index.html', 'page.mjs']);
  assert.deepEqual(listed.map(e => e.path), ['/shared/app/index.html', '/shared/app/page.mjs']);

  const walkedShared = await vfs.tree('/shared').walk();
  assert.deepEqual(walkedShared.map(e => e.path), ['/shared/notes.txt']);
});

test('provisional-proc cooked line-mode REPL rebases mid-typing echoOnly draft when a peer commits', async () => {
  const { createProvisionalProcController } = await import('../../docs/tutorial/shared/helpers/provisional-proc.mjs');
  /** @type {ProcRecord} */
  let committed = fake({
    pid: 'py-1',
    incarnation: 1,
    step: 1,
    checkpointRoot: 'cp-1',
    stateRoot: 'st-1',
    lastInput: 'in-1',
    status: 'waiting',
    waitReason: 'stdin',
    tty: { echo: true, raw: false },
  });
  const committedCalls = [];
  const ctrl = createProvisionalProcController(fake({
    mode: 'shared',
    pid: 'py-1',
    authorId: 'peer-b',
    canWrite: () => true,
    getCommittedProc: () => committed,
    orderedInput: true,
    rebaseLineMode: () => true,
    commitUpdates: async payload => {
      committedCalls.push(payload);
      committed = { ...committed, step: committed.step + 1, checkpointRoot: `cp-${committed.step + 1}`, stateRoot: `st-${committed.step + 1}` };
      return null;
    },
    refreshCommitted: async () => committed,
    onDisplayProc: () => {},
    debounceMs: 5,
    maxWaitMs: 20,
  }));
  try {
    // Peer B starts typing a Python line (echoOnly local draft, no Enter yet)
    ctrl.enqueue({ opKind: 'stdin', data: 'pb1=100', predicted: true, deferPreview: true });
    assert.equal(ctrl.getState().staleDraft, false);
    // Peer A's line lands in the middle of Peer B typing
    committed = { ...committed, step: 2, checkpointRoot: 'cp-2', stateRoot: 'st-2', lastInput: 'in-2' };
    ctrl.onCommittedProc(committed);
    assert.equal(ctrl.getState().staleDraft, false, 'mid-typing cooked REPL draft must not lock into staleDraft');
    // Peer B finishes typing and presses Enter
    ctrl.enqueue({ opKind: 'stdin', data: '\r', barrier: true });
    await ctrl.flush();
    assert.equal(committedCalls.length, 1, 'Peer B line must commit cleanly after rebasing onto Peer A state');
    const joined = committedCalls[0].updates.map(u => u.input?.arguments?.data ?? '').join('');
    assert.equal(joined, 'pb1=100\r');
  } finally {
    ctrl.destroy();
  }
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

test('the shell keeps what a program printed when it ends, but not the screen of an editor', async () => {
  const { printedText } = await import('../../docs/tutorial/templates/desktop/shell-window.mjs');
  const ended = (/** @type {string} */ stdout) => printedText(/** @type {import('@chronolog/wasm-os/shapes').ProcRecord} */ ({ status: 'exited', stdout }));
  assert.equal(ended('total 119999995\n'), 'total 119999995');
  assert.equal(ended('\x1b[2K\r\x1b[32mdone\x1b[0m\r\n'), '\x1b[2K\r\x1b[32mdone\x1b[0m', 'a progress line and colours stay');
  for (const screen of ['\x1b[?1049hGNU nano\x1b[?1049l', '\x1b[H\x1b[2Jtop', 'a\x1b[12;4Hb']) assert.equal(ended(screen), '');
});

test('sqlite3 opens its prompt in a terminal, keeps the image\'s interactive build when installed, and answers SQL once', async () => {
  const { classifyEffectCommand } = await import('@chronolog/wasm-os/effect-jobs');
  const { sqliteOnce } = await import('../../docs/tutorial/templates/desktop/shell-window.mjs');
  const { withImageJob } = await import('../../docs/tutorial/shared/helpers/kit-content.mjs');
  const mode = line => sqliteOnce(classifyEffectCommand(line, ['sqlite3', 'nano'])).mode;
  assert.deepEqual(['sqlite3', 'sqlite3 notes.db', 'nano notes.txt'].map(mode), ['job', 'job', 'job']);
  assert.deepEqual(['sqlite3 --version', 'sqlite3 -json notes.db', 'sqlite3 /db/main.sqlite "select 1"'].map(mode), ['oneshot', 'oneshot', 'oneshot']);
  const job = `cas:sha256-${'a'.repeat(64)}`;
  const tool = { name: 'sqlite3', ref: `cas:sha256-${'b'.repeat(64)}` };
  assert.deepEqual(withImageJob(tool, { jobs: { sqlite3: job } }), { ...tool, job });
  assert.deepEqual(withImageJob(tool, { jobs: { sqlite3: { descriptor: job } } }), { ...tool, job });
  assert.deepEqual(withImageJob(tool, { jobs: { nano: job } }), tool, 'a tool the image has no interactive build of is installed as it is');
});

test('PQ keyName, size-based Open App gating, terminal job status, and decluttered Chess bundle', async () => {
  const { gunzipSync } = await import('node:zlib');
  const { keyName } = await import('../../docs/tutorial/templates/desktop/trust-ui.mjs');
  const { appManifestOf, INLINE_APP_IDS } = await import('../../docs/tutorial/templates/desktop/app-manifest.mjs');
  const { AUTO_OPEN_MAX_BYTES } = await import('../../docs/tutorial/templates/desktop/gui-catalog.mjs');
  const { describeRunningJob } = await import('../../docs/tutorial/templates/desktop/shell-window.mjs');

  // 1. ML-DSA-65 public keys (3904 hex chars) render as friendly guest names, never raw 24-char hex
  const pqKey = 'c50b166cf763ee978077be5b'.padEnd(3904, 'a');
  const label = keyName(pqKey);
  assert.doesNotMatch(label, /^c50b166c/u, 'ML-DSA-65 public key must not render as raw hex');
  assert.match(label, /^[A-Z][a-z]+ [A-Z][a-z]+ [0-9a-f]{2}$/u);
  assert.equal(keyName(pqKey, { me: pqKey }), 'you');

  // 2. Principled size-based Open App gating: <= 512 KiB puzzles auto-open, multi-MB engines keep gate
  assert.equal(appManifestOf('puzzle-blackbox')?.openGate, false);
  assert.equal(INLINE_APP_IDS.has('puzzle-blackbox'), true);
  assert.equal(appManifestOf('fifteen')?.openGate, false);
  assert.equal(appManifestOf('chess')?.openGate, true);
  assert.ok((appManifestOf('chess')?.assetBytes ?? 0) > AUTO_OPEN_MAX_BYTES);
  assert.equal(appManifestOf('freedoom')?.openGate, true);
  assert.ok((appManifestOf('freedoom')?.assetBytes ?? 0) > 10 * 1024 * 1024);

  // 3. Generalized foreground terminal job status surfaces HTTP waits and compute steps
  /** @type {ProcRecord} */
  const npmWaiting = fake({
    argv: ['npm', 'install', 'lodash'],
    status: 'waiting',
    waitReason: 'http:req1',
    owner: pqKey,
    httpRequest: { id: 'req1', url: 'https://registry.npmjs.org/lodash' },
  });
  assert.equal(
    describeRunningJob(npmWaiting, { pid: 'npm-1234', me: [pqKey] }),
    'npm · waiting for network access (registry.npmjs.org)…',
  );
  assert.match(
    describeRunningJob(npmWaiting, { pid: 'npm-1234', me: ['other-key'] }),
    /^npm · waiting for .+ to allow network access \(registry\.npmjs\.org\)…$/u,
  );
  assert.equal(
    describeRunningJob(fake({ argv: ['npm', 'install', 'lodash'], status: 'yielded', step: 4 }), { pid: 'npm-1234' }),
    'npm is running (step 4)…',
  );


  // 5. Rebuilt Chess bundle fixes [hidden] override and groups secondary controls under game-options
  const chessAsset = JSON.parse(readFileSync(new URL('../../docs/tutorial/templates/desktop-assets/chess.json', import.meta.url), 'utf8'));
  const chessHtml = gunzipSync(Buffer.from(chessAsset.data, 'base64')).toString('utf8');
  assert.match(chessHtml, /\[hidden\]\{display:none!important\}/u);
  assert.match(chessHtml, /<details class="game-options">/u);
  assert.match(chessHtml, /details\.licenses\[open\]/u);

  // 6. Stall diagnostics and friendly errors surface actionable recovery guidance
  const { diagnoseStalledJob } = await import('../../docs/tutorial/templates/desktop/shell-window.mjs');
  const { friendlyError } = await import('../../docs/tutorial/templates/desktop/friendly-failures.mjs');
  assert.equal(diagnoseStalledJob(npmWaiting, { pid: 'npm-1', elapsedMs: 5_000, me: [pqKey] }), null);
  const httpStall = diagnoseStalledJob(npmWaiting, { pid: 'npm-1', elapsedMs: 16_000, me: [pqKey] });
  assert.equal(httpStall?.action, 'retry-network');
  assert.match(httpStall?.message ?? '', /registry\.npmjs\.org.*Retry network/u);
  const yieldStall = diagnoseStalledJob(fake({ argv: ['npm', 'install', 'lodash'], status: 'yielded', step: 12 }), { pid: 'npm-1', elapsedMs: 25_000 });
  assert.equal(yieldStall?.action, 'stop');
  assert.match(yieldStall?.message ?? '', /step 12/u);
  assert.match(friendlyError('PROC_PREPARE_TIMEOUT')?.title ?? '', /timed out/iu);
  assert.match(friendlyError('fetch_response_too_large')?.title ?? '', /8 MiB/u);
});
