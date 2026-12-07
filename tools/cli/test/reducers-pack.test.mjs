import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { packRoot } from '../lib/session.mjs';

test('reducers publish --pack accepts an absolute reducer path and packs it reproducibly from its package root', async () => {
  const root = mkdtempSync(join(tmpdir(), 'tendril-pack-'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'fixture', version: '0.0.0', type: 'module' }));
  mkdirSync(join(root, 'src'));
  const file = join(root, 'src', 'reducer.ts');
  writeFileSync(file, 'export function reduce(state: { n?: number } | null, op: { n: number }) { return { n: (state?.n ?? 0) + op.n }; }\n');
  const { cwd, entry } = packRoot(file);
  assert.equal(cwd, root);
  assert.equal(entry, 'src/reducer.ts');
  const { packReducers } = await import('@chronolog/pack');
  const first = await packReducers({ cwd, entries: { '@app/fixture': entry } });
  const second = await packReducers({ cwd, entries: { '@app/fixture': entry } });
  assert.match(first.entries['@app/fixture'].pkgRef, /^cas:sha256-[0-9a-f]{64}$/);
  assert.equal(first.entries['@app/fixture'].pkgRef, second.entries['@app/fixture'].pkgRef);
});

test('publishReducers: sources pin through updateReducers in one operation; a package with plain alias bindings installs in one operation', async () => {
  const { publishReducers } = await import('../lib/reducer-publish.mjs');
  const calls = [];
  const session = {
    updateReducers: async options => { calls.push(['updateReducers', options]); return { op: 'update' }; },
    installPackage: async (pkg, options) => { calls.push(['installPackage', pkg, options]); return { operation: { op: 'install' } }; },
  };
  assert.deepEqual(await publishReducers(session, { sources: { '@app/a': 'export default {};' }, topics: { a: { module: '@app/a' } }, operationId: 'one', authorTimestampMs: 5n }), { op: 'update' });
  assert.deepEqual(calls[0], ['updateReducers', { imports: { '@app/a': 'export default {};' }, topics: { a: { module: '@app/a' } }, operationId: 'one', authorTimestampMs: 5n }]);
  calls.length = 0;
  const pkg = { specifier: '@app/p', ref: 'cas:sha256-' + 'a'.repeat(64), casNodes: [] };
  assert.deepEqual(await publishReducers(session, { pkg, topics: { p: { module: '@app/p', export: 'reducer' } }, operationId: 'two' }), { op: 'install' });
  assert.deepEqual(calls, [['installPackage', { ref: pkg.ref, casNodes: [] }, { alias: '@app/p', topics: { p: { export: 'reducer' } }, operationId: 'two' }]]);
  await assert.rejects(publishReducers(session, { pkg, sources: { x: 'y' } }), /separate calls/);
});
