import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { build } from '../../lib/esbuild.mjs';
import { closeAppSheet, measureDetailNavigation } from '../../harness/detail-navigation.mjs';
import { createRuntime, EXECUTORS } from '../../../test/chaos/driver.mjs';
import { waitFor } from '../../harness/wait-for.mjs';

/** The page runtime's stand-in: any member left out, each one given typed as the runtime's.
 * @typedef {import('../helpers/fake.mjs').Fake<NonNullable<Window['tendril']>>} FakeRuntime */

// Globals of the page under test, named only inside page.evaluate callbacks.
var FixtureTransport, tendril;

// The actual docs/tutorial page, helpers and DOM in Chromium. Deterministic session boundary: the browser owner is a
// fixture implementing the current public session surface (identity, status/onStatus, readView/onChange,
// command, operations.get/retry/subscribe). No RTC, host, finality provider or native participant is claimed.
// Run: node --test scripts/test/browser/starter-submission.test.mjs
const root = fileURLToPath(new URL('../../../', import.meta.url));
const session = root + 'node_modules/@chronolog/peer-session/index.mjs';

async function bundles() {
  // The real runtime registration binding over the built public transport observer, so additions to the page
  // contract cannot disappear into a stub.
  const transport = await build({ entryPoints: [root + 'runtime/src/transport.ts'], bundle: true, write: false, format: 'iife', globalName: 'FixtureTransport',
    plugins: [{ name: 'public-transport', setup(builder) {
      builder.onResolve({ filter: /session\/transport-diagnostics\.mjs$/ }, () => ({ path: root + 'dist/sdk/session/transport-diagnostics.mjs' }));
    } }] });
  const page = await build({ entryPoints: [root + 'docs/tutorial/templates/notes/page.mjs'], bundle: true, write: false, format: 'esm', platform: 'browser',
    plugins: [{ name: 'current-contract-fixture', setup(builder) {
      builder.onResolve({ filter: /^@tendriller\/core\/(log-forks|browser-forks|home-link)$/ }, args => ({ path: root + 'dist/sdk/session/' + args.path.split('/').at(-1) + '.mjs' }));
      builder.onResolve({ filter: /^@tendriller\/kit(\/.*)?$/ }, args => {
        const sub = args.path.slice('@tendriller/kit'.length);
        const mapped = !sub ? 'index.mjs' : sub === '/starter-bar' ? 'ui/public-starter-bar.mjs' : `${sub.slice(1)}.mjs`;
        return { path: root + 'docs/tutorial/shared/' + mapped };
      });
      builder.onResolve({ filter: /^@tendriller\/core\/browser-owner$/ }, args => ({ path: args.path, namespace: 'fixture' }));
      builder.onResolve({ filter: /^@tendriller\/core\/authority$/ }, () => ({ path: root + 'contract/authority.mjs' }));
      // The real peer-session view store, live view and domain definitions; only the backend registration is a no-op.
      builder.onResolve({ filter: /^@chronolog\/peer-session(\/browser)?$/ }, args => ({ path: args.path, namespace: 'fixture-session' }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture-session' }, () => ({ resolveDir: root, contents:
        `export * from ${JSON.stringify(session)}; export const createApplicationBackend = () => ({});
         export { createIndexedDbSnapshotStorage, persistentStorageState } from ${JSON.stringify(root + 'node_modules/@chronolog/peer-session/browser.mjs')};` }));
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ resolveDir: root, contents: `
        import { wipeBrowserProfile } from ${JSON.stringify(root + 'node_modules/@chronolog/peer-session/browser.mjs')};
        export async function openBrowserOwner({ context, profileId }) {
          window.ownerAttachments = (window.ownerAttachments ?? 0) + 1;
          if (sessionStorage.getItem('fixture-fail-open')) throw Object.assign(Error('Owner unreachable'), { code: 'OWNER_UNREACHABLE' });
          const author = 'b'.repeat(3904), other = 'd'.repeat(3904), applicationId = 'c'.repeat(64);
          // Durable local store across reloads: operations and materialized events survive like the retained owner profile.
          const store = JSON.parse(localStorage.getItem('fixture-store') || '{"ops":[],"events":[],"version":0}');
          const persist = () => localStorage.setItem('fixture-store', JSON.stringify(store));
          const status = { canAuthor: true, phase: 'ready', database: 'ready', connectedPeers: 0, pendingOperations: 0, materializationError: null,
            extensions: { history: sessionStorage.getItem('fixture-history') || 'current' } };
          const statusListeners = new Set(), changeListeners = new Set(), factListeners = new Set(), admissionListeners = new Set(), calls = [];
          const mode = { hold: false, holdNoteQuery: false, failRead: false, loseReply: false, beforeSave: false, rejectOnRetry: false };
          const noteQueries = [];
          let readGate, releaseRead; const gate = () => { readGate = new Promise(resolve => { releaseRead = resolve; }); }; gate();
          const emitStatus = () => { for (const fn of [...statusListeners]) fn({ ...status }); };
          const changed = () => { for (const fn of [...changeListeners]) fn({ kind: 'materialized', revision: revision(), changedTopics: [] }); for (const fn of [...factListeners]) fn(); };
          const revision = () => ({ digest: store.version.toString(16).padStart(64, '0'), evidence: 'e'.repeat(32) });
          const find = id => store.ops.find(op => op.operationId === id || op.opId === id);
          const inspection = op => ({ applicationId, author, authorTimestampMs: '1000', opId: op.opId, operationId: op.operationId,
            stored: true, pending: null, materialized: op.materialized ? { opId: op.opId, revision: revision(), failingStatementIndex: null, ...op.materialized } : null,
            finalized: op.finalized === true, excluded: op.excluded === true,
            // Where the write stands, as Chronolog's LogOperationInspection reports it
            status: op.excluded === true ? 'refused' : op.finalized === true ? 'final' : op.status ?? 'provisional' });
          const handle = op => ({ id: op.opId, operationId: op.operationId, stored: true, inspect: () => inspection(op) });
          const apply = op => {
            store.events = store.events.filter(event => event.operationId !== op.operationId);
            if (op.materialized?.outcome === 'accepted') store.events.push({ id: 'event-' + op.opId, opId: op.opId, operationId: op.operationId, author, authorTimestampMs: '1000', topic: op.topic, payload: op.input });
            store.version++; persist(); changed();
          };
          const owner = { applicationId, historyId: 'history', identity: { publicKey: author },
            extensions: { async call(name) { if (name !== 'admission.state') throw Error('Unsupported fixture action ' + name);
              // The owner's admission controller state for an admitted creator device (devices view input).
              return { phase: 'admitted', publicKey: author, wrapKey: 'd'.repeat(2368), subject: 'device', mode: 'attested', accounts: ['acct_owner'], ownerGrant: { reader: true, writer: true, administrator: true }, epoch: 0, revision: 0,
                administrator: true, canAdmit: true, members: [{ publicKey: author, self: true, reader: true, writer: true, administrator: true, wrapKey: 'd'.repeat(2368), via: 'creator', subject: 'creator', label: 'Browser device' }],
                keyrings: [], pending: [], invites: [], notices: [], attestationExpiresAt: null, error: null }; },
              subscribe(fn) { admissionListeners.add(fn); return () => admissionListeners.delete(fn); } },
            endpoint: { context }, signals: {}, signal: new AbortController().signal,
            get status() { return { ...status }; },
            onStatus(fn) { statusListeners.add(fn); fn({ ...status }); return () => statusListeners.delete(fn); },
            onChange(fn) { changeListeners.add(fn); return () => changeListeners.delete(fn); },
            // The page's peer mesh (the transport observer reads its link list locally): no links
            peers: { enabled: true, list: () => [], onChange: () => () => {} },
            async readView() {
              if (mode.hold) await readGate;
              if (mode.failRead) throw Error('Read unavailable');
              const captured = { revision: revision(), events: structuredClone(store.events) };
              return { applicationId, revision: captured.revision, release() {},
                async query(topic, input) {
                  if (topic === 'notes') {
                    if (mode.holdNoteQuery && input?.count !== true) await new Promise(resolve => noteQueries.push(resolve));
                    const byId = new Map();
                    for (const ev of captured.events) {
                      if (ev.topic === 'note.put') byId.set(ev.payload.noteId, { id: ev.payload.noteId, text: ev.payload.text, author: ev.author, opId: ev.opId, operationId: ev.operationId, authorTimestampMs: ev.authorTimestampMs });
                      else if (ev.topic === 'note.deleted') byId.delete(ev.payload.noteId);
                    }
                    return [...byId.values()].sort((a, b) => {
                      const ta = BigInt(a.authorTimestampMs ?? 0), tb = BigInt(b.authorTimestampMs ?? 0);
                      if (ta !== tb) return ta < tb ? -1 : 1;
                      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
                    });
                  }
                  return { columns: [], rows: [] };
                } };
            },
            async command(name, input, options) {
              calls.push({ name, input, options });
              if (mode.beforeSave) throw Error('Intent retained but no saved acknowledgment');
              const op = { operationId: options.operationId, opId: 'p'.repeat(60) + String(store.ops.length).padStart(4, '0'), name, input,
                topic: name === 'putNote' ? 'note.put' : 'note.deleted', materialized: { outcome: 'accepted', rejectionCode: null }, finalized: false, excluded: false };
              store.ops.push(op); apply(op);
              if (mode.loseReply) throw Error('Reply lost');
              return handle(op);
            },
            operations: {
              get: async id => { const op = find(id); return op ? handle(op) : null; },
              async retry(id) {
                calls.push({ retry: id }); const op = find(id);
                if (mode.rejectOnRetry) { op.materialized = { outcome: 'rejected', rejectionCode: 'STALE' }; apply(op); }
                else changed();
                return handle(op);
              },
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
            canAuthor(value) { status.canAuthor = value; emitStatus(); }, phase(value) { status.phase = value; emitStatus(); }, database(value) { status.database = value; emitStatus(); },
            peers(count) { status.connectedPeers = count; emitStatus(); },
            history(value) { status.extensions = { history: value }; emitStatus(); },
            holdRead(value) { mode.hold = value; if (value) gate(); else releaseRead(); }, failRead(value) { mode.failRead = value; changed(); },
            holdNoteQuery(value) { mode.holdNoteQuery = value; }, get noteQueries() { return noteQueries.length; },
            releaseNoteQuery(index) { noteQueries[index](); }, refresh() { changed(); },
            admission(state) { for (const fn of admissionListeners) fn({ topic: 'admission', state }); },
            loseReply(value) { mode.loseReply = value; }, beforeSave(value) { mode.beforeSave = value; }, rejectOnRetry(value) { mode.rejectOnRetry = value; },
            fact(operationId, patch) { Object.assign(find(operationId), patch); store.version++; persist(); changed(); },
            peerNote(noteId, text) { store.events.push({ id: 'peer-' + noteId, opId: 'q'.repeat(64), operationId: 'peer-op-' + noteId, author: other, authorTimestampMs: '2000', topic: 'note.put', payload: { noteId, text } }); store.version++; persist(); changed(); },
            removeNote(noteId) { store.events = store.events.filter(event => event.payload.noteId !== noteId); store.version++; persist(); changed(); },
          };
          // Like openBrowserOwner: the profile wipe registers with the page runtime, which watches admission.
          window.fixture.removed = () => { for (const fn of [...admissionListeners]) fn({ topic: 'admission', state: { phase: 'removed', selfRemoved: true } }); };
          window.tendril.local?.registerWipe(async () => { localStorage.removeItem('fixture-store'); await wipeBrowserProfile(profileId, { viewStorage: localStorage }); });
          window.tendrilDevice?.attach(owner);
          return { session: owner, detach: async () => {}, suspend: async () => {}, resume: async () => {} };
        }
      ` }));
    } }] });
  // The runtime's real local-copy controller (removal wipe, tendril.local.closed).
  const device = await build({ entryPoints: [root + 'runtime/src/device.ts'], bundle: true, write: false, format: 'iife', globalName: 'FixtureDevice', platform: 'browser' });
  return { transport: transport.outputFiles[0].text, device: device.outputFiles[0].text, page: page.outputFiles[0].text, html: await readFile(root + 'docs/tutorial/templates/notes/index.html') };
}

const built = await bundles();
const server = createServer((req, res) => {
  const path = new URL(req.url, 'http://fixture').pathname;
  res.setHeader('Content-Type', path === '/page.mjs' ? 'text/javascript' : path === '/configuration.json' ? 'application/json' : 'text/html');
  res.end(path === '/probe' ? '<!doctype html><title>probe</title>' : path === '/page.mjs' ? built.page : path === '/configuration.json'
    ? JSON.stringify({ applicationId: 'c'.repeat(64), page_url: `http://127.0.0.1:${server.address().port}/` }) : built.html);
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
test.after(async () => { await browser.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
const url = `http://127.0.0.1:${server.address().port}/`;

async function open(t, /** @type {{ failOpen?: boolean, viewport?: { width: number, height: number }, history?: string, configurationFaults?: string[], local?: boolean, base?: string, context?: import('@playwright/test').BrowserContext, prepare?: (page: import('@playwright/test').Page) => unknown }} */ { failOpen = false, viewport = { width: 390, height: 844 }, history, configurationFaults = [], local = false, base = '/', context: shared, prepare } = {}) {
  const context = shared ?? await browser.newContext({ viewport });
  if (!shared) t.after(() => context.close());
  const page = await context.newPage(), errors = [];
  // Transient faults for the first configuration.json requests ('503' or 'truncated'), then the real file.
  if (configurationFaults.length) {
    const faults = [...configurationFaults];
    await page.route('**/configuration.json', route => {
      const fault = faults.shift();
      if (fault === '503') return route.fulfill({ status: 503, body: 'unavailable' });
      if (fault === 'truncated') return route.fulfill({ status: 200, contentType: 'application/json', body: '{"applicationId":"cc' });
      return route.continue();
    });
  }
  page.setDefaultTimeout(8000);
  page.on('pageerror', error => errors.push(error.message));
  const runtimeFixture = () => {
    /** @type {FakeRuntime} */
    const runtime = { transport: FixtureTransport.createTransportBinding().api, application: { install() {} }, signals: { install() {} }, on: () => () => {},
      publication: { saveOffline: async () => ({ id: 'fixture-publication' }) }, ready() { window.tendrilReady = true; },
      sensors: { status: () => ({ active: [], pending: [] }), on: () => () => {}, stopAll: () => 0 } };
    window.tendril = /** @type {NonNullable<Window['tendril']>} */ (runtime);
  };
  await page.addInitScript({ content: built.transport + ';(' + runtimeFixture.toString() + ')();' });
  if (local) await page.addInitScript({ content: built.device + `;window.tendrilDevice = FixtureDevice.createDevice({ base: ${JSON.stringify(base)} }, {
    bus: { on: () => () => {}, emit: () => 0 }, installation: { status: () => ({ state: 'manual' }), on: () => () => {} } });
    window.tendril.local = window.tendrilDevice.api;` });
  if (failOpen) await page.addInitScript(() => sessionStorage.setItem('fixture-fail-open', '1'));
  if (history) await page.addInitScript(value => sessionStorage.setItem('fixture-history', value), history);
  await prepare?.(page);
  await page.goto(url);
  return { page, errors, context };
}
const settled = page => page.waitForFunction(() => window.fixture);
const enabled = (page, id) => page.locator(id).isEnabled();

test('a configuration.json 503 and a truncated body retry by themselves with a notice, without a click', { timeout: 30000 }, async t => {
  const { page, errors } = await open(t, { configurationFaults: ['503', 'truncated'] });
  await page.getByRole('status').filter({ hasText: /Opening retries in \d+ s/ }).first().waitFor();
  await settled(page);
  await page.waitForFunction(() => !document.querySelector('tendril-boot-notice'));
  assert.deepEqual(errors, []);
});

test('Save depends only on local signer/storage: it works offline with a held or failed read and no peers', { timeout: 30000 }, async t => {
  const { page, errors } = await open(t);
  await settled(page);
  await page.evaluate(() => fixture.holdRead(true));
  // No successful query, no connected peers, no finalizer or agent: the draft can still be stored locally.
  await page.waitForFunction(() => !document.querySelector('#submit').disabled);
  assert.equal(await page.evaluate(() => fixture.session.status.connectedPeers), 0);
  assert.match(await page.locator('#submission-status').textContent(), /Saves on this device, even offline/);
  await page.locator('#note').fill('Offline draft');
  await page.locator('#submit').click();
  await page.waitForFunction(() => document.querySelector('#note').value === '');
  const [call] = await page.evaluate(() => fixture.calls);
  assert.equal(call.name, 'putNote'); assert.equal(call.input.text, 'Offline draft');
  assert.match(call.options.operationId, /^[0-9a-f-]{36}$/, 'every save carries its own stable operation ID');
  assert.equal(await page.locator('#outbox').isHidden(), true, 'a stored save needs no attention');
  // A failing read neither disables Save nor claims the list is current.
  await page.evaluate(() => { fixture.holdRead(false); fixture.failRead(true); });
  await page.waitForFunction(() => document.querySelector('#view-error').textContent.includes('Read unavailable'));
  assert.match(await page.locator('#view-error').textContent(), /you can keep writing/);
  assert.equal(await enabled(page, '#submit'), true);
  // The transport report is the mesh's own local link list: available, and no links here
  assert.deepEqual(await page.evaluate(() => { const { state, phase } = window.tendril.transport.status(); return { state, phase }; }),
    { state: 'available', phase: 'disconnected' });
  assert.deepEqual(errors, []);
});

test('Save follows signing and storage prerequisites, never peers, database state or finality', { timeout: 30000 }, async t => {
  const { page, errors } = await open(t);
  await settled(page);
  await page.waitForFunction(() => !document.querySelector('#submit').disabled);
  await page.evaluate(() => { fixture.peers(3); fixture.database('opening'); fixture.peers(0); });
  assert.equal(await enabled(page, '#submit'), true);
  await page.evaluate(() => fixture.database('failed'));
  assert.equal(await enabled(page, '#submit'), true);
  await page.locator('#note').fill('Preserved draft');
  // Keys missing: honest explanation, and even a synthetic/keyboard submission cannot bypass it.
  await page.evaluate(() => fixture.canAuthor(false));
  assert.equal(await enabled(page, '#submit'), false);
  assert.match(await page.locator('#submission-status').textContent(), /isn’t set up to write here yet/);
  // The fixture is still admitted; losing signer readiness does not mean membership was revoked.
  const connection = page.locator('#connection-status');
  await connection.waitFor({ state: 'visible' });
  assert.match(await connection.textContent(), /cannot write to the notebook yet\. Check Devices and access\./);
  await page.locator('#form').dispatchEvent('submit');
  await page.getByText(/isn’t set up to write here yet/).last().waitFor();
  assert.deepEqual(await page.evaluate(() => fixture.calls), []);
  assert.equal(await page.locator('#outbox').isHidden(), true, 'a blocked save retains no intent');
  assert.equal(await page.locator('#note').inputValue(), 'Preserved draft');
  // The owner closing removes the storage prerequisite; the draft stays editable.
  await page.evaluate(() => { fixture.canAuthor(true); fixture.phase('closed'); });
  assert.equal(await enabled(page, '#submit'), false);
  assert.match(await page.locator('#submission-status').textContent(), /can’t store notes right now/);
  assert.equal(await enabled(page, '#note'), true);
  await page.evaluate(() => fixture.phase('ready'));
  await page.waitForFunction(() => !document.querySelector('#submit').disabled);
  assert.equal(await page.locator('#note').getAttribute('aria-describedby'), 'draft-help submission-status');
  assert.equal(await page.locator('#submission-status').getAttribute('role'), 'status');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  assert.deepEqual(errors, []);
});

test('a lost reply for a save that landed is recognised: the exact draft clears, nothing is signed twice', { timeout: 30000 }, async t => {
  const { page, errors } = await open(t);
  await settled(page);
  await page.waitForFunction(() => !document.querySelector('#submit').disabled);
  await page.evaluate(() => fixture.loseReply(true));
  await page.locator('#note').fill('Preserved draft');
  await page.locator('#submit').click();
  // The signed operation was stored locally even though the reply was lost: observing it is the acknowledgment.
  await page.waitForFunction(() => document.querySelector('#note').value === '');
  const calls = await page.evaluate(() => fixture.calls);
  assert.deepEqual(calls.map(call => call.name), ['putNote']);
  assert.equal(await page.evaluate(() => fixture.store.ops.length), 1);
  assert.equal(await page.evaluate(() => fixture.store.events.length), 1, 'exactly one event for the one original operation');
  assert.equal(await page.locator('#outbox').isHidden(), true);
  await page.reload(); await settled(page);
  assert.equal(await page.locator('#note').inputValue(), '', 'the cleared draft stays cleared');
  assert.equal(await page.evaluate(() => fixture.store.ops.length), 1);
  assert.deepEqual(errors, []);
});

test('a lost first call waits in Needs attention and retries the exact original input and ID while the draft stays editable', { timeout: 30000 }, async t => {
  const { page, errors } = await open(t);
  await settled(page);
  await page.waitForFunction(() => !document.querySelector('#submit').disabled);
  await page.evaluate(() => fixture.beforeSave(true));
  await page.locator('#note').fill('Original reviewed text');
  await page.locator('#submit').click();
  const item = page.locator('#outbox li[data-state="unsent"]');
  await item.waitFor();
  const id = await item.getAttribute('data-operation-id'), first = await page.evaluate(() => fixture.calls.at(-1));
  assert.equal(first.options.operationId, id);
  assert.match(await item.textContent(), /Original reviewed text/);
  assert.match(await item.textContent(), /Not saved yet/);
  assert.equal(await page.evaluate(() => fixture.store.ops.length), 0, 'nothing was stored');
  assert.equal(await page.locator('#note').inputValue(), 'Original reviewed text', 'an unsent draft is never cleared');
  await page.locator('#note').fill('A newer editable draft');
  await page.reload(); await settled(page);
  await item.waitFor();
  assert.equal(await item.getAttribute('data-operation-id'), id, 'the retained intent survives reload');
  assert.equal(await page.locator('#note').inputValue(), 'A newer editable draft');
  await page.evaluate(() => fixture.beforeSave(false));
  await page.locator(`#outbox [data-retry="${id}"]`).click();
  await page.waitForFunction(() => document.querySelector('#outbox').hidden);
  const calls = await page.evaluate(() => fixture.calls);
  assert.deepEqual(calls.at(-1), first, 'the retry uses the original input and operation ID, not the newer draft');
  assert.equal(calls.at(-1).input.text, 'Original reviewed text');
  assert.equal(await page.evaluate(() => fixture.store.ops.length), 1);
  assert.equal(await page.locator('#note').inputValue(), 'A newer editable draft', 'a different draft is never cleared by the original acknowledgment');
  assert.deepEqual(errors, []);
});

test('a later rejection of the original operation surfaces in Needs attention and is never silently re-signed', { timeout: 30000 }, async t => {
  const { page, errors } = await open(t);
  await settled(page);
  await page.waitForFunction(() => !document.querySelector('#submit').disabled);
  await page.locator('#note').fill('Concurrent edit');
  await page.locator('#submit').click();
  await page.waitForFunction(() => document.querySelector('#count').textContent.startsWith('1 note'));
  const [{ options: { operationId: id }, input: { noteId } }] = await page.evaluate(() => fixture.calls);
  // Earlier work arriving later revises the outcome; the original intent remains available.
  await page.evaluate(([id, noteId]) => { fixture.removeNote(noteId); fixture.fact(id, { materialized: { outcome: 'rejected', rejectionCode: 'STALE' } }); }, [id, noteId]);
  const item = page.locator(`#outbox li[data-operation-id="${id}"]`);
  await item.waitFor();
  assert.equal(await item.getAttribute('data-state'), 'rejected');
  assert.match(await item.textContent(), /Another edit landed first \(STALE\)/);
  await page.waitForFunction(() => document.querySelector('#count').textContent.startsWith('0 notes'));
  assert.deepEqual((await page.evaluate(() => fixture.calls)).map(call => call.retry ?? call.name), ['putNote']);
  // Re-saving is the person's explicit choice: their words return to the editor, nothing is signed yet.
  await page.locator(`#outbox [data-reuse="${id}"]`).click();
  assert.equal(await page.locator('#note').inputValue(), 'Concurrent edit');
  assert.equal(await page.locator('#editor-heading').textContent(), 'Edit note');
  assert.equal(await page.evaluate(() => fixture.store.ops.length), 1, 'no replacement operation was signed');
  assert.deepEqual(errors, []);
});

test('a note’s receipt shows stored, accepted, settled and excluded independently, without another click', { timeout: 30000 }, async t => {
  const { page, errors } = await open(t);
  await settled(page);
  await page.waitForFunction(() => !document.querySelector('#submit').disabled);
  await page.locator('#note').fill('Observed note'); await page.locator('#submit').click();
  await page.waitForFunction(() => document.querySelector('#count').textContent.startsWith('1 note'));
  const [{ options: { operationId: id } }] = await page.evaluate(() => fixture.calls);
  await page.locator('#notes a.ds-item').click();
  const step = (name, done) => page.locator(`#receipt [data-step="${name}"][data-done="${done}"]`);
  await step('stored', true).waitFor();
  await step('shared', false).waitFor();
  assert.equal(await page.locator('#receipt [data-step="final"]').count(), 0);
  // The page's signers accepting a note counts it for every device
  await page.evaluate(id => fixture.fact(id, { status: 'accepted' }), id);
  await step('shared', true).waitFor();
  assert.match(await step('shared', true).textContent(), /Accepted for everyone on this page/);
  assert.equal(await page.locator('#receipt [data-step="final"]').count(), 0);
  await page.evaluate(id => fixture.fact(id, { finalized: true }), id);
  await step('final', true).waitFor();
  assert.equal(await step('shared', true).count(), 1, 'finality keeps the accepted step');
  await page.evaluate(id => fixture.fact(id, { finalized: false, excluded: true, materialized: null }), id);
  await page.locator('#receipt [data-step="excluded"]').waitFor();
  await page.locator(`#outbox li[data-operation-id="${id}"][data-state="late"]`).waitFor();
  assert.deepEqual(errors, []);
});

test('a delete being confirmed in an open note survives another note arriving, and deletes that note', { timeout: 30000 }, async t => {
  const { page, errors } = await open(t);
  await settled(page);
  await page.waitForFunction(() => !document.querySelector('#submit').disabled);
  await page.evaluate(() => fixture.peerNote('shared', 'Peer note'));
  await page.waitForFunction(() => document.querySelector('#count').textContent.startsWith('1 note'));
  await page.locator('#notes a.ds-item').click();
  await page.waitForFunction(() => document.querySelector('#detail-text')?.textContent.includes('Peer note'));
  await page.locator('#delete').click();
  const confirm = page.getByRole('group', { name: 'Delete this note for everyone?' });
  await confirm.waitFor();
  // Another device's note arrives while the question is open: the open note did not change
  await page.evaluate(() => fixture.peerNote('second', 'Second peer note'));
  await page.waitForFunction(() => document.querySelector('#count').textContent.startsWith('2 notes'));
  assert.equal(await confirm.count(), 1, 'the confirmation is still open');
  await confirm.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.waitForFunction(() => fixture.calls.some(call => call.name === 'deleteNote'));
  assert.deepEqual((await page.evaluate(() => fixture.calls)).filter(call => call.name === 'deleteNote').map(call => call.input), [{ noteId: 'shared' }]);
  assert.deepEqual(errors, []);
});

test('incoming earlier work rederives the list while the focused draft, unsent text and selection stay put', { timeout: 30000 }, async t => {
  const { page, errors } = await open(t);
  await settled(page);
  await page.waitForFunction(() => !document.querySelector('#submit').disabled);
  await page.evaluate(() => fixture.peerNote('shared', 'Peer note'));
  await page.waitForFunction(() => document.querySelector('#count').textContent.startsWith('1 note'));
  await page.locator('#notes a.ds-item').click();
  await page.waitForFunction(() => document.querySelector('#detail-text')?.textContent.includes('Peer note'));
  assert.equal(new URL(page.url()).hash, '#/notes/shared', 'selection is by stable ID in the deep link');
  await page.keyboard.press('Escape');
  await page.locator('#note').fill('Unsent local text'); await page.locator('#note').focus();
  await page.evaluate(() => fixture.peerNote('second', 'Second peer note'));
  await page.waitForFunction(() => document.querySelector('#count').textContent.startsWith('2 notes'));
  assert.equal(await page.locator('#note').evaluate(element => element === document.activeElement), true, 'incoming data never steals focus');
  assert.equal(await page.locator('#note').inputValue(), 'Unsent local text');
  // The opened record disappearing is explained; the unsent draft still survives and the link stays shareable.
  await page.goto(new URL('#/notes/shared', page.url()).href);
  await page.waitForFunction(() => document.querySelector('#detail-text')?.textContent.includes('Peer note'));
  await page.evaluate(() => fixture.removeNote('shared'));
  await page.waitForFunction(() => document.querySelector('#count').textContent.startsWith('1 note'));
  assert.match(await page.locator('#detail-text').textContent(), /isn’t in the notebook right now/);
  assert.equal(await page.locator('#note').inputValue(), 'Unsent local text');
  await page.reload(); await settled(page);
  assert.equal(await page.locator('#note').inputValue(), 'Unsent local text', 'the draft survives reload separately from shared state');
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  assert.deepEqual(errors, []);
});

test('an unreachable local owner keeps the draft editable, explains itself and reattaches on explicit retry', { timeout: 30000 }, async t => {
  const { page, errors } = await open(t, { failOpen: true });
  await page.waitForFunction(() => document.querySelector('#connection-status').textContent.includes('Couldn’t open your notebook'));
  assert.equal(await enabled(page, '#submit'), false);
  assert.equal(await enabled(page, '#note'), true);
  assert.match(await page.locator('#submission-status').textContent(), /Opening your notebook/);
  await page.locator('#note').fill('Typed while unavailable');
  assert.equal(await page.locator('#reconnect').isVisible(), true);
  await page.evaluate(() => sessionStorage.removeItem('fixture-fail-open'));
  await page.locator('#reconnect').click();
  await settled(page);
  await page.waitForFunction(() => !document.querySelector('#submit').disabled);
  assert.equal(await page.locator('#note').inputValue(), 'Typed while unavailable');
  assert.equal(await page.evaluate(() => window.ownerAttachments), 2);
  assert.equal(await page.locator('#reconnect').isHidden(), true);
  assert.deepEqual(errors, []);
});

for (const [label, viewport] of /** @type {const} */ ([['phone', { width: 390, height: 844 }], ['desktop', { width: 1280, height: 800 }]])) {
  test(`${label}: zero notes show the empty state only once history is current, and Save never waits for it`, { timeout: 30000 }, async t => {
    const { page, errors } = await open(t, { viewport, history: 'awaiting-admission' });
    await settled(page);
    await page.waitForFunction(() => document.querySelector('#count').textContent.startsWith('0 notes'));
    const empty = page.locator('#empty');
    await page.waitForFunction(() => document.querySelector('#empty').dataset.state === 'joining');
    assert.equal(await empty.isVisible(), true);
    assert.match(await empty.textContent(), /Joining — waiting for approval/);
    await page.evaluate(() => fixture.history('catching-up'));
    await page.waitForFunction(() => document.querySelector('#empty').dataset.state === 'syncing');
    assert.match(await empty.textContent(), /Syncing existing records…/);
    assert.doesNotMatch(await page.locator('main').innerText(), /notebook is empty/, 'no false empty state while catching up');
    // Local authoring is never blocked by the catch-up state.
    await page.waitForFunction(() => !document.querySelector('#submit').disabled);
    await page.evaluate(() => fixture.history('unknown'));
    await page.waitForFunction(() => document.querySelector('#empty').dataset.state === 'unknown');
    await page.evaluate(() => fixture.history('current'));
    await page.waitForFunction(() => document.querySelector('#empty').dataset.state === 'empty');
    assert.match(await empty.textContent(), /Your notebook is empty/);
    // A starter fills the composer; nothing is saved until the person saves.
    await page.locator('#empty').getByRole('button', { name: /Shopping list/ }).click();
    assert.match(await page.locator('#note').inputValue(), /^Shopping list/);
    assert.deepEqual(await page.evaluate(() => fixture.calls), []);
    // A note arriving hides the zero-record copy whatever the state.
    await page.evaluate(() => { fixture.history('catching-up'); fixture.peerNote('first', 'Synced note'); });
    await page.waitForFunction(() => document.querySelector('#count').textContent.startsWith('1 note'));
    assert.equal(await empty.isHidden(), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    assert.deepEqual(errors, []);
  });
}

for (const existing of [false, true]) {
  test(`a held pre-current empty read never flashes empty; the post-current ${existing ? 'nonempty' : 'unchanged empty'} view settles`, { timeout: 30000 }, async t => {
    const { page, errors } = await open(t, { history: 'catching-up' });
    await page.waitForFunction(() => document.querySelector('#count').textContent.startsWith('0 notes'));
    await page.evaluate(() => { fixture.holdNoteQuery(true); fixture.refresh(); });
    await page.waitForFunction(() => fixture.noteQueries === 1);
    await page.evaluate(existing => {
      // The first query already captured the older empty state. A later host round can be
      // current while its reply is still crossing the Worker port.
      if (existing) fixture.peerNote('already-held', 'A note already held by the host');
      fixture.history('current');
      fixture.releaseNoteQuery(0);
    }, existing);
    await page.waitForFunction(() => fixture.noteQueries === 2);
    assert.equal(await page.locator('#empty').getAttribute('data-state'), 'syncing');
    assert.doesNotMatch(await page.locator('main').innerText(), /Your notebook is empty/);
    await page.evaluate(() => { fixture.holdNoteQuery(false); fixture.releaseNoteQuery(1); });
    if (existing) {
      await page.waitForFunction(() => document.querySelector('#count').textContent.startsWith('1 note'));
      assert.equal(await page.locator('#empty').isHidden(), true);
      assert.match(await page.locator('#notes').innerText(), /A note already held by the host/);
    } else {
      await page.waitForFunction(() => document.querySelector('#empty').dataset.state === 'empty');
      assert.match(await page.locator('#empty').innerText(), /Your notebook is empty/);
    }
    assert.deepEqual(errors, []);
  });
}

test('a removed device writes nothing more: pagehide and closing the tab leave no Chronolog database and no app key', { timeout: 30000 }, async t => {
  const { page, errors, context } = await open(t, { local: true });
  await settled(page);
  await page.locator('#note').fill('Unsent draft on a removed device');
  // Establish a view database before removal so the wipe checks have storage to remove.
  await waitFor(() => page.evaluate(async () => (await indexedDB.databases()).some(db => db.name.startsWith('chronolog-views:'))), 'the view database exists before removing the device', 8000);
  assert.ok(await page.evaluate(() => Object.keys(localStorage).some(key => key.startsWith('tendril-page:'))));
  await page.evaluate(() => fixture.removed());
  await page.getByRole('heading', { name: 'This device was removed' }).waitFor();
  assert.equal(await page.evaluate(() => tendril.local.closed), true);
  // The template's pagehide save runs against the removal page (no #note) and must neither throw nor write.
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.close({ runBeforeUnload: true });
  const probe = await context.newPage();
  probe.on('pageerror', error => errors.push(error.message));
  await probe.goto(url + 'probe');
  const left = await probe.evaluate(async () => ({ databases: (await indexedDB.databases()).map(db => db.name).filter(name => name.startsWith('chronolog-')), keys: Object.keys(localStorage) }));
  // Only the removal marker (not page data) remains.
  assert.deepEqual(left, { databases: [], keys: ['tendril:local-removed'] });
  assert.deepEqual(errors, []);
});

const leftovers = page => page.evaluate(async () => ({
  databases: (await indexedDB.databases()).map(db => db.name).filter(name => name.startsWith('chronolog-')),
  keys: Object.keys(localStorage).filter(key => key !== 'tendril:local-removed'),
}));

test('two tabs of one profile, entered through different bases: only one confirms the removal, and both end closed with no databases', { timeout: 40000 }, async t => {
  const first = await open(t, { local: true });
  await settled(first.page);
  const second = await open(t, { local: true, base: '/s/abcdefghijklmnopqrstuvwxyz/', context: first.context });
  await settled(second.page);
  await second.page.locator('#note').fill('Draft in the second tab');
  await waitFor(() => second.page.evaluate(async () => (await indexedDB.databases()).some(db => db.name.startsWith('chronolog-views:'))), 'the shared view database exists before removing the device', 8000);
  // Only the first tab's admission controller confirms the removal.
  await first.page.evaluate(() => fixture.removed());
  for (const { page } of [first, second]) {
    await page.getByRole('heading', { name: 'This device was removed' }).waitFor();
    assert.equal(await page.evaluate(() => tendril.local.closed), true);
  }
  // The second tab, still open, can neither recreate a database nor write a key.
  const late = await second.page.evaluate(() => {
    let threw = false;
    try { indexedDB.open('chronolog-views:late'); } catch (error) { threw = /** @type {Error} */ (error).name === 'InvalidStateError'; }
    localStorage.setItem('tendril-page:late', '1');
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
    return threw;
  });
  assert.equal(late, true);
  assert.deepEqual(await leftovers(second.page), { databases: [], keys: [] });
  assert.deepEqual([...first.errors, ...second.errors], []);
});

// Each tab records, on the shared performance clock, when its local data closed and when its
// first registered wipe (the first deletion) started.
const timeRemoval = page => page.evaluate(() => {
  const now = () => performance.timeOrigin + performance.now(), record = /** @type {{ closed?: number, wipe?: number }} */ (window.removalTimes = {});
  tendril.local.onClose(() => { record.closed = now(); });
  tendril.local.registerWipe(async () => { record.wipe ??= now(); });
});
for (const both of [false, true]) {
  test(`two live tabs at different entry URLs, ${both ? 'both confirming' : 'one confirming'} the removal: the sibling closes first and deletion follows its ack at once`, { timeout: 40000 }, async t => {
    const first = await open(t, { local: true });
    await settled(first.page);
    const second = await open(t, { local: true, base: '/s/abcdefghijklmnopqrstuvwxyz/', context: first.context });
    await settled(second.page);
    await second.page.locator('#note').fill('Draft in the second tab');
    for (const { page } of [first, second]) await timeRemoval(page);
    await Promise.all((both ? [first, second] : [first]).map(({ page }) => page.evaluate(() => fixture.removed())));
    for (const { page } of [first, second]) await page.getByRole('heading', { name: 'This device was removed' }).waitFor();
    const [a, b] = await Promise.all([first, second].map(({ page }) => page.waitForFunction(() => window.removalTimes.wipe && window.removalTimes).then(handle => handle.jsonValue())));
    // Every live tab closed before any tab deleted anything.
    assert.ok(b.closed < a.wipe && a.closed < b.wipe, JSON.stringify({ a, b }));
    // Neither waited out CLOSE_ACK_MAX_MS for an ack that never came. The runtime records how its
    // ack window ended; the wipes' own start times would also count whatever ran before them.
    for (const { page } of [first, second]) {
      const ack = await page.evaluate(() => /** @type {any} */ (performance.getEntriesByName('tendril:local:ack-window')[0]).detail);
      assert.ok(ack.capped === false && ack.live === 1 && ack.acked === 1 && ack.unacked === 0, JSON.stringify(ack));
    }
    assert.deepEqual([...first.errors, ...second.errors], []);
  });
}

test('a tab that reloads after the removal wipe boots to the removal page, not the app', { timeout: 30000 }, async t => {
  const { page, errors } = await open(t, { local: true });
  await settled(page);
  await page.evaluate(() => fixture.removed());
  await page.getByRole('heading', { name: 'This device was removed' }).waitFor();
  await page.reload();
  await page.getByRole('heading', { name: 'This device was removed' }).waitFor();
  assert.equal(await page.evaluate(() => tendril.local.closed), true);
  assert.equal(await page.locator('#note').count(), 0, 'the app did not boot');
  // The page's own module never ran in the reloaded document: it never opened its owner.
  assert.equal(await page.evaluate(() => window.ownerAttachments ?? 0), 0);
  assert.deepEqual(await leftovers(page), { databases: [], keys: [] });
  assert.deepEqual(errors, []);
});

test('a tab opened with the removal marker set never runs the page module: no page errors, the removal page shows', { timeout: 30000 }, async t => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  t.after(() => context.close());
  const marker = await context.newPage();
  await marker.goto(url + 'probe');
  await marker.evaluate(() => localStorage.setItem('tendril:local-removed', JSON.stringify({ reason: 'removed', at: Date.now() })));
  await marker.close();
  const { page, errors } = await open(t, { local: true, context });
  await page.getByRole('heading', { name: 'This device was removed' }).waitFor();
  assert.equal(await page.evaluate(() => tendril.local.closed), true);
  assert.deepEqual(await page.evaluate(() => ({ ran: window.ownerAttachments ?? 0, fixture: typeof window.fixture, app: document.querySelectorAll('#note, #form, main #notes').length,
    scripts: document.querySelectorAll('script').length })), { ran: 0, fixture: 'undefined', app: 0, scripts: 0 });
  // Load finished as usual (nothing stopped the document); a moment later still nothing ran.
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(() => window.ownerAttachments ?? 0), 0);
  assert.deepEqual(errors, []);
});

test('a removal while the page module is mid-boot, and late handlers after the removal page replaced the app, raise no page errors', { timeout: 40000 }, async t => {
  const first = await open(t, { local: true });
  await settled(first.page);
  // The second tab's module is waiting on its configuration when the first tab's removal closes it.
  let release;
  const held = new Promise(resolve => { release = resolve; });
  const second = await open(t, { local: true, context: first.context, prepare: page => page.route('**/configuration.json', async route => { await held; await route.continue(); }) });
  await first.page.locator('#note').fill('Draft typed before the removal');
  await first.page.evaluate(() => fixture.removed());
  for (const { page } of [first, second]) await page.getByRole('heading', { name: 'This device was removed' }).waitFor();
  release();
  // The held module resumes against the removal page and starts nothing.
  await second.page.waitForTimeout(500);
  assert.equal(await second.page.evaluate(() => window.ownerAttachments ?? 0), 0);
  // Late activity in the first tab: the owner keeps reporting status, admission and facts, the
  // hash changes and the lifecycle events fire, all against the removal page.
  await first.page.evaluate(async () => {
    fixture.canAuthor(false); fixture.peers(2); fixture.history('catching-up'); fixture.peerNote('late', 'Late note'); fixture.removed();
    location.hash = 'note=late';
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
    document.dispatchEvent(new Event('visibilitychange'));
    await new Promise(resolve => setTimeout(resolve, 200));
  });
  assert.equal(await first.page.locator('#note').count(), 0);
  assert.deepEqual(await leftovers(first.page), { databases: [], keys: [] });
  assert.deepEqual([...first.errors, ...second.errors], []);
});

test('two consecutive creates use distinct note IDs', { timeout: 30000 }, async t => {
  const { page, errors } = await open(t);
  await settled(page);
  for (const text of ['First note', 'Second note']) {
    await page.locator('#note').fill(text);
    await page.locator('#submit').click();
    await page.waitForFunction(() => document.querySelector('#note').value === '');
  }
  const inputs = await page.evaluate(() => fixture.calls.map(call => call.input));
  assert.deepEqual(inputs.map(i => i.text), ['First note', 'Second note']);
  assert.notEqual(inputs[0].noteId, inputs[1].noteId);
  assert.deepEqual(errors, []);
});


test('more than sixteen unresolved saves survive new saves and reload', { timeout: 60000 }, async t => {
  const { page, errors } = await open(t);
  await settled(page); await page.evaluate(() => fixture.beforeSave(true));
  for (let i = 0; i < 20; i++) {
    await page.locator('#note').fill(`Unsent note ${i}`);
    await page.locator('#submit').click();
    await page.locator(`#outbox li`).filter({ hasText: `Unsent note ${i}` }).waitFor();
  }
  assert.equal(await page.locator('#outbox li').count(), 20);
  await page.reload(); await settled(page);
  await page.waitForFunction(() => document.querySelectorAll('#outbox li').length === 20);
  assert.deepEqual(errors, []);
});

test('finishing a pending device request preserves a manually reopened devices sheet', async t => {
  const { page, errors } = await open(t); await settled(page);
  await page.evaluate(async () => {
    const state = await fixture.session.extensions.call('admission.state');
    fixture.admission({ ...state, pending: [{ publicKey: 'e'.repeat(3904), label: 'New browser' }] });
  });
  await page.locator('dialog[open] #devices').waitFor();
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('dialog[open]'));
  await page.waitForFunction(() => !location.hash.includes('/system/devices'));
  await page.evaluate(() => { location.hash = '#/system/devices'; });
  await page.locator('dialog[open] #devices').waitFor();
  await page.evaluate(async () => fixture.admission(await fixture.session.extensions.call('admission.state')));
  assert.equal(await page.locator('dialog[open] #devices').isVisible(), true);
  assert.deepEqual(errors, []);
});


test('chaos composition closes the Devices sheet before entering a draft that survives reload', async t => {
  const { page, errors } = await open(t); await settled(page);
  await page.getByRole('button', { name: 'More', exact: true }).click();
  await page.getByRole('menuitem', { name: 'Devices & access' }).click();
  await page.locator('dialog[open] #devices').waitFor();
  await closeAppSheet(page);
  const text = 'Keep this draft after managing devices';
  await page.locator('#note').fill(text);
  assert.equal(await page.locator('#note').inputValue(), text);
  await page.reload(); await settled(page);
  await page.waitForFunction(text => document.querySelector('#note')?.value === text, text);
  assert.deepEqual(errors, []);
});

for (const [label, viewport] of /** @type {const} */ ([['phone', { width: 390, height: 844 }], ['desktop', { width: 1280, height: 800 }]])) {
  for (const action of ['browser.addNote', 'browser.draftReload']) {
    test(`chaos ${action} returns from Devices to the composer on ${label}`, { timeout: 60000 }, async t => {
      const { page, context, errors } = await open(t, { viewport }); await settled(page);
      const runtime = createRuntime();
      runtime.profiles.set('b0', { context, tabs: new Map([['t0', page]]) });
      runtime.deviceOf.set('b0/notes', 'b'.repeat(3904));
      const world = { golden: { profile: 'notes', pages: { notes: { page_url: url } } } };
      const text = `A ${label} note after managing devices`;
      // Membership actions can leave this routed native modal open. Its background textarea
      // remains in the DOM but is inert; a successful locator.fill alone does not mean it typed.
      await page.evaluate(() => {
        /** @type {{ backend?: unknown }} the fixture's session */ (window.tendril.application).backend = fixture.session;
        location.hash = '#/system/devices';
      });
      await page.locator('dialog[open] #devices').waitFor();
      const origin = await page.evaluate(() => performance.timeOrigin);
      const result = await EXECUTORS[action](world, runtime, { profile: 'b0', tab: 't0', slug: 'notes', text });
      assert.deepEqual(result.violations ?? [], []);
      assert.equal(await page.locator('dialog[open]').count(), 0);
      assert.equal(new URL(page.url()).hash.includes('/system/devices'), false);
      if (action === 'browser.addNote') {
        assert.equal(result.saved, true);
        assert.equal(result.retained, text);
        assert.equal(await page.evaluate(() => performance.timeOrigin), origin, 'returning to the composer preserves the document');
        assert.deepEqual(await page.evaluate(() => fixture.calls.map(call => call.input.text)), [text]);
      } else {
        assert.equal(result.kept, true);
        assert.equal(result.ready, true);
        assert.equal(await page.locator('#note').inputValue(), text);
        assert.deepEqual(await page.evaluate(() => fixture.calls), [], 'reloading a draft must not submit it');
      }
      assert.deepEqual(errors, []);
    });
  }
}

test('published-page navigation harness measures a card without discarding the draft', async t => {
  const { page, errors } = await open(t); await settled(page);
  await page.evaluate(() => fixture.peerNote('navigation-note', 'A detail worth opening'));
  await page.locator('#notes a.ds-item').first().waitFor();
  await page.locator('#note').fill('Keep this draft');
  const sample = await measureDetailNavigation(page);
  assert.equal(sample.documentRequests, 0); assert.ok(sample.openMs >= 0); assert.ok(sample.closeMs >= 0);
  assert.deepEqual(errors, []);
});
