import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { transferIntent, retryIntent, checkIntentSession } from '../../test/fixtures/templates/inventory/ui-state.mjs';
import { buildPageDirectory, pageConfiguration } from '../../tools/cli/lib/page-derivation.mjs';
import { registerLifecycleFlush } from '../../docs/tutorial/shared/helpers/diagnostics-panel.mjs';
import { tempDir } from './helpers/temp-dir.mjs';
import { fake } from './helpers/fake.mjs';

const snapshot = () => ({ revision: { digest: 'reviewed', stateRoot: 'engine', evidence: 'reviewed' }, value: { stock: [{ id: 'source', units: 10 }, { id: 'destination', units: 0 }] } });
const reference = { applicationId: 'app', author: 'device', operationId: 'op', opId: 'proposal' };
function retained() { return { ...transferIntent(snapshot(), { from: 'source', to: 'destination', units: 2 }, 'op'), reference }; }
function session(stored = false) {
  const calls = [], inspection = { stored, operationId: 'op', opId: 'proposal', materialized: null, finalized: false, excluded: false }, operation = { inspect: async () => inspection };
  return { applicationId: 'app', identity: { publicKey: 'device' }, calls, operations: { get: async id => { calls.push(['get', id]); return stored ? operation : null; }, retry: async id => { calls.push(['retry', id]); return operation; } }, command: async (...args) => { calls.push(['command', ...args]); return operation; } };
}

test('transfer clones reviewed guard values as local context, not an ordering barrier', () => {
  const before = snapshot(), intent = transferIntent(before, { from: 'source', to: 'destination', units: 2 }, 'op');
  before.revision.digest = 'changed'; before.value.stock[0].units = 3;
  assert.equal(intent.reviewedRevision.digest, 'reviewed'); assert.equal(intent.input.expectedSource, 10); assert.equal(intent.operationId, 'op'); assert.equal('basedOn' in intent, false);
  const offline = transferIntent(null, { from: 'source', to: 'destination', units: 2, expectedSource: 10, expectedDestination: 0 }, 'offline'); assert.equal(offline.reviewedRevision, null);
});

test('uncertain pre-storage retry retains original inputs/ID, while stored retry uses only signed journal', async () => {
  const pending = retained(), fresh = session(); await retryIntent(fresh, pending);
  assert.deepEqual(fresh.calls, [['get', 'op'], ['command', 'transfer', pending.input, { operationId: 'op' }]]);
  const stored = session(true); await retryIntent(stored, JSON.parse(JSON.stringify(pending))); assert.deepEqual(stored.calls, [['get', 'op'], ['retry', 'op']]);
  const wrong = session(); wrong.identity.publicKey = 'other'; assert.throws(() => checkIntentSession(wrong, pending), /another application or signer/); assert.deepEqual(wrong.calls, []);
});

test('Chronolog SQL page build is declarative via tendril.json, requires preparation, publishes only public configuration, and cleans up on failure', async t => {
  const manifest = JSON.parse(await readFile(new URL('../../test/fixtures/templates/inventory/tendril.json', import.meta.url), 'utf8'));
  assert.equal(manifest.format, 'tendriller-page/v1');
  assert.equal(manifest.title, 'SQL page');
  const directory = tempDir(t, 'sql-ui-build-');
  const page = directory + '/page', output = directory + '/dist';
  await mkdir(page);
  await writeFile(page + '/index.html', '<html>SQL</html>');
  await writeFile(page + '/page.mjs', 'document.title = "SQL";\n');
  await writeFile(page + '/worker.mjs', 'self.ready = true;\n');
  const records = {
    'handle.json': { application: { id: 'app' }, page_url: 'https://page.example/', privateCredential: 'never publish' },
    'prepared.json': { applicationId: 'app', publisherKey: 'independent-publisher' },
  };
  const context = readPrivate => ({ readPrivate, signer: { publicKey: 'independent-publisher' }, page: { applicationId: 'app', pageUrl: 'https://page.example/', slug: 'stock' } });
  const build = async readPrivate => buildPageDirectory(/** @type {typeof fake<Parameters<typeof buildPageDirectory>[0]>} */ (fake)({ workspaceRoot: directory, pageDir: page, output, label: 'sql-page',
    params: { entry: 'page.mjs', workerEntry: 'worker.mjs', configuration: await pageConfiguration(/** @type {typeof fake<Parameters<typeof pageConfiguration>[0]>} */ (fake)(context(readPrivate))) } }));
  const retainedRecords = structuredClone(records);
  await build(async name => records[name]);
  assert.deepEqual(records, retainedRecords, 'a build never rewrites retained preparation');
  const config = JSON.parse(await readFile(output + '/configuration.json', 'utf8'));
  assert.deepEqual(Object.keys(config).sort(), ['applicationId', 'page_url']);
  // Zero legacy DoltLite / sqlite3.wasm files are copied into dist/
  await assert.rejects(access(output + '/engine/sqlite3.wasm'), { code: 'ENOENT' });

  for (const readPrivate of [
    async () => { throw Error('missing setup'); },
    async name => name === 'prepared.json' ? { ...records[name], applicationId: 'other' } : records[name],
    async name => name === 'prepared.json' ? { ...records[name], publisherKey: 'another-signer' } : records[name],
  ]) await assert.rejects(build(readPrivate));
  // A failed bundle leaves no dist/.
  await mkdir(output, { recursive: true }); await writeFile(output + '/stale', 'stale');
  await writeFile(page + '/page.mjs', 'import "./missing.mjs";\n');
  await assert.rejects(build(async name => records[name]), /no publishable dist/);
  await assert.rejects(access(output), { code: 'ENOENT' });
});

test('lifecycle notifications contain async flush and error-reporter rejections, and unregister', async t => {
  const previous = { document: globalThis.document, window: globalThis.window };
  t.after(() => Object.assign(globalThis, previous));
  Object.assign(globalThis, { document: Object.assign(new EventTarget(), { visibilityState: 'hidden' }), window: new EventTarget() });
  let failures = 0;
  const unregister = registerLifecycleFlush(async () => { throw Error('flush failed'); }, { onError: async () => { failures++; throw Error('report failed'); } });
  document.dispatchEvent(new Event('visibilitychange')); window.dispatchEvent(new Event('pagehide')); document.dispatchEvent(new Event('freeze'));
  await new Promise(resolve => setImmediate(resolve)); assert.equal(failures, 3);
  unregister(); window.dispatchEvent(new Event('pagehide'));
  await new Promise(resolve => setImmediate(resolve)); assert.equal(failures, 3);
});

test('local signing/storage readiness permits Save without peers, SQL readiness or a successful current view', async () => {
  const { createSubmissionState } = await import('../../docs/tutorial/shared/helpers/submission-state.mjs');
  const state = createSubmissionState(); state.update({ attached: true });
  // Status members that say nothing about signing or storage
  const unready = { canAuthor: true, phase: 'ready', database: 'opening', connectedPeers: 0, materializationError: 'query table missing' };
  state.application(unready);
  assert.equal(state.snapshot.canSubmit, true);
  const finish = state.begin(); assert.equal(state.snapshot.canSubmit, false); finish(); assert.equal(state.snapshot.canSubmit, true);
  // Waiting for a page key: saves stay on this device until it comes, and the page says so
  const waiting = { canAuthor: true, awaitingKeys: true, phase: 'ready', database: 'ready', connectedPeers: 1 };
  state.application(waiting); assert.equal(state.snapshot.canSubmit, true); assert.match(state.snapshot.message, /waiting for the latest page key.*sent once the key arrives/u);
  const barred = { canAuthor: false, phase: 'ready', database: 'ready', connectedPeers: 8 };
  state.application(barred); assert.equal(state.snapshot.canSubmit, false);
});

test('the inventory declares one pinned program for SQL mutations and complete read projections', async () => {
  const { applicationCommand } = await import('@chronolog/peer-session');
  const { definition, deriveInventory, topics, imports } = await import('../../test/fixtures/templates/inventory/domain.mjs');
  assert.equal(topics.inventory.module, 'app/inventory');
  assert.equal(typeof imports['app/inventory'], 'string');
  assert.deepEqual(applicationCommand(definition.commands.initialize, null), {
    topic: 'inventory', input: { command: 'initialize', arguments: null },
  });
  const snapshot = { hasLabel: true, stock: [{ id: 'source', units: 10, label: 'new field' }] };
  const view = { async query(topic, input) {
    assert.equal(topic, 'inventory');
    assert.deepEqual(input, { query: 'inventory', arguments: null });
    return snapshot;
  } };
  assert.equal(await deriveInventory(view), snapshot);
});

test('a fresh Inventory accepts an administrator grant', { timeout: 60_000 }, async t => {
  const { pageClient, pageLogHost } = await import('./page-log-fixture.mjs');
  const domain = await import('../../test/fixtures/templates/inventory/domain.mjs');
  const host = pageLogHost();
  t.after(() => host.close());
  const session = pageClient(await host.open({ imports: domain.imports, topics: domain.topics, definition: domain.definition }), domain.definition);
  const admin = session.identity.publicKey;
  const initialized = await session.command('initialize', null);
  assert.equal((await initialized.materialized()).outcome, 'accepted');

  const grant = await session.command('grantBinWrites', { publicKey: admin });
  assert.equal((await grant.materialized()).outcome, 'accepted');
  const view = await session.readView();
  try {
    const result = await view.query('inventory', { query: 'sql', arguments: { sql: 'SELECT grantee, granted_by FROM bin_grants' } });
    assert.deepEqual(result.rows, [[admin, admin]]);
  } finally { view.release(); }
});
