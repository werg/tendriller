import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { build } from '../../lib/esbuild.mjs';

/** The page runtime's stand-in: any member left out, each one given typed as the runtime's.
 * @typedef {import('../helpers/fake.mjs').Fake<NonNullable<Window['tendril']>>} FakeRuntime */

// Globals of the page under test, named only inside page.evaluate callbacks.

var FixtureTransport, FixtureUpdates;

// The actual docs/tutorial inventory page, helpers and DOM in Chromium. The deterministic boundary is the browser owner:
// a fixture implementing the current public session surface (identity, status/onStatus, readView/onChange, command,
// operations.get/retry/subscribe) over a tiny in-page inventory table. No SQL engine, RTC, host, finality provider or
// native participant is claimed; this proves the page itself starts, installs its live view and retries stored work.
// The page's startup runs as real module code, so an unbound identifier in it surfaces here as "Local opening failed".
// Run: node --test scripts/test/browser/inventory-submission.test.mjs
const root = fileURLToPath(new URL('../../../', import.meta.url));
const session = root + 'node_modules/@chronolog/peer-session/index.mjs';

async function bundles() {
  const updates = await build({ entryPoints: [root + 'runtime/src/updates.ts'], bundle: true, write: false, format: 'iife', globalName: 'FixtureUpdates',
    plugins: [{ name: 'publication-notices', setup(builder) {
      builder.onResolve({ filter: /contract\/publication-watch\.mjs$/ }, () => ({ path: 'watch', namespace: 'fixture-watch' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture-watch' }, () => ({ contents: `export function watchPublicationUpdates({onCurrent}) { window.fixturePublicationNotice = onCurrent; return {close(){}}; }` }));
    } }] });
  const transport = await build({ entryPoints: [root + 'runtime/src/transport.ts'], bundle: true, write: false, format: 'iife', globalName: 'FixtureTransport',
    plugins: [{ name: 'public-transport', setup(builder) {
      builder.onResolve({ filter: /session\/transport-diagnostics\.mjs$/ }, () => ({ path: root + 'dist/sdk/session/transport-diagnostics.mjs' }));
    } }] });
  const page = await build({ entryPoints: [root + 'test/fixtures/templates/inventory/page.mjs'], bundle: true, write: false, format: 'esm', platform: 'browser',
    plugins: [{ name: 'current-contract-fixture', setup(builder) {
      builder.onResolve({ filter: /^@tendriller\/core\/(log-forks|browser-forks|home-link)$/ }, args => ({ path: root + 'dist/sdk/session/' + args.path.split('/').at(-1) + '.mjs' }));
      builder.onResolve({ filter: /^@tendriller\/kit(\/.*)?$/ }, args => {
        const sub = args.path.slice('@tendriller/kit'.length);
        const mapped = !sub ? 'index.mjs' : sub === '/starter-bar' ? 'ui/public-starter-bar.mjs' : `${sub.slice(1)}.mjs`;
        return { path: root + 'docs/tutorial/shared/' + mapped };
      });
      builder.onResolve({ filter: /^@tendriller\/core\/browser-owner$/ }, args => ({ path: args.path, namespace: 'fixture' }));
      builder.onResolve({ filter: /^@tendriller\/core\/authority$/ }, () => ({ path: root + 'contract/authority.mjs' }));
      // The real peer-session view store and live view; only the backend registration is a no-op.
      builder.onResolve({ filter: /^@chronolog\/peer-session(\/browser)?$/ }, args => ({ path: args.path, namespace: 'fixture-session' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture-session' }, () => ({ resolveDir: root, contents:
        `export * from ${JSON.stringify(session)}; export const createApplicationBackend = () => ({});
         export { createIndexedDbSnapshotStorage, persistentStorageState } from ${JSON.stringify(root + 'node_modules/@chronolog/peer-session/browser.mjs')};` }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `
        export async function openBrowserOwner({ context }) {
          const author = 'b'.repeat(64), applicationId = 'c'.repeat(64);
          // Durable across reloads like the retained owner profile: operations and the derived inventory.
          const store = JSON.parse(localStorage.getItem('fixture-store') || '{"ops":[],"version":0,"initialized":false,"stock":{},"transfers":[]}');
          const persist = () => localStorage.setItem('fixture-store', JSON.stringify(store));
          // A device whose history is current: zero bins may then claim an empty inventory.
          const status = { canAuthor: true, phase: 'ready', database: 'ready', connectedPeers: 0, pendingOperations: 0, materializationError: null, extensions: { history: sessionStorage.getItem('fixture-history') || 'current' } };
          const statusListeners = new Set(), changeListeners = new Set(), factListeners = new Set(), calls = [];
          const mode = { beforeSave: false, hold: false };
          const held = [];
          const emitStatus = () => { for (const fn of [...statusListeners]) fn({ ...status }); };
          const revision = () => ({ digest: 'revision-' + store.version, evidence: 'e'.repeat(32) });
          const changed = () => { for (const fn of [...changeListeners]) fn({ kind: 'materialized', revision: revision(), changedTopics: [] }); for (const fn of [...factListeners]) fn(); };
          const find = id => store.ops.find(op => op.operationId === id || op.opId === id);
          const inspection = op => ({ applicationId, author, authorTimestampMs: '1000', opId: op.opId, operationId: op.operationId,
            stored: true, pending: null, materialized: op.materialized ? { opId: op.opId, revision: revision(), failingStatementIndex: null, ...op.materialized } : null,
            finalized: false, excluded: false });
          const handle = op => ({ id: op.opId, operationId: op.operationId, stored: true, inspect: () => inspection(op) });
          // A tiny deterministic domain: only the commands the page issues in these scenarios.
          const run = op => {
            if (op.name === 'initialize') { store.initialized = true; store.stock = { destination: 0, source: 10 }; op.materialized = { outcome: 'accepted', rejectionCode: null }; }
            else if (op.name === 'addBin') { store.stock[op.input.id] = op.input.units; op.materialized = { outcome: 'accepted', rejectionCode: null }; }
            else if (op.name === 'transfer') {
              const { from, to, units, expectedSource, expectedDestination, transferId } = op.input;
              const ok = store.initialized && store.stock[from] === expectedSource && store.stock[to] === expectedDestination && store.stock[from] >= units;
              op.materialized = ok ? { outcome: 'accepted', rejectionCode: null } : { outcome: 'rejected', rejectionCode: 'balance_changed' };
              if (ok) { store.stock[from] -= units; store.stock[to] += units; store.transfers.push({ id: transferId, source: from, destination: to, units }); }
            } else op.materialized = { outcome: 'rejected', rejectionCode: 'unsupported_fixture_command' };
          };
          const owner = { applicationId, historyId: 'history', identity: { publicKey: author },
            extensions: { async call(name) { if (name !== 'admission.state') throw Error('Unsupported fixture action ' + name);
              // The owner's admission controller state for an admitted creator device (devices view input).
              return { phase: 'admitted', publicKey: author, wrapKey: 'd'.repeat(2368), subject: 'device', mode: 'attested', accounts: ['acct_owner'], ownerGrant: { reader: true, writer: true, administrator: true }, epoch: 0, revision: 0,
                administrator: true, canAdmit: true, members: [{ publicKey: author, self: true, reader: true, writer: true, administrator: true, wrapKey: 'd'.repeat(2368), via: 'creator', subject: 'creator', label: 'Browser device' }],
                keyrings: [], pending: [], invites: [], notices: [], attestationExpiresAt: null, error: null }; },
              subscribe() { return () => {}; } },
            endpoint: { context },
            signals: { async send() {}, subscribe() { return { async *[Symbol.asyncIterator]() {} }; } }, signal: new AbortController().signal,
            get status() { return { ...status }; },
            onStatus(fn) { statusListeners.add(fn); fn({ ...status }); return () => statusListeners.delete(fn); },
            onChange(fn) { changeListeners.add(fn); return () => changeListeners.delete(fn); },
            async diagnostics() { return []; },
            async readView() {
              const viewRevision = revision();
              const inventory = store.initialized ? {
                stock: Object.entries(store.stock).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
                  .map(([id, units]) => ({ id, units })),
                transfers: [...store.transfers].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0).slice(0, 100)
                  .map(row => ({ id: row.id, from: row.source, to: row.destination, units: row.units })),
                columns: ['id', 'units', 'owner', '_last_op_id'],
                catalog: ['bin_grants', 'inventory', 'transfers'].map(name => ({ name, type: 'table' })),
                hasLabel: false,
              } : { stock: [], transfers: [], columns: [], catalog: [], hasLabel: false };
              // A held read has already captured its coherent revision and value; its reply is still crossing the Worker port.
              if (mode.hold) await new Promise(resolve => held.push(resolve));
              return { applicationId, revision: viewRevision, release() {},
                async query(topic, input) {
                  if (topic !== 'inventory' || input?.query !== 'inventory' || input.arguments !== null
                    || Object.keys(input).sort().join(',') !== 'arguments,query') throw Error('Unsupported fixture query route');
                  return structuredClone(inventory);
                } };
            },
            async command(name, input, options) {
              calls.push({ name, input, options });
              if (mode.beforeSave) throw Error('Intent retained but no stored acknowledgment');
              if (find(options.operationId)) throw Error('Duplicate operation ID: the original must be retried, not resubmitted');
              const op = { operationId: options.operationId, opId: 'p'.repeat(60) + String(store.ops.length).padStart(4, '0'), name, input };
              store.ops.push(op); run(op); store.version++; persist(); changed();
              return handle(op);
            },
            operations: {
              get: async id => { const op = find(id); return op ? handle(op) : null; },
              async retry(id) { calls.push({ retry: id }); const op = find(id); if (!op) throw Error('No such stored operation'); changed(); return handle(op); },
              subscribe({ operationId, signal }) {
                return { async *[Symbol.asyncIterator]() {
                  let dirty = true, wake; const listener = () => { dirty = true; wake?.(); }; factListeners.add(listener); signal?.addEventListener('abort', listener);
                  try { while (!signal?.aborted) { if (!dirty) await new Promise(resolve => { wake = resolve; }); if (signal?.aborted) break; dirty = false; const op = find(operationId); if (op) yield inspection(op); } }
                  finally { factListeners.delete(listener); signal?.removeEventListener('abort', listener); }
                } };
              },
            },
          };
          window.fixture = { calls, session: owner, store,
            canAuthor(value) { status.canAuthor = value; emitStatus(); }, peers(count) { status.connectedPeers = count; emitStatus(); },
            beforeSave(value) { mode.beforeSave = value; },
            history(value) { status.extensions = { history: value }; emitStatus(); },
            holdReads(value) { mode.hold = value; }, get heldReads() { return held.length; }, releaseHeld(index) { held[index](); }, refresh() { changed(); },
            // Bins another device already stored, as they arrive in a later round.
            peerBins() { store.initialized = true; store.stock = { destination: 0, source: 10 }; store.version++; persist(); changed(); },
            // A stored operation this browser has no local intent for, for example authored by another view or profile.
            seed(operationId, input) { const op = { operationId, opId: 'a'.repeat(60) + '0001', name: 'transfer', input }; store.ops.push(op); run(op); store.version++; persist(); changed(); },
          };
          return { session: owner, detach: async () => {}, suspend: async () => {}, resume: async () => {} };
        }
      ` }));
    } }] });
  return { updates: updates.outputFiles[0].text, transport: transport.outputFiles[0].text, page: page.outputFiles[0].text, html: await readFile(root + 'test/fixtures/templates/inventory/index.html') };
}

const built = await bundles();
const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://fixture').pathname;
  res.setHeader('Content-Type', path === '/page.mjs' ? 'text/javascript' : path === '/configuration.json' ? 'application/json' : 'text/html');
  res.end(path === '/page.mjs' ? built.page : path === '/configuration.json'
    ? JSON.stringify({ applicationId: 'c'.repeat(64), page_url: `http://127.0.0.1:${server.address().port}/` }) : built.html);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
test.after(async () => { await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
const url = `http://127.0.0.1:${server.address().port}/`;

async function open(t, context, { history = null } = {}) {
  context ??= await browser.newContext({ viewport: { width: 390, height: 844 } });
  t.after(() => context.close());
  const page = await context.newPage(), errors = [];
  if (history) await page.addInitScript(value => sessionStorage.setItem('fixture-history', value), history);
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  const runtimeFixture = () => {
    window.fixtureReloads = 0;
    window.fixtureUpdates = FixtureUpdates.watchPublicationUpdates({ base: '/', version: 1, publication: {} },
      { pinned: false, watch: true, reload: () => { window.fixtureReloads++; } });
    /** @type {FakeRuntime} */
    const runtime = { transport: FixtureTransport.createTransportBinding().api, application: { install() {} }, signals: { install() {} }, on: () => () => {},
      publication: { saveOffline: async () => ({ id: 'fixture-publication' }) }, ready() { window.tendrilReady = true; },
      sensors: { status: () => ({ active: [], pending: [] }), on: () => () => {}, stopAll: () => 0 } };
    window.tendril = /** @type {NonNullable<Window['tendril']>} */ (runtime);
  };
  await page.addInitScript({ content: built.updates + ';' + built.transport + ';(' + runtimeFixture.toString() + ')();' });
  await page.goto(url);
  return { page, errors, context };
}
// The page is ready only when its whole startup ran: the owner attached, diagnostics mounted, the live view installed and the
// runtime told it is ready. An enabled Save button alone proves none of that (a throwing startup can leave it enabled).
async function ready(page) {
  await page.waitForFunction(() => window.tendrilReady === true && window.fixture);
  await page.waitForFunction(() => document.querySelector('#session-status')?.dataset.ready === 'author');
}
const enabled = (page, selector) => page.locator(selector).isEnabled();
const diagnostics = page => page.evaluate(() => JSON.parse(document.getElementById('tendriller-diagnostics').textContent));
const summary = page => page.evaluate(() => { const d = document.querySelector('#summary').dataset; return `${d.bins ?? ''} bins · ${d.units ?? ''} units`; });
const units = (page, id) => page.locator(`#stock a.ds-item[data-ds-item="${id}"]`).textContent();
const developer = async page => { await page.evaluate(() => { location.hash = '#/system/developer'; }); await page.locator('#result').waitFor(); };
async function moveUnits(page, from, to, n) {
  await page.locator('#move').click();
  await page.locator('#from').fill(from); await page.locator('#to').fill(to); await page.locator('#units').fill(String(n));
  await page.locator('#review-balances').click();
  await page.locator('#transfer button[type=submit]').click();
}
async function initialize(page) {
  await page.waitForFunction(() => document.querySelector('#stock .ds-empty'));
  await page.locator('#stock').getByRole('button', { name: 'Create starter bins' }).click();
  await page.waitForFunction(() => document.querySelector('#summary').dataset.bins === '2');
}

test('the whole page startup runs: owner attached, diagnostics mounted, live view installed and no opening failure', { timeout: 30000 }, async t => {
  const { page, errors } = await open(t);
  await ready(page);
  assert.equal(await page.locator('#session-status').getAttribute('data-peers'), '0');
  assert.equal(await page.locator('#session-status').evaluate(node => node.closest('.banner').hidden), true, 'nothing to say while all is well');
  assert.equal(await page.locator('#tendriller-diagnostics-panel').count(), 1, 'the diagnostics panel is mounted by the page, not a bare identifier');
  const state = await diagnostics(page);
  assert.equal(state.localOwnerStatus, 'open');
  assert.deepEqual(state.sessionStatus, { phase: 'ready', canAuthor: true, connectedPeers: 0 });
  assert.equal(await page.locator('#public-key').inputValue(), 'b'.repeat(64));
  // Before the ordinary initialize transaction there are no tables yet: the empty state offers starter bins and adding stays available.
  await page.waitForFunction(() => document.querySelector('#summary').dataset.bins === '0');
  assert.match(await page.locator('#summary').textContent(), /0 bins · 0 total units/);
  assert.equal(await enabled(page, '#bin-form button[value=add]'), true);
  // The live view is installed, not just Save enabled: the stored DDL/DML transaction renders its rows.
  await initialize(page);
  assert.equal(await summary(page), '2 bins · 10 units');
  await developer(page);
  assert.match(await page.locator('#result').textContent(), /Stored locally: true/);
  assert.equal(await page.locator('#stock a.ds-item').count(), 2);
  assert.equal(await page.locator('#view-error').isHidden(), true);
  assert.deepEqual(errors, []);
});

for (const existing of [false, true]) {
  test(`a held pre-current empty read never claims zero bins; the post-current ${existing ? 'nonempty' : 'unchanged empty'} view settles`, { timeout: 30000 }, async t => {
    const { page, errors } = await open(t, undefined, { history: 'catching-up' });
    await ready(page);
    await page.waitForFunction(() => document.querySelector('#summary').dataset.bins === '0');
    assert.doesNotMatch(await page.locator('#summary').textContent(), /0 bins/, 'zero bins while catching up are not an empty inventory');
    await page.evaluate(() => { fixture.holdReads(true); fixture.refresh(); });
    await page.waitForFunction(() => fixture.heldReads === 1);
    await page.evaluate(existing => {
      // The first read already captured the older empty state. A later host round can be
      // current while its reply is still crossing the Worker port.
      if (existing) fixture.peerBins();
      fixture.history('current');
      fixture.releaseHeld(0);
    }, existing);
    await page.waitForFunction(() => fixture.heldReads === 2);
    assert.doesNotMatch(await page.locator('#summary').textContent(), /0 bins/, 'the pre-current read cannot claim an empty inventory');
    await page.evaluate(() => { fixture.holdReads(false); fixture.releaseHeld(1); });
    if (existing) await page.waitForFunction(() => document.querySelector('#summary').dataset.bins === '2');
    else await page.waitForFunction(() => /0 bins · 0 total units/.test(document.querySelector('#summary').textContent));
    assert.deepEqual(errors, []);
  });
}

test('a status callback after canAuthor toggles cannot abort startup, and the live view keeps rendering new work', { timeout: 30000 }, async t => {
  const { page, errors } = await open(t);
  await ready(page);
  await initialize(page);
  // Keys leave and return: every status callback updates the page, the diagnostics and the Save gate without throwing.
  await page.evaluate(() => fixture.canAuthor(false));
  await page.waitForFunction(() => document.querySelector('#session-status').textContent.includes('isn’t part of the inventory yet'));
  assert.equal(await enabled(page, '#bin-form button[value=add]'), false);
  assert.equal((await diagnostics(page)).sessionStatus.canAuthor, false);
  await page.evaluate(() => { fixture.canAuthor(true); fixture.peers(2); });
  await page.waitForFunction(() => document.querySelector('#session-status').dataset.peers === '2');
  assert.equal(await enabled(page, '#bin-form button[value=add]'), true);
  await moveUnits(page, 'source', 'destination', 2);
  await page.waitForFunction(() => document.querySelector('#stock a.ds-item[data-ds-item="source"]')?.textContent.includes('8 units'));
  assert.equal(await summary(page), '2 bins · 10 units');
  assert.match(await units(page, 'destination'), /2 units/);
  assert.equal(await page.locator('#receipts li').count(), 1);
  assert.match(await page.locator('#receipts').textContent(), /source → destination/);
  await developer(page);
  assert.match(await page.locator('#result').textContent(), /Materialized locally: accepted/);
  assert.deepEqual(errors, []);
});

test('retrying an inspected stored operation with no local intent re-offers the original and never throws or resubmits', { timeout: 30000 }, async t => {
  const { page, errors } = await open(t);
  await ready(page);
  await initialize(page);
  // Another view or profile stored this operation; this page has no draft or intent for it.
  const operationId = 'stored-elsewhere';
  await page.evaluate(id => fixture.seed(id, { transferId: 'receipt-elsewhere', from: 'source', to: 'destination', units: 1, expectedSource: 10, expectedDestination: 0 }), operationId);
  assert.equal(await page.evaluate(() => { for (const key of Object.keys(localStorage)) if (key.endsWith(':draft:intents') && key.includes('stored-elsewhere')) return true; return false; }), false);
  await developer(page);
  await page.locator('#op-id').fill(operationId);
  await page.waitForFunction(() => !document.querySelector('#retry').disabled);
  const before = await page.evaluate(() => fixture.calls.length);
  await page.locator('#retry').click();
  await page.waitForFunction(id => document.querySelector('#result').textContent.includes('Operation ' + id), operationId);
  const result = await page.locator('#result').textContent();
  assert.match(result, /Stored locally: true/);
  assert.match(result, /Op ID a{60}0001/);
  assert.doesNotMatch(result, /undefined|Cannot read|is not defined/);
  const calls = await page.evaluate(() => fixture.calls.slice(0));
  assert.deepEqual(calls.slice(before), [{ retry: operationId }], 'only the stored journal is asked to retry; no new command is submitted');
  assert.equal((await diagnostics(page)).lastStoredOperationId, operationId, 'diagnostics report the retried operation, not an undefined intent');
  assert.equal(await page.locator('#receipts li').count(), 1, 'the original receipt exists once');
  assert.deepEqual(errors, []);
});

test('an intent retained before any stored acknowledgment waits in Needs attention, survives reload and retries with its exact ID and input once', { timeout: 30000 }, async t => {
  const { page, errors } = await open(t);
  await ready(page);
  await initialize(page);
  await page.evaluate(() => fixture.beforeSave(true));
  await moveUnits(page, 'source', 'destination', 3);
  const item = page.locator('#outbox li[data-state="unsent"]');
  await item.waitFor();
  assert.match(await item.textContent(), /Move 3 units from “source” to “destination”/);
  assert.match(await item.textContent(), /Intent retained but no stored acknowledgment/);
  const first = (await page.evaluate(() => fixture.calls)).at(-1);
  const operationId = await item.getAttribute('data-operation-id');
  assert.equal(first.options.operationId, operationId);
  await page.reload();
  await ready(page);
  await item.waitFor();
  assert.equal(await item.getAttribute('data-operation-id'), operationId, 'the same original change waits after reload');
  assert.equal(await enabled(page, '#bin-form button[value=add]'), true, 'independent Save is not blocked by the uncertain operation');
  await page.evaluate(() => fixture.beforeSave(false));
  await page.locator(`#outbox [data-retry="${operationId}"]`).click();
  await page.waitForFunction(() => document.querySelector('#outbox').hidden);
  const retried = (await page.evaluate(() => fixture.calls)).filter(call => call.name === 'transfer');
  assert.equal(retried.length, 1, 'one submission on this reload: the exact retained intent');
  assert.equal(retried[0].options.operationId, operationId);
  assert.deepEqual(retried[0].input, first.input, 'the exact original input, with the same transfer receipt ID');
  assert.equal(await page.locator('#receipts li').count(), 1);
  await developer(page);
  await page.waitForFunction(id => document.querySelector('#result').textContent.includes('Operation ' + id) && document.querySelector('#result').textContent.includes('Materialized locally: accepted'), operationId);
  assert.deepEqual(errors, []);
});


test('saving a count clears the actual runtime draft guard and releases a deferred publication update', { timeout: 30000 }, async t => {
  const { page, errors } = await open(t);
  await ready(page); await initialize(page);
  await page.locator('#bin-id').fill('new-shelf');
  await page.locator('#bin-units').fill('7');
  await page.evaluate(() => window.fixturePublicationNotice({ current: 2 }));
  assert.equal(await page.evaluate(() => window.fixtureUpdates.phase), 'deferred');
  assert.equal(await page.evaluate(() => window.fixtureReloads), 0);
  await page.locator('#bin-form button[value=add]').click();
  await page.waitForFunction(() => window.fixtureReloads === 1).catch(async error => {
    t.diagnostic(JSON.stringify(await page.evaluate(() => ({ phase: window.fixtureUpdates.phase, reasons: window.fixtureUpdates.reasons, controls: [...document.querySelectorAll('#bin-form input')].map(found => { const e = /** @type {HTMLInputElement} */ (/** @type {Element} */ (found)); return { id: e.id, value: e.value, defaultValue: e.defaultValue }; }), result: document.querySelector('#result')?.textContent }))));
    throw error;
  });
  assert.match(await units(page, 'new-shelf'), /7 units/);
  assert.equal(await page.locator('#bin-id').inputValue(), '');
  assert.equal(await page.locator('#bin-units').inputValue(), '0');
  assert.deepEqual(errors, []);
});
