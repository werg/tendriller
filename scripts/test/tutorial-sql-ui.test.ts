import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, readFile, writeFile, access } from 'node:fs/promises';
import { buildPageDirectory, pageConfiguration } from '../../tools/cli/lib/page-derivation.ts';
import { registerLifecycleFlush } from '../../docs/tutorial/shared/helpers/diagnostics-panel.ts';
import { tempDir } from './helpers/temp-dir.ts';
import { fake } from './helpers/fake.ts';

test('a SQL page build requires preparation, publishes only public configuration, and cleans up on failure', async t => {
  const directory = tempDir(t, 'sql-ui-build-');
  const page = directory + '/page', output = directory + '/dist';
  await mkdir(page);
  await writeFile(page + '/index.html', '<html>SQL</html>');
  await writeFile(page + '/page.mjs', 'document.title = "SQL";\n');
  await writeFile(page + '/worker.mjs', 'self.ready = true;\n');
  const records: Record<string, Record<string, unknown>> = {
    'handle.json': { application: { id: 'app' }, page_url: 'https://page.example/', privateCredential: 'never publish' },
    'prepared.json': { applicationId: 'app', publisherKey: 'independent-publisher' },
  };
  type ReadPrivate = (name: string) => Promise<Record<string, unknown> | undefined>;
  const context = (readPrivate: ReadPrivate) => ({ readPrivate, signer: { publicKey: 'independent-publisher' }, page: { applicationId: 'app', pageUrl: 'https://page.example/', slug: 'stock' } });
  const build = async (readPrivate: ReadPrivate) => buildPageDirectory(fake<Parameters<typeof buildPageDirectory>[0]>({ workspaceRoot: directory, pageDir: page, output, label: 'sql-page',
    params: { entry: 'page.mjs', workerEntry: 'worker.mjs', configuration: await pageConfiguration(fake<Parameters<typeof pageConfiguration>[0]>(context(readPrivate))) } }));
  const retainedRecords = structuredClone(records);
  await build(async name => records[name]);
  assert.deepEqual(records, retainedRecords, 'a build never rewrites retained preparation');
  const config = JSON.parse(await readFile(output + '/configuration.json', 'utf8')) as Record<string, unknown>;
  assert.deepEqual(Object.keys(config).sort(), ['applicationId', 'page_url']);

  for (const readPrivate of [
    async () => { throw Error('missing setup'); },
    async (name: string) => name === 'prepared.json' ? { ...records[name], applicationId: 'other' } : records[name],
    async (name: string) => name === 'prepared.json' ? { ...records[name], publisherKey: 'another-signer' } : records[name],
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

test('a fresh Inventory accepts an administrator grant', { timeout: 60_000 }, async t => {
  const { pageClient, pageLogHost } = await import('./page-log-fixture.ts');
  const domain = await import('../../test/fixtures/templates/inventory/domain.ts');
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
    const result = await view.query('inventory', { query: 'sql', arguments: { sql: 'SELECT grantee, granted_by FROM bin_grants' } }) as { rows: unknown[][] };
    assert.deepEqual(result.rows, [[admin, session.identity.id]]);
  } finally { view.release(); }
});
