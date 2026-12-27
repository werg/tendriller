import assert from 'node:assert/strict';
import test from 'node:test';
import { captureForkSeed, publicAccessAssertions } from '../../session/log-forks.ts';
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/kernel';
import type { BindRegister } from '@chronolog/peer-session';
import type { ProcRecord } from '@chronolog/wasm-os/shapes';
import type { PreviewOs } from '@tendriller/kit/helpers/source-preview';
import {
  clearSavedPrivateWindows,
  loadSavedPrivateWindows,
  parsePrivateWindows,
  privateWindowsKey,
  savePrivateWindows,
} from '../../docs/tutorial/templates/desktop/private-windows.ts';
import { fake } from './helpers/fake.ts';

function makeMemoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (k: string) => (map.has(k) ? (map.get(k) ?? null) : null),
    setItem: (k: string, v: string) => { map.set(k, String(v)); },
    removeItem: (k: string) => { map.delete(k); },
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
  const bindings = new Map<string, BindRegister>([
    ['vfs', fake<BindRegister>({ domain: 'os', module: `cas:sha256-${modHash}`, exportName: 'default', imports: {}, builtins: {} })],
  ]);

  const fakeApp = {
    logId: '1'.repeat(64),
    familyRootLogId: '1'.repeat(64),
    cas,
    genesis: { domains: [{ domain: 'os', isDefaultDomain: true, privacy: { content: 'public' as const }, topics: ['vfs'] }] },
    groupOfTopic: () => null,
    holdsGroup: () => true,
    topic: (t: string) => (t === 'vfs' ? { format: 'chronolog-vfs/v2', treeRoot: `cas:sha256-${rootHash}` } : null),
    session: {
      authority: { latest: () => ({ registers: { bindings } }) },
      finality: () => ({ finalThroughMs: null }),
      host: {
        // Parent host holds the module reducer, but does NOT yet hold the locally folded VFS Prolly tree.
        holdsContent: async (_id: string | null, hashes: readonly string[]) => ({ held: hashes.filter(h => h === modHash) }),
      },
    },
  };
  const reads: string[] = [];
  const transfer = cas.getTransferBodies.bind(cas);
  cas.getTransferBodies = (hashes, ...args) => {
    reads.push(...hashes);
    return transfer(hashes, ...args);
  };
  const seed = await captureForkSeed(fake(fakeApp), { starter: 'state', parentUrl: 'https://example.test/' });
  assert.ok(Array.isArray(seed.inlineCas), 'inlineCas should be populated');
  const inlinedHashes = new Set(seed.inlineCas.map(n => n.hash));
  assert.equal(inlinedHashes.has(rootHash), true, 'derived VFS root should be inlined');
  assert.equal(inlinedHashes.has(leafHash), true, 'derived VFS leaf should be inlined');
  assert.equal(inlinedHashes.has(modHash), false, 'parent-held module should not be inlined');
  assert.deepEqual(reads, [rootHash, leafHash]);
  fakeApp.session.host.holdsContent = async () => { throw new Error('probe failed'); };
  await assert.rejects(captureForkSeed(fake(fakeApp), { starter: 'state', parentUrl: 'https://example.test/' }), /probe failed/);
});

// The Desktop binds its process trees as the family `proc-tree/*`. A Shared VM that lost that binding
// could start no process: its notebook answered UNKNOWN_TOPIC:proc-tree/nb-… to every cell.
for (const family of ['proc-tree/*', 'proc-tree']) test(`captureForkSeed with cleanWindows keeps the ${family} binding and its warm templates, and skips people's processes`, async () => {
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const modHash = await cas.put(new TextEncoder().encode('export default { reduce: s => ({ ok: true, state: s }) }'), [], 'public');
  const ckptHash = await cas.put(new TextEncoder().encode('warm-python-ckpt'), [], 'public');
  const bindings = new Map<string, BindRegister>([
    ['wm', fake<BindRegister>({ domain: 'os', module: `cas:sha256-${modHash}`, exportName: 'default', imports: {}, builtins: {} })],
    [family, fake<BindRegister>({ domain: 'os', module: `cas:sha256-${modHash}`, exportName: 'default', imports: {}, builtins: {} })],
  ]);
  const engineTopics = ['wm', 'proc-tree/tpl-python-repl-1234567890ab', 'proc-tree/user-shell-99'];
  const states: Record<string, unknown> = {
    wm: { windows: { w1: { id: 'w1' } }, nextOrder: 2 },
    'proc-tree/tpl-python-repl-1234567890ab': {
      procs: { 'tpl-python-repl-1234567890ab': { pid: 'tpl-python-repl-1234567890ab', step: 1, checkpointRoot: `cas:sha256-${ckptHash}`, stdout: '>>> ' } },
    },
    'proc-tree/user-shell-99': { procs: { 'user-shell-99': { pid: 'user-shell-99', step: 3 } } },
  };
  const hydrated = new Set<string>();

  const fakeApp = {
    logId: '2'.repeat(64),
    familyRootLogId: '2'.repeat(64),
    cas,
    genesis: { domains: [{ domain: 'os', isDefaultDomain: true, privacy: { content: 'public' as const }, topics: ['wm', family] }] },
    groupOfTopic: () => null,
    holdsGroup: () => true,
    topic: (t: string) => {
      if (t === 'proc-tree/tpl-python-repl-1234567890ab' && !hydrated.has(t)) throw new Error('TOPIC_NOT_RESIDENT:test');
      return states[t];
    },
    session: {
      authority: { latest: () => ({ registers: { bindings } }) },
      finality: () => ({ finalThroughMs: null }),
      getEngine: (d: string) => (d === 'os' ? {
        topics: new Set(engineTopics),
        hydrateTopics: async (list: string[]) => { for (const t of list) hydrated.add(t); },
      } : undefined),
      host: { holdsContent: async (_id: string | null, hashes: readonly string[]) => ({ held: hashes }) },
    },
  };
  const seed = await captureForkSeed(fakeApp as unknown as Parameters<typeof captureForkSeed>[0], { starter: 'state', parentUrl: 'https://example.test/', cleanWindows: true, publicWrite: true });
  assert.ok(seed.publicBindings?.[family], 'the binding every new process starts under comes along');
  assert.ok(seed.seeds['proc-tree/tpl-python-repl-1234567890ab'], 'warm template subtopic must be captured');
  assert.ok(seed.publicBindings?.['proc-tree/tpl-python-repl-1234567890ab'], 'warm template subtopic must inherit prefix binding');
  assert.equal(seed.publicBindings?.['proc-tree/user-shell-99'], undefined, 'nor is it bound');
  assert.equal(seed.seeds['proc-tree/user-shell-99'], undefined, 'ad-hoc user proc-tree topic must be skipped under cleanWindows');
  assert.ok(seed.publicCasRoots?.includes(ckptHash), 'warm template checkpointRoot must be included in publicCasRoots');

  const formatAssertion = (a: { relation: string; role?: string | null; name?: string | null; target?: string | null }) =>
    `${a.relation}:${a.role ?? a.name}:${a.target ?? ''}`;
  const genesisAssertions = publicAccessAssertions({
    openRead: true,
    anyoneWrites: true,
    domains: fakeApp.genesis.domains,
    includeDeciderGrant: false,
  });
  assert.deepEqual(
    genesisAssertions.map(formatAssertion),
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
    followUpAssertions.map(formatAssertion),
    ['grant:decider:page'],
  );
});

test('a stalled terminal job offers the way out: retry the network wait, or stop the program', async () => {
  const { diagnoseStalledJob } = await import('../../docs/tutorial/templates/desktop/shell-window.ts');
  const waiting: Parameters<typeof diagnoseStalledJob>[0] = fake({
    argv: ['npm', 'install'], status: 'waiting', waitReason: 'http:r', owner: 'me', httpRequest: { id: 'r', url: 'https://registry.npmjs.org/x' },
  });
  assert.equal(diagnoseStalledJob(waiting, { pid: 'npm-1', elapsedMs: 5_000, me: ['me'] }), null);
  assert.equal(diagnoseStalledJob(waiting, { pid: 'npm-1', elapsedMs: 16_000, me: ['me'] })?.action, 'retry-network');
  assert.equal(diagnoseStalledJob(fake({ argv: ['npm'], status: 'yielded', step: 12 }), { pid: 'npm-1', elapsedMs: 25_000 })?.action, 'stop');
});

test('the terminal names the site that Node waits for, and nothing once the answer comes', async () => {
  const { describeRunningJob, diagnoseStalledJob } = await import('../../docs/tutorial/templates/desktop/shell-window.ts');
  const node = (n: number): Parameters<typeof describeRunningJob>[0] => fake({
    argv: ['npm'], status: 'waiting', waitReason: 'input', owner: 'me', exchanges: [{ id: 1, method: 'GET', url: 'https://registry.npmjs.org/ed', n }],
  });
  assert.equal(describeRunningJob(node(0), { me: ['me'] }), 'npm · waiting for network access (registry.npmjs.org)…');
  assert.match(describeRunningJob(node(0), { me: ['you'], who: () => 'Ann' }), /waiting for Ann to allow/u);
  assert.equal(diagnoseStalledJob(node(0), { elapsedMs: 16_000, me: ['me'] })?.action, 'retry-network');
  assert.doesNotMatch(describeRunningJob(node(2), { me: ['me'] }), /network/u);
});

test('the shell keeps what a program printed when it ends, but not the screen of an editor', async () => {
  const { printedText } = await import('../../docs/tutorial/templates/desktop/shell-window.ts');
  const ended = (stdout: string) => printedText({ status: 'exited', stdout } as ProcRecord);
  assert.equal(ended('total 119999995\n'), 'total 119999995');
  assert.equal(ended('\x1b[2K\r\x1b[32mdone\x1b[0m\r\n'), '\x1b[2K\r\x1b[32mdone\x1b[0m', 'a progress line and colours stay');
  for (const screen of ['\x1b[?1049hGNU nano\x1b[?1049l', '\x1b[H\x1b[2Jtop', 'a\x1b[12;4Hb']) assert.equal(ended(screen), '');
});

test('friendlyTerminal attaches command-not-found and limit hints when errors arrive in block.errorText (shared shell)', () => {
  return import('../../docs/tutorial/templates/desktop/friendly-failures.ts').then(({ friendlyTerminal, needsFriendly }) => {
    const sharedErrBlock = { text: '[guest] shared:/mnt/shared$ vim notes.txt\n', errorText: 'sh: vim: command not found\n' };
    assert.equal(needsFriendly(sharedErrBlock), true, 'errorText command-not-found must trigger friendly hints');
    const appended: Array<{ errorText?: string }> = [];
    friendlyTerminal(sharedErrBlock, b => appended.push(b), {
      commands: () => ['ls', 'cat', 'nano', 'help'],
      wheels: () => [],
      canInstall: () => true,
    });
    assert.equal(appended.length, 1);
    assert.match(String(appended[0].errorText ?? ''), /nano|File Explorer/i, 'vim hint must suggest nano or File Explorer');

    const okBlock = { text: '[guest] shared:/mnt/shared$ echo hi\nhi\n', errorText: '' };
    assert.equal(needsFriendly(okBlock), false, 'normal stdout must pass through untouched');
    const plainOut: unknown[] = [];
    friendlyTerminal(okBlock, b => plainOut.push(b));
    assert.deepEqual(plainOut, [okBlock]);
  });
});

test('checkRtcMessage counts ASCII, multi-byte UTF-8, and surrogate pairs accurately and rejects oversized or cyclic payloads', async () => {
  const { checkRtcMessage, MAX_RTC_MESSAGE_BYTES } = await import('../../session/browser-rtc.ts');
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
  const cyclic: { self?: unknown } = {};
  cyclic.self = cyclic;
  assert.throws(() => checkRtcMessage(cyclic), /RTC_MESSAGE_INVALID/);
  // Reject excessive nesting depth (>32)
  let deep: { next?: unknown } = {};
  for (let i = 0; i < 40; i++) deep = { next: deep };
  assert.throws(() => checkRtcMessage(deep), /RTC_MESSAGE_LIMIT/);
});

test('localSandboxExtensions hydrates all domain topics before branching so non-resident topics do not fail sandbox.warm', async () => {
  const { localSandboxExtensions } = await import('../../docs/tutorial/shared/helpers/local-sandbox.ts');
  let hydrated: string[] = [];
  let branched = false;
  const ext = localSandboxExtensions({
    app: fake({
      genesis: { domains: [{ domain: 'os', isDefaultDomain: true, topics: ['wm', 'browser'] }] },
      session: {
        getEngine: (domain: string) => ({
          topics: new Set(domain === 'os' ? ['wm', 'vfs', 'browser'] : []),
          async hydrateTopics(names: Iterable<string>) {
            if (!names || typeof names[Symbol.iterator] !== 'function') throw new TypeError('names is not iterable');
            hydrated = [...names];
          },
        }),
      },
      async branch(options?: { domain?: string }) {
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
  const { pageSession } = await import('../../session/page-session.ts');
  const fullPub = 'ab'.repeat(1952);
  const shortId = 'cd'.repeat(32);
  const raw: Parameters<typeof pageSession>[0] = fake({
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
  assert.equal((ps as unknown as { id?: string }).id, shortId);
  assert.equal((ps.identity as { id?: string }).id, shortId);
  assert.equal(ps.identity.publicKey, fullPub);
  assert.equal(ps.presence.self, shortId);
});

test('createProvisionalProcController auto-rebases stdin after a benign resize-only move, but refuses when output changed', async () => {
  const { createProvisionalProcController, processRefusal } = await import('../../docs/tutorial/shared/helpers/provisional-proc.ts');
  const makeProc = (step: number, stateRoot: string, stdout: string, rows = 24): ProcRecord => fake<ProcRecord>({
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
  });

  // Case 1: process advanced ONLY due to a resize (identical stdout/stderr/status/incarnation) -> auto-rebase!
  let current = makeProc(1, 'root-1', 'bc 1.08.2\n', 24);
  let submitCalls = 0;
  const rebasedRoots: number[] = [];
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
  const { srcTreeSignature } = await import('../../docs/tutorial/templates/desktop/live-preview.ts');
  let entries = [
    { path: '/src/index.html', kind: 'file', size: 120, version: 1 },
    { path: '/src/page.mjs', kind: 'file', size: 400, version: 1 },
  ];
  const os: PreviewOs = fake({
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
  const { srcTreeSignature } = await import('../../docs/tutorial/templates/desktop/live-preview.ts');
  let draftEntries: Array<{ path: string; kind: string; size: number; version: number }> = [];
  const os: PreviewOs = fake({
    file: () => ({ readText: async () => '' }),
    tree: (dir?: string) => ({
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
  const { diffLines, parseFileLocation, extractBuildErrorLocation, longestCommonPrefix } = await import('../../docs/tutorial/templates/desktop/diff-utils.ts');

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

test('shouldUpdateMountedWindow filters snapshot updates by relevant topics per window kind', async () => {
  const { shouldUpdateMountedWindow } = await import('../../docs/tutorial/templates/desktop/desktop-store.ts');

  const terminal = { kind: 'terminal', procTopic: 'proc-tree/sh-1', appName: null, isLocal: false };
  const tui = { kind: 'tui', procTopic: 'proc-tree/nano-1', appName: 'nano', isLocal: false };
  const explorer = { kind: 'file-explorer', procTopic: undefined, appName: null, isLocal: true };
  const preview = { kind: 'live-preview', procTopic: undefined, appName: null, isLocal: true };
  const procs = { kind: 'procs', procTopic: undefined, appName: null, isLocal: true };
  const browser = { kind: 'shared-browser', procTopic: undefined, appName: null, isLocal: true };
  const notebook = { kind: 'gui', procTopic: undefined, appName: 'notebook', isLocal: false };
  const chess = { kind: 'gui', procTopic: undefined, appName: 'chess', isLocal: false };

  // Null, undefined, or empty changedTopics always triggers an update (local UI sync / full refresh).
  for (const win of [terminal, tui, explorer, preview, procs, browser, notebook, chess]) {
    assert.equal(shouldUpdateMountedWindow(win, null), true);
    assert.equal(shouldUpdateMountedWindow(win, undefined), true);
    assert.equal(shouldUpdateMountedWindow(win, new Set()), true);
    assert.equal(shouldUpdateMountedWindow(win, new Set(['wm'])), true, 'wm updates every window');
  }

  // Unrelated process tree change: skips terminal/tui/explorer/preview/browser/chess/notebook, updates matching procTopic & procs.
  const otherTree = new Set(['proc-tree/other-9']);
  assert.equal(shouldUpdateMountedWindow(terminal, otherTree), false);
  assert.equal(shouldUpdateMountedWindow(tui, otherTree), false);
  assert.equal(shouldUpdateMountedWindow(explorer, otherTree), false);
  assert.equal(shouldUpdateMountedWindow(preview, otherTree), false);
  assert.equal(shouldUpdateMountedWindow(browser, otherTree), false);
  assert.equal(shouldUpdateMountedWindow(notebook, otherTree), false);
  assert.equal(shouldUpdateMountedWindow(chess, otherTree), false);
  assert.equal(shouldUpdateMountedWindow(procs, otherTree), true);

  // Matching procTopic updates only the attached window (and Process Manager).
  assert.equal(shouldUpdateMountedWindow(tui, new Set(['proc-tree/nano-1'])), true);
  assert.equal(shouldUpdateMountedWindow(terminal, new Set(['proc-tree/sh-1'])), true);
  assert.equal(shouldUpdateMountedWindow(tui, new Set(['proc-tree/sh-1'])), false);

  // VFS change updates explorer, preview, and terminal, but skips unrelated tui/procs/browser/gui.
  const vfsChange = new Set(['vfs']);
  assert.equal(shouldUpdateMountedWindow(explorer, vfsChange), true);
  assert.equal(shouldUpdateMountedWindow(preview, vfsChange), true);
  assert.equal(shouldUpdateMountedWindow(terminal, vfsChange), true);
  assert.equal(shouldUpdateMountedWindow(tui, vfsChange), false);
  assert.equal(shouldUpdateMountedWindow(procs, vfsChange), false);
  assert.equal(shouldUpdateMountedWindow(browser, vfsChange), false);
  assert.equal(shouldUpdateMountedWindow(chess, vfsChange), false);

  // Journals & OS topic update terminal; notebook kernel tree updates notebook GUI.
  assert.equal(shouldUpdateMountedWindow(terminal, new Set(['os/journals'])), true);
  assert.equal(shouldUpdateMountedWindow(explorer, new Set(['os/journals'])), false);
  assert.equal(shouldUpdateMountedWindow(notebook, new Set(['proc-tree/nb-42'])), true);
  assert.equal(shouldUpdateMountedWindow(chess, new Set(['proc-tree/nb-42'])), false);
  assert.equal(shouldUpdateMountedWindow(browser, new Set(['browser'])), true);
  assert.equal(shouldUpdateMountedWindow(terminal, new Set(['browser'])), false);
});

test('localSandboxExtensions processRows short-circuits on scalar ProcRecord fingerprint before deep sameValue and still detects nested changes', async () => {
  const { localSandboxExtensions } = await import('../../docs/tutorial/shared/helpers/local-sandbox.ts');
  let currentProcs: Record<string, unknown> = {};
  const ext = localSandboxExtensions({
    app: fake({
      genesis: { domains: [{ domain: 'os', isDefaultDomain: true, topics: ['procs'] }] },
      async branch() {
        return {
          async submit() {
            return { accepted: true, outcomes: [{ outcome: 'accepted' }], states: { procs: { procs: currentProcs } } };
          },
          async close() {},
        };
      },
    }),
  });
  try {
    const makeProc = (overrides: Record<string, unknown> = {}, onDeepRead = () => {}) => {
      const obj = {
        pid: 'p1',
        step: 1,
        stateRoot: 'root-1',
        checkpointRoot: 'ckpt-1',
        status: 'waiting',
        stdout: 'hi',
        stdoutBytes: 2,
        stderr: '',
        stderrBytes: 0,
        ...overrides,
      };
      Object.defineProperty(obj, 'permissions', {
        enumerable: true,
        get() {
          onDeepRead();
          return overrides.permissions ?? { compute: 'owner' };
        },
      });
      return obj;
    };

    // Baseline submit (processBase: null) establishes the baseline token.
    currentProcs = { p1: makeProc() };
    const r0 = (await ext.methods['sandbox.submit']({
      domain: 'os',
      updates: [{ topic: 'procs', command: 'step', input: { command: 'step', arguments: {} } }],
      processBase: null,
    })) as { processRows: Array<unknown[]>; processToken: string };
    assert.equal(r0.processRows.length, 1);
    assert.equal(r0.processRows[0].length, 2);

    // Unchanged ProcRecord emits compact `[pid]` delta row.
    currentProcs = { p1: makeProc() };
    const r1 = (await ext.methods['sandbox.submit']({
      domain: 'os',
      updates: [{ topic: 'procs', command: 'step', input: { command: 'step', arguments: {} } }],
      processBase: r0.processToken,
    })) as { processRows: Array<unknown[]>; processToken: string };
    assert.deepEqual(r1.processRows, [['p1']]);

    // Scalar fingerprint differences (`status`, `stateRoot`, `stdoutBytes`, `stderrBytes`, `step`)
    // must short-circuit BEFORE recursing into `permissions`.
    let token = r1.processToken;
    const cases: [string, Record<string, unknown>][] = [
      ['status', { status: 'exited' }],
      ['stateRoot', { status: 'exited', stateRoot: 'root-2' }],
      ['stdoutBytes', { status: 'exited', stateRoot: 'root-2', stdoutBytes: 9 }],
      ['stderrBytes', { status: 'exited', stateRoot: 'root-2', stdoutBytes: 9, stderrBytes: 4 }],
      ['step', { status: 'exited', stateRoot: 'root-2', stdoutBytes: 9, stderrBytes: 4, step: 2 }],
    ];
    for (const [label, patch] of cases) {
      let deepReads = 0;
      currentProcs = { p1: makeProc(patch, () => { deepReads++; }) };
      const res = (await ext.methods['sandbox.submit']({
        domain: 'os',
        updates: [{ topic: 'procs', command: 'step', input: { command: 'step', arguments: {} } }],
        processBase: token,
      })) as { processRows: Array<unknown[]>; processToken: string };
      assert.equal(deepReads, 0, `${label} diff must short-circuit before deep sameValue`);
      assert.equal(res.processRows[0].length, 2, `${label} diff must emit updated row`);
      token = res.processToken;
    }

    // Regression check: nested `permissions` change with identical scalar fingerprint MUST still be detected!
    currentProcs = {
      p1: makeProc({
        status: 'exited',
        stateRoot: 'root-2',
        stdoutBytes: 9,
        stderrBytes: 4,
        step: 2,
        permissions: { compute: 'writers' },
      }),
    };
    const rNested = (await ext.methods['sandbox.submit']({
      domain: 'os',
      updates: [{ topic: 'procs', command: 'setPermissions', input: { command: 'setPermissions', arguments: {} } }],
      processBase: token,
    })) as unknown as { processRows: Array<[string, { permissions?: unknown }]>; processToken: string };
    assert.equal(rNested.processRows[0].length, 2, 'nested mutation without scalar diff must still be emitted');
    assert.deepEqual(rNested.processRows[0][1].permissions, { compute: 'writers' });
  } finally {
    await ext.close();
  }
});
