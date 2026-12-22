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

/** @returns {any} */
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

test('a window\'s own actions reach the palette while it is focused, never as another title-bar menu item', async () => {
  const { addWindowCommand, windowCommands, windowMenuItems } = await import('../../docs/tutorial/templates/desktop/window-menu.mjs');
  let playing = true;
  const off = addWindowCommand(win => win?.id !== 'game' ? null
    : playing ? { id: 'stop-playing', text: 'Stop playing', run() { playing = false; } } : { id: 'join-game', text: 'Join the game', run() {} });
  assert.deepEqual(windowCommands({ id: 'game' }).map(item => item.text), ['Stop playing']);
  assert.deepEqual(windowCommands({ id: 'notes' }), [], 'only the window it belongs to');
  assert.equal(windowMenuItems({ id: 'game' }).length, 0, 'the title-bar ⋯ menu does not grow');
  windowCommands({ id: 'game' })[0].run();
  assert.deepEqual(windowCommands({ id: 'game' }).map(item => item.text), ['Join the game'], 'read afresh each time the palette opens');
  off();
  assert.deepEqual(windowCommands({ id: 'game' }), [], 'gone once the view is');
  const page = readFileSync(new URL('../../docs/tutorial/templates/desktop/page.mjs', import.meta.url), 'utf8');
  assert.match(page, /windowCommands\(focusedWin\)/u, 'the palette lists the focused window\'s actions');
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
  // Customize lives in the one settings popover: the desktop name and the gear open it (no separate palette button)
  assert.doesNotMatch(html, /id="sb-customize"/u);
  assert.match(html, /id="sb-desktop-name"/u);
  assert.match(html, /id="sb-settings" popovertarget="settings-pop"/u);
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
  /** @type {any} */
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
  /** @type {any} */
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
  const seed = /** @type {any} */ (await captureForkSeed(fakeApp, { starter: 'state', parentUrl: 'https://example.test/' }));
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
  const shellWinSrc = await readFile(new URL('../../docs/tutorial/templates/desktop/shell-window.mjs', import.meta.url), 'utf8');
  assert.match(shellWinSrc, /\/\^help\(\?:\\s\+--\?\\w\+\)\?\$\/u\.test\(cmd\)/u, 'help interceptor must only match standalone help');
  assert.match(pageSrc, /else if \(isTransitoryRoom\(\)\) void openTerminal\(\{ shared: true \}\)/u, 'transitory shared room must open clean shared terminal');

  const wsSrc = await readFile(new URL('../../docs/tutorial/templates/desktop/workspace-apps.mjs', import.meta.url), 'utf8');
  assert.match(wsSrc, /nextOpId && nextOpId !== lastVfsOpId/u, 'File Explorer must auto-refresh when vfsLastOpId changes');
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
  const vfs = localVfsAdapter(branch, 'vfs');
  const listed = await vfs.tree('/shared/app').list();
  assert.deepEqual(listed.map(e => e.name), ['index.html', 'page.mjs']);
  assert.deepEqual(listed.map(e => e.path), ['/shared/app/index.html', '/shared/app/page.mjs']);

  const walkedShared = await vfs.tree('/shared').walk();
  assert.deepEqual(walkedShared.map(e => e.path), ['/shared/notes.txt']);
});

test('desktop UX polish regressions: minimize glyph, topbar pill specificity, mobile widget hide, pluralization', () => {
  const html = readFileSync(new URL('../../docs/tutorial/templates/desktop/index.html', import.meta.url), 'utf8');
  const ttSrc = readFileSync(new URL('../../docs/tutorial/templates/desktop/time-travel.mjs', import.meta.url), 'utf8');

  assert.match(html, /id="welcome-minimize"[^>]*data-ctl="minimize"/u, 'welcome minimize uses data-ctl=minimize SVG glyph');
  assert.match(html, /\.wm-ctl\[data-ctl=minimize\]\s*\{[^}]*--glyph:/u, 'minimize glyph rule is defined');
  assert.match(html, /#topbar \.sb-chip, #topbar \.sb-chip:hover:not\(:disabled\)\s*\{/u, 'status bar chips beat #topbar button specificity');
  assert.match(html, /data-kbd="mod-k"/u, 'OS-aware keyboard hint markers present');
  const widgetGridIdx = html.lastIndexOf('.desk-widget { display: grid;');
  const mobileHideIdx = html.lastIndexOf('@media (max-width: 860px) { .desk-widget { display: none; } }');
  assert.ok(mobileHideIdx > widgetGridIdx, 'mobile .desk-widget hide rule must come after .desk-widget display: grid');
  assert.match(ttSrc, /count === 1 \? '1 moment' : `\$\{count\} moments`/u, 'time-travel pluralizes 1 moment properly');
});

test('UX upgrades: tight 2-CTA hero, Private/Shared splits, Customize vs Settings tabs, fork magic, instant shared room, Doom Clone solo/multiplayer', () => {
  const html = readFileSync(new URL('../../docs/tutorial/templates/desktop/index.html', import.meta.url), 'utf8');
  const pageSrc = readFileSync(new URL('../../docs/tutorial/templates/desktop/page.mjs', import.meta.url), 'utf8');
  const timelineSrc = readFileSync(new URL('../../docs/tutorial/templates/desktop/app-timeline.mjs', import.meta.url), 'utf8');
  const roomsSrc = readFileSync(new URL('../../docs/tutorial/templates/desktop/shared-rooms.mjs', import.meta.url), 'utf8');
  const simSrc = readFileSync(new URL('../../docs/tutorial/templates/desktop/simulation-view.mjs', import.meta.url), 'utf8');

  // 1. Tight 2-CTA Welcome hero (Open the demo desktop primary, Try a Shared VM secondary) + a "Things to try" checklist
  const heroActions = html.slice(html.indexOf('<div class="tour-actions">'), html.indexOf('</div>', html.indexOf('<div class="tour-actions">')));
  assert.equal((heroActions.match(/<button\b/gu) ?? []).length, 2, 'hero has exactly 2 primary CTAs');
  assert.match(heroActions, /id="hero-enter-desktop"[^>]*btn-hero-primary/u);
  assert.match(heroActions, /id="hero-try-shared-vm" class="btn-hero-sec"/u, 'green is reserved for the one primary action');
  // The projects are one click away: in the hero, and in the top bar of the demo only
  const projects = ['https://github.com/werg/chronolog-os', 'https://tendriller.dev/'];
  const heroProjects = html.slice(html.indexOf('<div class="hero-projects">'), html.indexOf('</div>', html.indexOf('<div class="hero-projects">')));
  assert.deepEqual([...heroProjects.matchAll(/<a href="([^"]+)" target="_blank" rel="noopener">/gu)].map(m => m[1]), projects);
  assert.deepEqual([...html.matchAll(/<a class="sb-project" href="([^"]+)" target="_blank" rel="noopener"[^>]*data-demo-only hidden>/gu)].map(m => m[1]), projects, 'hidden on a desktop that is not the demo');
  assert.match(pageSrc, /demoMode === true\) for \(const link of document\.querySelectorAll\('\[data-demo-only\]'\)\) link\.hidden = false/u);
  const tryList = html.slice(html.indexOf('<section id="welcome-try"'), html.indexOf('</section>', html.indexOf('<section id="welcome-try"')));
  assert.deepEqual([...tryList.matchAll(/data-try="([a-z]+)"/gu)].map(m => m[1]), ['agent', 'rewind', 'fork', 'invite', 'verify', 'build'], 'Things to try: Connect an agent first, then Rewind, Fork, Invite, Check the work, Use it in your app');
  // Use it in your app leads to its section: Remix, the sandbox guide, Tendriller's guide and both repositories, opening in a new tab
  const own = html.slice(html.indexOf('<section id="build-your-own"'), html.indexOf('</section>', html.indexOf('<section id="build-your-own"')));
  assert.match(own, /data-build="remix"/u);
  for (const href of ['https://github.com/werg/chronolog-os/blob/main/docs/AGENTIC_SANDBOX_GUIDE.md', 'https://github.com/werg/tendriller/blob/main/docs/BUILD_AN_APP.md', 'https://github.com/werg/chronolog-os', 'https://github.com/werg/chronolog'])
    assert.match(own, new RegExp(`href="${href.replace(/[.*+?^${}()|[\]\\/]/gu, '\\$&')}" target="_blank" rel="noopener"`, 'u'));
  assert.doesNotMatch(own, /class="btn-hero"/u, 'green stays the hero\'s one primary action');
  assert.match(tryList, /id="launch-demo" data-try="fork"/u);
  assert.match(html, /class="widget-shared-callout"[^>]*data-private-only/u, 'Standby desktop card has one Shared VM callout in Private mode');
  assert.doesNotMatch(html, /id="welcome-shared-vm-callout"|id="tb-vm-switcher"|id="open-shared-rooms"|id="room-pill"|id="copy-room-invite"/u, 'Shared VM CTAs are not duplicated in the chrome');
  assert.match(html, /id="sb-session" popovertarget="people-pop"/u, 'the one session chip opens people, invite, chat and connection');
  assert.doesNotMatch(html, /\.wm-titlebar button,\s*\.wm-titlebar button:hover:not\(:disabled\)\s*\{[^}]*font-size:\s*12px/u, 'Hover rule on .wm-titlebar button must not override icon-only font-size: 0');
  assert.match(pageSrc, /closeBtn\.textContent = '';/u, 'Window close button uses SVG mask glyph without duplicate text ×');
  assert.match(pageSrc, /if \(!hadProcWin \|\| idleProcTrimTimer !== null/u, 'scheduleProcIdleTrim does not kill run-lane worker before a process window opens');
  const shellSrc = readFileSync(new URL('../../docs/tutorial/templates/desktop/desktop-shell.mjs', import.meta.url), 'utf8');
  assert.match(shellSrc, /export function minimizeWelcome\(/u, 'Entering desktop minimizes Welcome so it stays in the taskbar');
  assert.match(shellSrc, /remember\('minimized'\)/u, 'Minimizing Welcome persists minimized state across reloads');
  assert.match(shellSrc, /else if \(saved !== 'closed'\)/u, 'Reloading or deep-linking keeps Welcome pinned in the taskbar unless explicitly closed');
  const vmHubSrc = readFileSync(new URL('../../docs/tutorial/templates/desktop/vm-hub-controller.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(vmHubSrc, /closeWelcome\s*\(/u, 'Entering a Shared VM must not yank Welcome away or remove it from the taskbar');
  assert.match(html, /data-copy="welcome\.hero\.cta\.enter_shared"[^>]*data-shared-only>Enter Shared Desktop/u, 'Welcome primary CTA adapts to Shared VM scope without racing inline-copy');
  // A minimized Welcome keeps its taskbar pin: desktop-shell-ux.test.mjs renders the taskbar
  assert.doesNotMatch(html, /Shared Rooms?\b/u, 'No confusing "Shared Room" copy remains in index.html');
  assert.doesNotMatch(roomsSrc, /Shared Rooms?\b|Open public rooms|Start Instant Room/u, 'No confusing "Shared Room" copy remains in shared-rooms.mjs');
  assert.doesNotMatch(html, /id="hero-shared-rooms"/u);
  assert.match(html, /id="hero-agent"/u);
  assert.match(html, /data-quick-exp="pi"/u);

  // 1b. UX audit polish: Remix Workspace icon preserved, chat hidden in Private mode, Theme owned by Customize, empty package shelf hidden
  const dockSrc = readFileSync(new URL('../../docs/tutorial/templates/desktop/dock.mjs', import.meta.url), 'utf8');
  const appearanceSrc = readFileSync(new URL('../../docs/tutorial/templates/desktop/appearance.mjs', import.meta.url), 'utf8');
  const portableSrc = readFileSync(new URL('../../docs/tutorial/templates/desktop/portable-apps.mjs', import.meta.url), 'utf8');
  assert.match(dockSrc, /forksBtn\.querySelector\('\.app-name'\)/u, 'Remix Workspace badge preserves .app-icon');
  assert.match(pageSrc, /chat\?\.configure\(\{\s*hidden:\s*true/u, 'floating chat pill is hidden in Private OS mode');
  assert.match(appearanceSrc, /themeControl\.dataset\.panelOnly = 'customize'/u, 'Theme lives cleanly in Customize tab without duplicating in Settings');
  assert.match(portableSrc, /shelf\.hidden = items\.length === 0 && !admin\(\)/u, 'empty Workspace apps shelf is hidden for non-admins');
  assert.match(roomsSrc, /sr-card-active/u, 'Shared Rooms distinguishes active vs idle rooms');
  const rsIdx = pageSrc.indexOf('renderStatus();\n        if ((sharedScope() || isTransitoryRoom()) && snapshot.wm?.desktopMeta)');
  assert.ok(rsIdx > 0, 'renderStatus() resolves shared scope before applying snapshot.wm.desktopMeta on reload/latecomer join');
  const nbHostSrc = readFileSync(new URL('../../docs/tutorial/templates/desktop/notebook-host.mjs', import.meta.url), 'utf8');
  assert.match(nbHostSrc, /waitForProcessCatchup/u, 'notebook-host waits briefly when proc-tree lags behind wm checkpoint');

  // 2. Private/Shared splits & Customize vs Settings tabs
  assert.doesNotMatch(html, /id="welcome-start-shared"/u);
  assert.match(html, /id="welcome-second-tab"[^>]*data-shared-only/u);
  assert.match(html, /id="welcome-copy-link"[^>]*data-shared-only/u);
  assert.match(html, /data-pop-tab="customize"/u);
  assert.match(html, /data-pop-tab="settings"/u);
  assert.match(html, /id="private-sync-note"[^>]*data-panel-only="settings"[^>]*data-private-only/u);

  // 3. Magical Fork banners & waiting-process highlight
  assert.match(timelineSrc, /fork-magic-banner/u);
  assert.match(timelineSrc, /Two live futures!/u);
  assert.match(pageSrc, /highlight: Boolean\(step \|\| proc\?\.status === 'waiting'\)/u);
  assert.match(pageSrc, /Forked live process/u);

  // 4. Instant Shared VM & 2nd peer tab in Shared VMs dialog
  assert.match(roomsSrc, /Instant Shared VM/u);
  assert.match(roomsSrc, /Launch Instant Shared VM/u);
  assert.match(roomsSrc, /Open 2nd peer tab/u);

  // 5. Doom Clone solo/multiplayer framing & Chess/Excalidraw desktop shortcuts
  assert.match(simSrc, /Solo · Local Wasm/u);
  assert.match(simSrc, /Play 4-player multiplayer/u);
  assert.doesNotMatch(html, />[^<]*(?:Freedoom|co-op)[^<]*</iu, 'Doom Clone copy replaces Freedoom and co-op text in index.html');
  assert.doesNotMatch(simSrc, /Enter Co-op|Join Co-op|P2P CO-OP|Play 4-player co-op|Play Freedoom/u, 'Doom Clone copy removes Freedoom/co-op wording in simulation-view.mjs');
  // People see players and watchers, never places: no seat buttons, seat invites, numbered players or ready buttons
  assert.doesNotMatch(simSrc, /(?:Leave|Join|Take|Reclaim) P|`P\$\{|'P' \+|seatLinkUrl|sim-offer|sim-seats?\b|sim-seat-chip|data-sim="(?:ready|start)"|inviteSeat|aria-label="Seats"/u,
    'simulation-view.mjs shows no seats or numbered players');
  assert.match(simSrc, /data-sim="stop"[^>]*>Stop playing</u, 'one Stop playing action in the ⋯ panel');
  assert.match(simSrc, /id: 'stop-playing', text: 'Stop playing'/u, 'Stop playing is in the palette too');
  const shellWinSrc = readFileSync(new URL('../../docs/tutorial/templates/desktop/shell-window.mjs', import.meta.url), 'utf8');
  assert.match(shellWinSrc, /const httpOnly = needsHttp && !effect\.effects\?\.includes\('tty'\);/u, 'Private terminal allows interactive tty+http jobs like python (including #launch-demo)');
  assert.match(simSrc, /uploadCooldownUntil/u, 'simulation snapshots/tapes back off calmly on rate limit');
  const simCatSrc = readFileSync(new URL('../../docs/tutorial/templates/desktop/simulation-catalog.mjs', import.meta.url), 'utf8');
  assert.match(simCatSrc, /segment:\s*525\b/u, 'Freedoom durable log segment is 15s (525 ticks) for 10-15x lighter log use');
  assert.match(simCatSrc, /segment:\s*240\b/u, 'Game of Life durable log segment is 20s (240 ticks)');
  const friendlySrc = readFileSync(new URL('../../docs/tutorial/templates/desktop/friendly-failures.mjs', import.meta.url), 'utf8');
  assert.match(friendlySrc, /CONTENT_RATE_LIMITED:/u);
  assert.match(friendlySrc, /INGRESS_RATE_LIMITED:/u);
  assert.match(html, /class="desk-icon" data-launch="open-chess"/u);
  assert.match(html, /class="desk-icon" data-launch="open-excalidraw"/u);
});

test('in-place project restore avoids iframe remounts and New Terminal opens a fresh shared terminal', () => {
  const dockSrc = readFileSync(new URL('../../docs/tutorial/templates/desktop/dock.mjs', import.meta.url), 'utf8');
  const timelineSrc = readFileSync(new URL('../../docs/tutorial/templates/desktop/app-timeline.mjs', import.meta.url), 'utf8');
  const pageSrc = readFileSync(new URL('../../docs/tutorial/templates/desktop/page.mjs', import.meta.url), 'utf8');
  assert.match(dockSrc, /openTerminal\(\{\s*forceNew:\s*true\s*\}\)/u);
  assert.match(timelineSrc, /const inPlaceSnapshot = !replay && frameMode === 'project';/u);
  assert.match(timelineSrc, /if \(inPlaceSnapshot\) \{\s*const bytes = await saves\.load\(next, point, app\);/u);
  assert.match(pageSrc, /window\.tendril\?\.application\?\.install\?\.\(createApplicationBackend\(session\)\)/u);
  assert.match(pageSrc, /renderStatus\(\);\s*syncRoomChat\(\);/u);

  // Shared notebook template kernel discovery + non-blocking recovery overlap
  const startupSrc = readFileSync(new URL('../../docs/tutorial/templates/desktop/startup.mjs', import.meta.url), 'utf8');
  const sharedGuiSrc = readFileSync(new URL('../../docs/tutorial/templates/desktop/shared-gui.mjs', import.meta.url), 'utf8');
  assert.match(startupSrc, /proc-tree\\\/\(\?:nb-\|tpl-python-kernel-\)/u, 'startup includes tpl-python-kernel-* trees for shared notebooks');
  assert.match(pageSrc, /notebookKernel\?\.templatePidFor\?\.\(kernelDesc\)/u, 'notebook read falls back to template process tree topic');
  assert.match(sharedGuiSrc, /heldPromise = keepCopy\(/u, 'shared-gui overlaps keepCopy with savePoint');
  assert.match(sharedGuiSrc, /function findSupersededSave\(/u, 'shared-gui detects provisionally accepted saves superseded by canonical order');
  assert.match(sharedGuiSrc, /async function reconcileSuperseded\(/u, 'shared-gui auto-merges or immediately surfaces superseded saves');
  const sharedPointsSrc = readFileSync(new URL('../../docs/tutorial/templates/desktop/shared-points.mjs', import.meta.url), 'utf8');
  assert.match(sharedPointsSrc, /onSubmitted\?\.\(op, point\);/u, 'shared-points hands submitted op to shared-gui for supersession tracking');
  assert.match(timelineSrc, /applySave,\s*render\(\)/u, 'app-timeline exposes applySave and render for live in-place supersession merge');
  assert.match(sharedGuiSrc, /pendingSaves\.clear\(\);/u, 'shared-gui releases retained checkpoint buffers on window destroy');
  assert.match(pageSrc, /worker\.trimIdle/u, 'desktop trims idle worker Wasm memory when tab stays hidden');
  assert.match(pageSrc, /resolvedAppName\s*=\s*extra\.appName\s*\?\?\s*extra\.app\?\.id/u, 'private GUI windows set consistent data-app-name');
});

test('provisional-proc cooked line-mode REPL rebases mid-typing echoOnly draft when a peer commits', async () => {
  const { createProvisionalProcController } = await import('../../docs/tutorial/shared/helpers/provisional-proc.mjs');
  let committed = {
    pid: 'py-1',
    incarnation: 1,
    step: 1,
    checkpointRoot: 'cp-1',
    stateRoot: 'st-1',
    lastInput: 'in-1',
    status: 'waiting',
    waitReason: 'stdin',
    tty: { echo: true, raw: false },
  };
  const committedCalls = [];
  const ctrl = createProvisionalProcController({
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
  });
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
    ['wm', { domain: 'os', module: `cas:sha256-${modHash}`, exportName: 'default', imports: {}, builtins: {} }],
    ['proc-tree', { domain: 'os', module: `cas:sha256-${modHash}`, exportName: 'default', imports: {}, builtins: {} }],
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
  /** @type {any} */
  const fakeApp = {
    logId: '2'.repeat(64),
    familyRootLogId: '2'.repeat(64),
    cas,
    genesis: { domains: [{ domain: 'os', isDefaultDomain: true, privacy: { content: 'public' }, topics: ['wm', 'proc-tree'] }] },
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
        topics: engineTopics,
        hydrateTopics: async list => { for (const t of list) hydrated.add(t); },
      } : null),
      host: { holdsContent: async (_id, hashes) => ({ held: hashes }) },
    },
  };
  const seed = /** @type {any} */ (await captureForkSeed(fakeApp, /** @type {any} */ ({ starter: 'state', parentUrl: 'https://example.test/', cleanWindows: true, publicWrite: true })));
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
    genesisAssertions.map(a => `${a.relation}:${a.role ?? a.name}:${a.target ?? ''}`),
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
    followUpAssertions.map(a => `${a.relation}:${a.role ?? a.name}:${a.target ?? ''}`),
    ['grant:decider:page'],
  );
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

test('desktop page.mjs passes lazy getters to createShellWindowMounter for all boot()-initialized bindings', () => {
  const pageSrc = readFileSync(new URL('../../docs/tutorial/templates/desktop/page.mjs', import.meta.url), 'utf8');
  const start = pageSrc.indexOf('const mountShellBody = createShellWindowMounter({');
  assert.ok(start >= 0, 'createShellWindowMounter call should exist in page.mjs');
  const end = pageSrc.indexOf('});', start);
  const block = pageSrc.slice(start, end);
  for (const binding of [
    'admissionCache',
    'classifyEffectCommand',
    'configuration',
    'createTerminalWidget',
    'foregroundArgv',
    'processTreeTopic',
    'roomProcessPermissions',
    'templateForkUpdates',
    'terminalJobUpdates',
  ]) {
    assert.match(
      block,
      new RegExp(`get ${binding}\\(\\) \\{ return ${binding}; \\}`, 'u'),
      `${binding} must be passed as a lazy getter because boot() assigns it after createShellWindowMounter runs`,
    );
  }
});

test('PQ keyName, size-based Open App gating, Freedoom controls strip, terminal job status, and decluttered Chess bundle', async () => {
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
  assert.equal(AUTO_OPEN_MAX_BYTES, 512 * 1024);
  assert.equal(appManifestOf('puzzle-blackbox')?.openGate, false);
  assert.equal(INLINE_APP_IDS.has('puzzle-blackbox'), true);
  assert.equal(appManifestOf('fifteen')?.openGate, false);
  assert.equal(appManifestOf('chess')?.openGate, true);
  assert.ok((appManifestOf('chess')?.assetBytes ?? 0) > AUTO_OPEN_MAX_BYTES);
  assert.equal(appManifestOf('freedoom')?.openGate, true);
  assert.ok((appManifestOf('freedoom')?.assetBytes ?? 0) > 10 * 1024 * 1024);

  // 3. Generalized foreground terminal job status surfaces HTTP waits and compute steps
  const npmWaiting = {
    argv: ['npm', 'install', 'lodash'],
    status: 'waiting',
    waitReason: 'http:req1',
    owner: pqKey,
    httpRequest: { id: 'req1', url: 'https://registry.npmjs.org/lodash' },
  };
  assert.equal(
    describeRunningJob(npmWaiting, { pid: 'npm-1234', me: [pqKey] }),
    'npm · waiting for network access (registry.npmjs.org)…',
  );
  assert.match(
    describeRunningJob(npmWaiting, { pid: 'npm-1234', me: ['other-key'] }),
    /^npm · waiting for .+ to allow network access \(registry\.npmjs\.org\)…$/u,
  );
  assert.equal(
    describeRunningJob({ argv: ['npm', 'install', 'lodash'], status: 'yielded', step: 4 }, { pid: 'npm-1234' }),
    'npm is running (step 4)…',
  );

  // 4. Simulation controls strip is always rendered outside the More-options toggle
  const simSrc = readFileSync(new URL('../../docs/tutorial/templates/desktop/simulation-view.mjs', import.meta.url), 'utf8');
  assert.equal((simSrc.match(/class="sim-controls-strip"/gu) ?? []).length, 2, 'both shared and solo simulations render an always-visible controls strip');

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
  const yieldStall = diagnoseStalledJob({ argv: ['npm', 'install', 'lodash'], status: 'yielded', step: 12 }, { pid: 'npm-1', elapsedMs: 25_000 });
  assert.equal(yieldStall?.action, 'stop');
  assert.match(yieldStall?.message ?? '', /step 12/u);
  assert.match(friendlyError('PROC_PREPARE_TIMEOUT')?.title ?? '', /timed out/iu);
  assert.match(friendlyError('COPROCESSOR_EXHAUSTED')?.next ?? '', /Continue/u);
  assert.match(friendlyError('fetch_response_too_large')?.title ?? '', /8 MiB/u);
});
