import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { iconKey, paintIcon } from '../../docs/tutorial/templates/desktop/desktop-icons.mjs';
import { captureForkSeed, pullPublicCasFromParent } from '../../session/log-forks.mjs';
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel';
import {
  clearSavedPrivateWindows,
  loadSavedPrivateWindows,
  parsePrivateWindows,
  privateWindowsKey,
  savePrivateWindows,
  serializePrivateWindows,
} from '../../docs/tutorial/templates/desktop/private-windows.mjs';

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
    paintIcon(el, key, key);
    assert.equal(el.dataset.icon, key, `icon ${key} should register as first-class glyph`);
    assert.match(el.innerHTML, /<svg viewBox="0 0 24 24"><path d="[^"]+"/u, `icon ${key} renders SVG path`);
    assert.equal(el.dataset.mono, undefined, `icon ${key} should not fall back to monogram`);
  }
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

test('desktop template includes customize trigger, standby quick-start card, context menu, and minimize button', () => {
  const html = readFileSync(new URL('../../docs/tutorial/templates/desktop/index.html', import.meta.url), 'utf8');
  const page = readFileSync(new URL('../../docs/tutorial/templates/desktop/page.mjs', import.meta.url), 'utf8');
  assert.match(html, /id="sb-customize"/u);
  assert.match(html, /id="desk-context-menu"/u);
  assert.match(html, /id="widget-customize"/u);
  assert.match(html, /id="widget-shared-rooms"/u);
  assert.match(html, /data-icon="rooms"/u);
  assert.match(page, /dataset\.action = 'minimize'/u);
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
  const out = await pullPublicCasFromParent(fakeApp, {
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
    ['vfs', { domain: 'os', module: `cas:sha256-${modHash}`, exportName: 'default', imports: {}, builtins: {} }],
  ]);
  const fakeApp = {
    logId: '1'.repeat(64),
    familyRootLogId: '1'.repeat(64),
    cas,
    genesis: { domains: [{ domain: 'os', isDefaultDomain: true, privacy: { content: 'public' }, topics: ['vfs'] }] },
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
  const seed = await captureForkSeed(fakeApp, { starter: 'state', parentUrl: 'https://example.test/' });
  assert.ok(Array.isArray(seed.inlineCas), 'inlineCas should be populated');
  const inlinedHashes = new Set(seed.inlineCas.map(n => n.hash));
  assert.equal(inlinedHashes.has(rootHash), true, 'derived VFS root should be inlined');
  assert.equal(inlinedHashes.has(leafHash), true, 'derived VFS leaf should be inlined');
  assert.equal(inlinedHashes.has(modHash), false, 'parent-held module should not be inlined');
  assert.deepEqual(reads, [rootHash, leafHash]);
  fakeApp.session.host.holdsContent = async () => { throw new Error('probe failed'); };
  await assert.rejects(captureForkSeed(fakeApp, { starter: 'state', parentUrl: 'https://example.test/' }), /probe failed/);
});

test('desktop-shell people count includes local tab plus remote presence pills and page.mjs help matcher skips compound commands', async () => {
  const { readFile } = await import('node:fs/promises');
  const shellSrc = await readFile(new URL('../../docs/tutorial/templates/desktop/desktop-shell.mjs', import.meta.url), 'utf8');
  assert.match(shellSrc, /String\(remote \+ 1\)/u, 'people-count must add 1 for the local participant');

  const pageSrc = await readFile(new URL('../../docs/tutorial/templates/desktop/page.mjs', import.meta.url), 'utf8');
  assert.match(pageSrc, /\/\^help\(\?:\\s\+--\?\\w\+\)\?\$\/u\.test\(cmd\)/u, 'help interceptor must only match standalone help');
  assert.match(pageSrc, /else if \(isTransitoryRoom\(\)\) void openTerminal\(\{ shared: true \}\)/u, 'transitory shared room must open clean shared terminal');

  const wsSrc = await readFile(new URL('../../docs/tutorial/templates/desktop/workspace-apps.mjs', import.meta.url), 'utf8');
  assert.match(wsSrc, /nextOpId && nextOpId !== lastVfsOpId/u, 'File Explorer must auto-refresh when vfsLastOpId changes');
});
