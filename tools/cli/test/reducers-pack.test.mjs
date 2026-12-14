import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { packRoot } from '../lib/session.mjs';
import { tempDirSync } from '../../../scripts/test/helpers/temp-dir.mjs';

test('reducers publish --pack accepts an absolute reducer path and packs it reproducibly from its package root', async t => {
  const root = tempDirSync(t, 'tendril-pack-');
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

test('publishReducers: sources and a packed package bind through the owner\'s log.bind in one call', async () => {
  const { publishReducers, liveReducerState, logTopics } = await import('../lib/reducer-publish.mjs');
  const calls = [];
  const session = { extensions: { call: async (name, args) => { calls.push([name, ...args]); return { bound: 1, topics: {} }; } } };
  assert.deepEqual(await publishReducers(session, { sources: { '@app/a': 'export default {};' }, topics: { a: { module: '@app/a', config: { limit: 3 } } } }), { bound: 1, topics: {} });
  assert.deepEqual(calls[0], ['log.bind', { sources: { '@app/a': 'export default {};' }, packages: [], topics: { a: { module: '@app/a', config: { limit: 3 } } } }]);
  calls.length = 0;
  const pkg = { specifier: '@app/p', ref: 'cas:sha256-' + 'a'.repeat(64), casNodes: [{ hash: 'b'.repeat(64), bytes: new Uint8Array([1]) }] };
  await publishReducers(session, { pkg, topics: { p: { module: '@app/p', export: 'reducer' } } });
  assert.deepEqual(calls[0], ['log.bind', { sources: {}, packages: [{ specifier: '@app/p', ref: pkg.ref, nodes: [{ hash: 'b'.repeat(64), bytes: new Uint8Array([1]) }] }], topics: { p: { module: '@app/p', export: 'reducer' } } }]);
  // Without the page owner there is nothing to bind through
  await assert.rejects(publishReducers({}, { sources: { x: 'y' } }), { code: 'OWNER_UNREACHABLE' });
  // The log's bindings in the shape a sync plans against
  const bindings = { domains: [{ topics: ['a', 'b'] }], topics: { a: { module: 'cas:sha256-1', export: 'default', imports: { '@app/a': 'cas:sha256-1' } } } };
  assert.deepEqual(liveReducerState(bindings), { imports: { '@app/a': 'cas:sha256-1' }, topics: { a: { module: '@app/a' } } });
  assert.deepEqual([...logTopics(bindings)], ['a', 'b']);
});
