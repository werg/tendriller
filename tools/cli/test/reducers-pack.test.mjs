import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { packRoot } from '../lib/session.mjs';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.mjs';

test('reducers publish --pack accepts an absolute reducer path and packs it reproducibly from its package root', async t => {
  const root = tempDir(t, 'tendril-pack-');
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
