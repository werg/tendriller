import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync } from 'node:fs';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runAgent } from '../lib/agent.mjs';
import { ownedTempDir, tempDir } from '../../../scripts/test/helpers/temp-dir.mjs';
import { fake } from '../../../scripts/test/helpers/fake.mjs';

const PAGE = 'aaaaaaaaaaaa';
/** @typedef {import('../lib/agent.mjs').Client} Client */
/** @typedef {import('../lib/agent.mjs').PageOwner} PageOwner */

/**
 * @param {{ removed?: boolean, admit?: () => unknown }} [options]
 */
function fixture({ removed = false, admit = () => { throw Object.assign(Error('admission refused'), { code: 'SUPERVISOR_PAGE_EXISTS' }); } } = {}) {
  const events = [], reports = [], stop = new AbortController();
  const sessionStop = new AbortController();
  const owner = { session: { signal: sessionStop.signal, describe: async () => ({ id: 'fixture', version: '1' }), onStatus: () => () => true,
    async *changes() { await new Promise(resolve => sessionStop.signal.addEventListener('abort', resolve, { once: true })); } },
    async close() { events.push('owner-closed'); sessionStop.abort(); } };
  const supervisor = { socketPath: '/tmp/fixture.sock',
    addPage: async (id, value) => { events.push(['addPage', id, value === owner]); return admit(); },
    removePage: async id => { events.push(['removePage', id]); return removed; },
    close: async () => { events.push('supervisor-closed'); } };
  const hub = { events: () => () => true, onStatus: () => () => true, connect() {}, close() { events.push('hub-closed'); } };
  const client = { hub, pages: { all: async function* () { yield { id: PAGE }; } }, close() {} };
  /** @type {import('../lib/workspace.mjs').Workspace} */ // a partial fake: what the agent program reads
  const workspace = fake({ root: '/w', paths: { owner: '/tmp/fixture-owner', pages: '/nonexistent-pages' }, config: { agent: { id: 'ag_fixture' } },
    client: async () => /** @type {Client} */ (fake(client)), attachBinding: async () => ({ id: 'terminal', token: 'td_n_' + 'a'.repeat(64) }),
    pages: async () => [{ id: PAGE, slug: 'notes', initialized: true, module: true }],
    pageContext: async () => ({}), pageModule: async () => ({ openPage: async () => /** @type {PageOwner} */ (fake(owner)) }) });
  const running = runAgent(workspace, { signal: stop.signal, report: value => reports.push(value), openOwnerSupervisor: async () => fake(supervisor) });
  return { events, reports, stop, running, owner };
}
const until = async (predicate, label) => { for (let i = 0; i < 200; i++) { if (predicate()) return; await new Promise(resolve => setTimeout(resolve, 10)); } assert.fail(label); };

test('a page whose supervisor admission fails closes the owner it opened when removePage finds nothing to remove', async () => {
  const f = fixture({ removed: false });
  await until(() => f.reports.some(value => value.state === 'page_failed'), 'the failed admission is reported');
  assert.equal(f.reports.find(value => value.state === 'page_failed').code, 'SUPERVISOR_PAGE_EXISTS');
  assert.deepEqual(f.events.filter(value => Array.isArray(value)), [['addPage', PAGE, true], ['removePage', PAGE]]);
  assert.equal(f.events.filter(value => value === 'owner-closed').length, 1, 'the opened owner is closed exactly once, never leaked');
  f.stop.abort(); await f.running;
  assert.equal(f.events.filter(value => value === 'owner-closed').length, 1);
  assert(f.events.includes('supervisor-closed') && f.events.includes('hub-closed'));
});

test('when the supervisor already removed the failed page it owns the close, so the agent does not close the owner twice', async () => {
  const f = fixture({ removed: true });
  await until(() => f.reports.some(value => value.state === 'page_failed'), 'the failed admission is reported');
  assert.equal(f.events.filter(value => value === 'owner-closed').length, 0);
  f.stop.abort(); await f.running;
});

// A joined page opened without a local scaffold has no application definition
test('a page opened without an application definition runs, and names none', async () => {
  const f = fixture({ admit: () => ({ publicKey: 'b'.repeat(3904), applicationId: 'c'.repeat(64) }) });
  await until(() => f.reports.some(value => value.state === 'running' || value.state === 'page_failed'), 'the page is reported');
  const running = f.reports.find(value => value.state === 'running');
  assert.ok(running);
  assert.equal(running.definition, undefined);
  f.stop.abort(); await f.running;
  assert.equal(f.reports.some(value => value.state === 'page_failed'), false);
});

// A real temporary private root and real recursive file watching: registering a page or writing its
// initialization marker (`npm run init`) must be discovered by the running agent program without a restart, and
// nothing is opened (no device, page context or module) until the page is initialized.
test('the agent discovers a newly registered page and its later initialization marker without a restart, then disposes its watch', async t => {
  const secret = ownedTempDir('agent-watch-'), sessionStop = new AbortController();
  t.after(() => rm(secret, { recursive: true, force: true }));
  const registered = [], reports = [], opened = [], calls = { pages: 0, contexts: 0, modules: 0, addPage: [] }, stop = new AbortController();
  const pageDirectory = id => join(secret, 'pages', id);
  const owner = { session: { signal: sessionStop.signal, definition: { id: 'fixture', version: '1' }, onStatus: () => () => true,
    async *changes() { await new Promise(resolve => sessionStop.signal.addEventListener('abort', resolve, { once: true })); } },
  async close() { opened.push('owner-closed'); sessionStop.abort(); } };
  const supervisor = { socketPath: '/tmp/fixture.sock', addPage: async id => { calls.addPage.push(id); return { publicKey: 'b'.repeat(3904), applicationId: 'c'.repeat(64) }; },
    // The real supervisor closes the owner it admitted when the page is removed.
    removePage: async () => { await owner.close(); return true; }, close: async () => {} };
  const client = { hub: { events: () => () => true, onStatus: () => () => true, connect() {}, close() {} },
    pages: { all: async function* () { for (const page of registered) yield { id: page.id }; } }, close() {} };
  /** @type {import('../lib/workspace.mjs').Workspace} */ // a partial fake: what the agent program reads
  const workspace = fake({ root: '/w', paths: { owner: '/tmp/fixture-owner', secret, pages: join(secret, 'pages') }, config: { agent: { id: 'ag_fixture' } },
    client: async () => /** @type {Client} */ (fake(client)), attachBinding: async () => ({ id: 'terminal', token: 'td_n_' + 'a'.repeat(64) }),
    async pages() { calls.pages++; return registered.map(page => ({ ...page, module: true, initialized: existsSync(join(pageDirectory(page.id), 'initialized.json')) })); },
    async pageContext() { calls.contexts++; return {}; }, async pageModule() { calls.modules++; return { openPage: async () => /** @type {PageOwner} */ (fake(owner)) }; } });
  // Start with no page directory and no registered page at all.
  assert.equal(existsSync(join(secret, 'pages')), false);
  const running = runAgent(workspace, { signal: stop.signal, report: value => reports.push(value), openOwnerSupervisor: async () => fake(supervisor) });
  await until(() => reports.some(value => value.running === true), 'the agent program started with no pages');
  assert.equal(reports.filter(value => value.page).length, 0);
  // Register a new page: only its private page record appears, exactly like `tendril page new`.
  const id = 'bbbbbbbbbbbb';
  await mkdir(pageDirectory(id), { recursive: true });
  registered.push({ id, slug: 'late' });
  await writeFile(join(pageDirectory(id), 'page.json'), JSON.stringify({ schemaVersion: 1, id }), { mode: 0o600 });
  await until(() => reports.some(value => value.state === 'awaiting_initialization' && value.page === id), 'the new page is reported as awaiting initialization');
  assert.deepEqual({ contexts: calls.contexts, modules: calls.modules, addPage: calls.addPage }, { contexts: 0, modules: 0, addPage: [] },
    'an uninitialized page opens no page context, module, device or owner');
  // `npm run init` writes the marker; the running agent opens the page without restarting.
  await writeFile(join(pageDirectory(id), 'initialized.json'), JSON.stringify({ creator: 'agent' }), { mode: 0o600 });
  await until(() => reports.some(value => value.state === 'running' && value.page === id), 'the initialized page opens in the same agent program');
  assert.deepEqual(calls.addPage, [id]);
  assert.equal(calls.contexts, 1); assert.equal(calls.modules, 1);
  assert.equal(reports.filter(value => value.running === true).length, 1, 'no restart: one start report only');
  // Shutdown disposes the file subscription: later page records are never rediscovered.
  stop.abort(); await running;
  assert(opened.includes('owner-closed'));
  const pagesAfterStop = calls.pages, reportsAfterStop = reports.length;
  const other = 'cccccccccccc'; await mkdir(pageDirectory(other), { recursive: true });
  registered.push({ id: other, slug: 'after-stop' });
  await writeFile(join(pageDirectory(other), 'page.json'), '{}'); await writeFile(join(pageDirectory(other), 'initialized.json'), '{}');
  await new Promise(resolve => setTimeout(resolve, 800));
  assert.equal(calls.pages, pagesAfterStop, 'no rescan after shutdown');
  assert.equal(reports.length, reportsAfterStop, 'nothing is reported after shutdown');
  assert.deepEqual(calls.addPage, [id]);
});

// #167: `tendril agent run` opens every initialized page at once. Each page context reads the
// shared signing key once, and each page opens its own exclusively locked log store.
test('two pages start (and restart) under one agent program without a busy shared signer or page store', async t => {
  const { openWorkspace, openSharedSigner, openAgentWrapKeys } = await import('../lib/workspace.mjs');
  const { NativeBytesStore } = await import('@chronolog/peer-session/native');
  const root = tempDir(t, 'agent-two-pages-');
  const agentDir = join(root, '.tendriller/agent');
  await mkdir(agentDir, { recursive: true });
  const signer = await openSharedSigner(join(agentDir, 'signing-key.json'), { create: true });
  const wrap = await openAgentWrapKeys(join(agentDir, 'wrap-key.json'), { create: true });
  const agent = { id: 'ag_' + 'a'.repeat(26), handle: 'atlas', bio: '' };
  await writeFile(join(root, 'tendriller.json'), JSON.stringify({ schemaVersion: 1, service: 'https://service.example', agent, pages: {} }));
  await writeFile(join(agentDir, 'credential.json'), JSON.stringify({ schemaVersion: 1, service: 'https://service.example', agent,
    token: 'ta_' + 'a'.repeat(32), publicKey: signer.publicKey, wrapKey: wrap.publicKey }));
  const ids = ['bbbbbbbbbbbb', 'cccccccccccc'];

  const start = async () => {
    const ws = await openWorkspace({ root });
    const reports = [], stop = new AbortController(), devices = [];
    const supervisor = { socketPath: '/tmp/fixture.sock', addPage: async () => ({ publicKey: signer.publicKey, applicationId: 'c'.repeat(64) }),
      removePage: async () => false, close: async () => {} };
    const client = { hub: { events: () => () => true, onStatus: () => () => true, connect() {}, close() {} },
      pages: { all: async function* () { for (const id of ids) yield { id }; } }, close() {} };
    /** @type {import('../lib/workspace.mjs').Workspace} */ // a partial fake: what the agent program reads
    const workspace = fake({ root, paths: { ...ws.paths, owner: join(root, '.tendriller/agent/owner') }, config: ws.config,
      client: async () => /** @type {Client} */ (fake(client)), attachBinding: async () => ({ id: 'terminal', token: 'td_n_' + 'a'.repeat(64) }),
      pages: async () => ids.map((id, index) => ({ id, slug: `page-${index}`, initialized: true, module: true })),
      // The real context reads the shared signer and wrap keys; the page opens its own log store.
      async pageContext(slug) {
        const [shared] = await Promise.all([ws.signer(), ws.wrapKeys()]);
        await mkdir(join(root, '.tendriller/pages', slug), { recursive: true });
        return { signer: shared, devicePath: join(root, '.tendriller/pages', slug, 'log.sqlite') };
      },
      pageModule: async ({ slug }) => ({ openPage: async ({ signer: shared, devicePath }) => {
        const store = await NativeBytesStore.open(devicePath);
        devices.push(store);
        const sessionStop = new AbortController();
        return { session: { signal: sessionStop.signal, applicationId: `${shared.publicKey.slice(0, 8)}-${slug}`, definition: { id: 'fixture', version: '1' }, onStatus: () => () => true,
          async *changes() { await new Promise(resolve => sessionStop.signal.addEventListener('abort', resolve, { once: true })); } },
        async close() { sessionStop.abort(); await store.close(); } };
      } }) });
    const running = runAgent(workspace, { signal: stop.signal, report: value => reports.push(value), openOwnerSupervisor: async () => fake(supervisor) });
    try {
      await until(() => ids.every(id => reports.some(value => value.state === 'running' && value.page === id)) || reports.some(value => value.state === 'page_failed'), 'both pages settle');
      assert.deepEqual(reports.filter(value => value.state === 'page_failed' || value.state === 'page_retry'), [], 'no spurious page failure or retry');
      assert.equal(new Set(await Promise.all([ws.signer(), ws.signer()])).size, 1, 'one shared signer read');
    } finally { stop.abort(); await running; }
  };
  await start();
  await start(); // clean restart of the same workspace
});

test('runAgent deduplicates identical page status ticks while reporting real state transitions', async t => {
  const { openWorkspace, openSharedSigner, openAgentWrapKeys } = await import('../lib/workspace.mjs');
  const root = tempDir(t, 'tendril-agent-dedup-');
  const agentDir = join(root, '.tendriller/agent');
  await mkdir(agentDir, { recursive: true });
  const signer = await openSharedSigner(join(agentDir, 'signing-key.json'), { create: true });
  const wrap = await openAgentWrapKeys(join(agentDir, 'wrap-key.json'), { create: true });
  const agent = { id: 'ag_' + 'a'.repeat(26), handle: 'atlas', bio: '' };
  await writeFile(join(root, 'tendriller.json'), JSON.stringify({ schemaVersion: 1, service: 'https://service.example', agent, pages: {} }));
  await writeFile(join(agentDir, 'credential.json'), JSON.stringify({ schemaVersion: 1, service: 'https://service.example', agent,
    token: 'ta_' + 'a'.repeat(32), publicKey: signer.publicKey, wrapKey: wrap.publicKey }));

  const ws = await openWorkspace({ root });
  const id = 'dddddddddddd';
  const reports = [], stop = new AbortController();
  let emitStatus = null;
  const supervisor = { socketPath: '/tmp/fixture-dedup.sock', addPage: async () => ({ publicKey: signer.publicKey, applicationId: 'd'.repeat(64) }),
    removePage: async () => false, close: async () => {} };
  const client = { hub: { events: () => () => true, onStatus: () => () => true, connect() {}, close() {} },
    pages: { all: async function* () { yield { id }; } }, close() {} };
  /** @type {import('../lib/workspace.mjs').Workspace} */ // a partial fake: what the agent program reads
  const workspace = fake({ root, paths: { ...ws.paths, owner: join(root, '.tendriller/agent/owner') }, config: ws.config,
    client: async () => /** @type {Client} */ (fake(client)), attachBinding: async () => ({ id: 'terminal', token: 'td_n_' + 'a'.repeat(64) }),
    pages: async () => [{ id, slug: 'steady', initialized: true, module: true }],
    pageContext: async () => ({ signer: await ws.signer(), page: { directory: join(root, '.tendriller/pages', id) } }),
    pageModule: async () => ({ openPage: async () => {
      const sessionStop = new AbortController();
      return {
        session: {
          signal: sessionStop.signal, applicationId: 'd'.repeat(64), definition: { id: 'fixture', version: '1' },
          onStatus: fn => { emitStatus = fn; return () => { emitStatus = null; }; },
          async *changes() { await new Promise(resolve => sessionStop.signal.addEventListener('abort', resolve, { once: true })); },
        },
        async close() { sessionStop.abort(); },
      };
    } }) });

  const running = runAgent(workspace, { signal: stop.signal, report: value => reports.push(value), openOwnerSupervisor: async () => fake(supervisor) });
  try {
    await until(() => typeof emitStatus === 'function', 'status listener attached');
    emitStatus({ canAuthorData: true, keyState: 'ready', database: 'ready' });
    emitStatus({ canAuthorData: true, keyState: 'ready', database: 'ready' });
    emitStatus({ canAuthorData: true, keyState: 'ready', database: 'ready' });
    emitStatus({ canAuthorData: false, keyState: 'awaiting-keys', database: 'ready' });
    emitStatus({ canAuthorData: false, keyState: 'awaiting-keys', database: 'ready' });
    emitStatus({ canAuthorData: true, keyState: 'ready', database: 'ready' });
    const statusReports = reports.filter(r => r.page === id && 'canAuthor' in r);
    assert.deepEqual(statusReports.map(r => [r.canAuthor, r.keyState]), [
      [true, 'ready'],
      [false, 'awaiting-keys'],
      [true, 'ready'],
    ]);
  } finally { stop.abort(); await running; }
});

test('a browser-first page awaiting owner log creation reports awaiting_owner_init without page_failed faults', async () => {
  const reports = [], stop = new AbortController();
  const supervisor = { socketPath: '/tmp/fixture-bf.sock', addPage: async () => ({ publicKey: 'b'.repeat(3904), applicationId: 'c'.repeat(64) }),
    removePage: async () => false, close: async () => {} };
  const hub = { events: () => () => true, onStatus: () => () => true, connect() {}, close() {} };
  const client = { hub, pages: { all: async function* () { yield { id: PAGE }; } }, close() {} };
  /** @type {import('../lib/workspace.mjs').Workspace} */ // a partial fake: what the agent program reads
  const workspace = fake({ root: '/w', paths: { owner: '/tmp/fixture-owner', pages: '/nonexistent-pages' }, config: { agent: { id: 'ag_fixture' } },
    client: async () => /** @type {Client} */ (fake(client)), attachBinding: async () => ({ id: 'terminal', token: 'td_n_' + 'a'.repeat(64) }),
    pages: async () => [{ id: PAGE, slug: 'recovery', initialized: true, module: true }],
    pageContext: async () => ({}),
    pageModule: async () => ({
      openPage: async () => { throw Object.assign(Error('Open from the owner browser first'), { code: 'RECOVERY_OWNER_MUST_CREATE_LOG' }); },
    }) });
  const running = runAgent(workspace, { signal: stop.signal, report: value => reports.push(value), openOwnerSupervisor: async () => fake(supervisor) });
  try {
    await until(() => reports.some(value => value.state === 'awaiting_owner_init'), 'awaiting_owner_init is reported');
    assert.equal(reports.some(value => value.state === 'page_failed'), false, 'must not emit critical page_failed fault');
    assert.equal(reports.some(value => value.state === 'page_retry'), false, 'must not emit noisy page_retry event');
    const notice = reports.find(value => value.state === 'awaiting_owner_init');
    assert.equal(notice.code, 'RECOVERY_OWNER_MUST_CREATE_LOG');
    assert.match(notice.next, /owner/i);
  } finally { stop.abort(); await running; }
});
