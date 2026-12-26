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

test('friendlyTerminal attaches command-not-found and limit hints when errors arrive in block.errorText (shared shell)', () => {
  return import('../../docs/tutorial/templates/desktop/friendly-failures.mjs').then(({ friendlyTerminal, needsFriendly }) => {
    const sharedErrBlock = { text: '[guest] shared:/mnt/shared$ vim notes.txt\n', errorText: 'sh: vim: command not found\n' };
    assert.equal(needsFriendly(sharedErrBlock), true, 'errorText command-not-found must trigger friendly hints');
    /** @type {any[]} */
    const appended = [];
    friendlyTerminal(sharedErrBlock, b => appended.push(b), {
      commands: () => ['ls', 'cat', 'nano', 'help'],
      wheels: () => [],
      canInstall: () => true,
    });
    assert.equal(appended.length, 1);
    assert.match(String(appended[0].errorText ?? ''), /nano|File Explorer/i, 'vim hint must suggest nano or File Explorer');

    const okBlock = { text: '[guest] shared:/mnt/shared$ echo hi\nhi\n', errorText: '' };
    assert.equal(needsFriendly(okBlock), false, 'normal stdout must pass through untouched');
    const plainOut = [];
    friendlyTerminal(okBlock, b => plainOut.push(b));
    assert.deepEqual(plainOut, [okBlock]);
  });
});

test('checkRtcMessage counts ASCII, multi-byte UTF-8, and surrogate pairs accurately and rejects oversized or cyclic payloads', async () => {
  const { checkRtcMessage, MAX_RTC_MESSAGE_BYTES } = await import('../../session/browser-rtc.mjs');
  // Valid payload with ASCII, 2-byte, 3-byte, and 4-byte (emoji surrogate pair) UTF-8 strings + binary
  assert.doesNotThrow(() => checkRtcMessage({
    type: 'signal',
    text: 'hello café 日本語 🚀',
    bytes: new Uint8Array(64),
    nested: [1, true, null, undefined, 42n],
  }));
  // Reject oversized multi-byte UTF-8 string whose JS .length is under limit but UTF-8 byte length exceeds limit
  const overUtf8 = '🚀'.repeat(Math.ceil(MAX_RTC_MESSAGE_BYTES / 4) + 16);
  assert.ok(overUtf8.length < MAX_RTC_MESSAGE_BYTES, 'JS length is under limit while UTF-8 bytes exceed it');
  assert.throws(() => checkRtcMessage(overUtf8), /RTC_MESSAGE_LIMIT/);
  // Reject cyclic object graphs
  const cyclic = {};
  cyclic.self = cyclic;
  assert.throws(() => checkRtcMessage(cyclic), /RTC_MESSAGE_INVALID/);
  // Reject excessive nesting depth (>32)
  let deep = {};
  for (let i = 0; i < 40; i++) deep = { next: deep };
  assert.throws(() => checkRtcMessage(deep), /RTC_MESSAGE_LIMIT/);
});

test('localSandboxExtensions hydrates all domain topics before branching so non-resident topics do not fail sandbox.warm', async () => {
  const { localSandboxExtensions } = await import('../../docs/tutorial/shared/helpers/local-sandbox.mjs');
  /** @type {string[]} */
  let hydrated = [];
  let branched = false;
  const ext = localSandboxExtensions({
    app: fake({
      genesis: { domains: [{ domain: 'os', isDefaultDomain: true, topics: ['wm', 'browser'] }] },
      session: {
        getEngine: domain => ({
          topics: new Set(domain === 'os' ? ['wm', 'vfs', 'browser'] : []),
          async hydrateTopics(names) {
            if (!names || typeof names[Symbol.iterator] !== 'function') throw new TypeError('names is not iterable');
            hydrated = [...names];
          },
        }),
      },
      async branch(options) {
        if (!hydrated.includes('browser')) throw new Error('TOPIC_NOT_RESIDENT:browser');
        branched = true;
        return { domain: options?.domain ?? 'os', async close() {} };
      },
    }),
  });
  try {
    const res = await ext.methods['sandbox.warm']({ domain: 'os' });
    assert.deepEqual(res, { ok: true });
    assert.equal(branched, true);
    assert.deepEqual(hydrated, ['wm', 'vfs', 'browser']);
  } finally {
    await ext.close();
  }
});

test('pageSession exposes the 64-hex principal id on session.id, session.identity.id, and presence.self without altering publicKey', async () => {
  const { pageSession } = await import('../../session/page-session.mjs');
  const fullPub = 'ab'.repeat(1952);
  const shortId = 'cd'.repeat(32);
  /** @type {Parameters<typeof pageSession>[0]} */
  const raw = fake({
    applicationId: 'desktop',
    publicKeyHex: fullPub,
    presence: {
      set: async () => {},
      list: () => [],
      onChange: () => () => {},
    },
    onChange: () => () => {},
    onStatus: () => () => {},
    operations: { get: async () => null, retry: async () => null, subscribe: () => ({ async *[Symbol.asyncIterator]() {} }) },
    refusals: async () => [],
    givenUp: async () => [],
  });
  const ps = pageSession(raw, { id: shortId });
  assert.equal(/** @type {{ id?: string }} */ (/** @type {unknown} */ (ps)).id, shortId);
  assert.equal(/** @type {{ id?: string }} */ (ps.identity).id, shortId);
  assert.equal(ps.identity.publicKey, fullPub);
  assert.equal(ps.presence.self, shortId);
});

test('createProvisionalProcController auto-rebases stdin after a benign resize-only move, but refuses when output changed', async () => {
  const { createProvisionalProcController, processRefusal } = await import('../../docs/tutorial/shared/helpers/provisional-proc.mjs');
  const makeProc = (/** @type {number} */ step, /** @type {string} */ stateRoot, /** @type {string} */ stdout, rows = 24) => /** @type {import('@chronolog/wasm-os/shapes').ProcRecord} */ (fake({
    pid: 'bc-1',
    status: 'waiting',
    waitReason: 'stdin',
    incarnation: 1,
    step,
    stateRoot,
    checkpointRoot: stateRoot,
    stdout,
    stderr: '',
    tty: { cols: 80, rows, raw: true, echo: true },
  }));

  // Case 1: process advanced ONLY due to a resize (identical stdout/stderr/status/incarnation) -> auto-rebase!
  let current = makeProc(1, 'root-1', 'bc 1.08.2\n', 24);
  let submitCalls = 0;
  let rebasedRoots = [];
  const ctrl1 = createProvisionalProcController({
    pid: 'bc-1',
    mode: 'shared',
    authorId: 'alice',
    orderedInput: true,
    debounceMs: 5,
    maxWaitMs: 20,
    getCommittedProc: () => current,
    refreshCommitted: async () => current,
    previewProvisional: async () => ({ proc: current, batchResults: [{ batchId: 'b', accepted: true }] }),
    resolveConflict: async () => ({ acceptedIndices: [], rejected: [] }),
    commitUpdates: async ({ updates }) => {
      submitCalls++;
      // First attempt fails with proc:state_moved because a resize landed between draft open and commit.
      if (submitCalls === 1) {
        current = makeProc(2, 'root-2', 'bc 1.08.2\n', 22);
        throw processRefusal('proc:state_moved');
      }
      rebasedRoots.push(updates.length);
      current = makeProc(3, 'root-3', 'bc 1.08.2\n1+1\n2\n', 22);
      return { accepted: true };
    },
    onDisplayProc: () => {},
  });
  ctrl1.enqueue({ opKind: 'stdin', data: '1+1\r', barrier: true });
  await ctrl1.flush();
  assert.equal(ctrl1.getState().staleDraft, false, 'benign resize-only move must auto-rebase without staleDraft');
  assert.equal(submitCalls, 2, 'should retry once after resize-only conflict');
  assert.deepEqual(rebasedRoots, [1]);
  ctrl1.destroy();

  // Case 2: process printed NEW output (stdout changed) -> must still refuse and set staleDraft=true!
  let current2 = makeProc(1, 'root-1', 'prompt> ', 24);
  let submitCalls2 = 0;
  const ctrl2 = createProvisionalProcController({
    pid: 'bc-2',
    mode: 'shared',
    authorId: 'alice',
    orderedInput: true,
    debounceMs: 5,
    maxWaitMs: 20,
    getCommittedProc: () => current2,
    refreshCommitted: async () => current2,
    previewProvisional: async () => ({ proc: current2, batchResults: [{ batchId: 'b', accepted: true }] }),
    resolveConflict: async () => ({ acceptedIndices: [], rejected: [] }),
    commitUpdates: async () => {
      submitCalls2++;
      current2 = makeProc(2, 'root-2', 'prompt> Delete all files? [y/N] ', 24);
      throw processRefusal('proc:state_moved');
    },
    onDisplayProc: () => {},
  });
  ctrl2.enqueue({ opKind: 'stdin', data: 'y\r', barrier: true });
  await ctrl2.flush();
  assert.equal(ctrl2.getState().staleDraft, true, 'changed stdout/prompt must still refuse and require review');
  assert.equal(submitCalls2, 1, 'must NOT blindly replay y\\r onto a new prompt');
  ctrl2.destroy();
});

test('srcTreeSignature detects uncommitted VFS edits in /src even when Git HEAD SHA is unchanged', async () => {
  const { srcTreeSignature } = await import('../../docs/tutorial/templates/desktop/live-preview.mjs');
  let entries = [
    { path: '/src/index.html', kind: 'file', size: 120, version: 1 },
    { path: '/src/page.mjs', kind: 'file', size: 400, version: 1 },
  ];
  /** @type {import('@tendriller/kit/helpers/source-preview').PreviewOs} */
  const os = fake({
    file: () => ({ readText: async () => '' }),
    tree: () => ({ list: async () => entries }),
    run: async () => ({ ok: true, stdout: 'abc1234\n', exitCode: 0 }),
  });
  const sig1 = await srcTreeSignature(os, null, '/src');
  const sig2 = await srcTreeSignature(os, null, '/src');
  assert.equal(sig1, sig2, 'unchanged /src tree keeps an identical signature');

  // Editing /src/index.html in Files/Nano bumps size/version without a Git commit
  entries = [
    { path: '/src/index.html', kind: 'file', size: 145, version: 2 },
    { path: '/src/page.mjs', kind: 'file', size: 400, version: 1 },
  ];
  const sig3 = await srcTreeSignature(os, null, '/src');
  assert.notEqual(sig3, sig1, 'uncommitted VFS edit in /src must change srcTreeSignature');
});

test('srcTreeSignature also detects Private Mode /shared/.src-draft overlay edits', async () => {
  const { srcTreeSignature } = await import('../../docs/tutorial/templates/desktop/live-preview.mjs');
  let draftEntries = [];
  /** @type {import('@tendriller/kit/helpers/source-preview').PreviewOs} */
  const os = fake({
    file: () => ({ readText: async () => '' }),
    tree: dir => ({
      list: async () => (dir === '/shared/.src-draft' ? draftEntries : [{ path: '/src/index.html', kind: 'file', size: 120, version: 1 }]),
    }),
    run: async () => ({ ok: true, stdout: 'abc1234\n', exitCode: 0 }),
  });
  const baseSig = await srcTreeSignature(os, null, '/src');
  draftEntries = [{ path: '/shared/.src-draft/index.html', kind: 'file', size: 132, version: 1 }];
  const draftSig = await srcTreeSignature(os, null, '/src');
  assert.notEqual(draftSig, baseSig, 'saving a private /src draft must change srcTreeSignature');
});

test('diffLines, parseFileLocation, extractBuildErrorLocation, and longestCommonPrefix handle positive and negative cases', async () => {
  const { diffLines, parseFileLocation, extractBuildErrorLocation, longestCommonPrefix } = await import('../../docs/tutorial/templates/desktop/diff-utils.mjs');

  // diffLines: identical -> 0 changes
  const same = diffLines('a\nb\nc', 'a\nb\nc');
  assert.equal(same.added, 0);
  assert.equal(same.removed, 0);
  assert.equal(same.rows.length, 0);

  // diffLines: targeted edit keeps context and marks del/add accurately
  const edited = diffLines('line1\nline2\nline3\nline4', 'line1\nline2-new\nline3\nline4\nline5');
  assert.equal(edited.added, 2);
  assert.equal(edited.removed, 1);
  assert.ok(edited.rows.some(r => r.type === 'del' && r.text === 'line2' && r.oldLine === 2));
  assert.ok(edited.rows.some(r => r.type === 'add' && r.text === 'line2-new' && r.newLine === 2));
  assert.ok(edited.rows.some(r => r.type === 'add' && r.text === 'line5' && r.newLine === 5));

  // parseFileLocation
  assert.deepEqual(parseFileLocation('/shared/app/page.tsx:14:2'), { path: '/shared/app/page.tsx', line: 14, col: 2 });
  assert.deepEqual(parseFileLocation('/src/index.html:9'), { path: '/src/index.html', line: 9, col: null });
  assert.deepEqual(parseFileLocation('/src/index.html'), { path: '/src/index.html', line: null, col: null });
  assert.deepEqual(parseFileLocation('/src/index.html:abc'), { path: '/src/index.html:abc', line: null, col: null });

  // extractBuildErrorLocation
  assert.deepEqual(extractBuildErrorLocation('Error in /mnt/shared/app/page.tsx:22:5: Unexpected token'), { path: '/shared/app/page.tsx', line: 22, col: 5 });
  assert.deepEqual(extractBuildErrorLocation('Syntax error at page.mjs:7:12', '/src'), { path: '/src/page.mjs', line: 7, col: 12 });
  assert.equal(extractBuildErrorLocation('Build failed without line numbers'), null);

  // longestCommonPrefix
  assert.equal(longestCommonPrefix(['/shared/app/page.tsx', '/shared/app/page.mjs']), '/shared/app/page.');
  assert.equal(longestCommonPrefix(['alpha', 'beta']), '');
  assert.equal(longestCommonPrefix([]), '');
});
