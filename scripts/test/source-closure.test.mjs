import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { copySourceClosure, relativeSpecifiers, sourceClosure } from './helpers/source-closure.mjs';
import { tempDir } from './helpers/temp-dir.mjs';

const repository = resolve(import.meta.dirname, '../..');

function tree(t, files) {
  const root = tempDir(t, 'source-closure-');
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

test('every way a module names a neighbour is followed, and nothing else is', () => {
  assert.deepEqual(relativeSpecifiers(`
    import a from './a.mjs';
    import { b as c } from "../b.mjs";
    import './side-effect.mjs';
    export * from './re-export.mjs';
    export { d } from './named-re-export.mjs';
    const e = await import('./dynamic.mjs');
    const pin = fileURLToPath(new URL('./pin.json', import.meta.url));
    const root = fileURLToPath(new URL('../', import.meta.url));
    import fs from 'node:fs';
    import x from 'some-package/sub';
    // import commented from './line-comment.mjs';
    /* import blocked from './block-comment.mjs'; */
    const text = 'https://example.test/not/an/import.mjs';
    export const f = './not-an-import.mjs';
  `).sort(), ['../b.mjs', './a.mjs', './dynamic.mjs', './named-re-export.mjs', './pin.json', './re-export.mjs', './side-effect.mjs']);
});

test('a script is copied with everything it loads, at the paths it has in the source tree', t => {
  const source = tree(t, {
    'scripts/main.mjs': "import { helper } from './lib/helper.mjs';\nimport { codec } from '../contract/codec.mjs';\nexport const pin = new URL('./pin.json', import.meta.url);\n",
    'scripts/lib/helper.mjs': "export * from './deeper.mjs';\n",
    'scripts/lib/deeper.mjs': "export const deeper = await import('../../plugin/late.mjs');\n",
    'scripts/pin.json': '{}',
    'contract/codec.mjs': "import { createHash } from 'node:crypto';\n",
    'plugin/late.mjs': 'export const late = 1;\n',
    'scripts/unrelated.mjs': 'export const unrelated = 1;\n',
  });
  const destination = tempDir(t, 'source-closure-copy-');
  assert.deepEqual(copySourceClosure(source, ['scripts/main.mjs'], destination),
    ['contract/codec.mjs', 'plugin/late.mjs', 'scripts/lib/deeper.mjs', 'scripts/lib/helper.mjs', 'scripts/main.mjs', 'scripts/pin.json']);
  assert.equal(readFileSync(join(destination, 'scripts/lib/deeper.mjs'), 'utf8'), "export const deeper = await import('../../plugin/late.mjs');\n");
  assert.equal(existsSync(join(destination, 'scripts/unrelated.mjs')), false);
});

test('a module that names a file the tree lacks is an error, not a smaller closure', t => {
  const source = tree(t, { 'scripts/main.mjs': "import './lib/missing.mjs';\n" });
  assert.throws(() => sourceClosure(source, ['scripts/main.mjs']), /scripts\/main\.mjs names \.\/lib\/missing\.mjs, which is no file/);
  assert.throws(() => sourceClosure(source, ['scripts/absent.mjs']), /scripts\/absent\.mjs is named but is no file/);
  assert.throws(() => sourceClosure(source, ['../outside.mjs']), /lies outside/);
});

test('the scripts the fixtures copy bring the temporary-directory helpers they now import', () => {
  const publisher = sourceClosure(repository, ['scripts/publish-release.mjs']).map(file => file.slice(repository.length + 1));
  for (const path of ['scripts/lib/owned-temp-dir.mjs', 'plugin/build.mjs', 'scripts/sea-node.json', 'scripts/sea-codesign.json', 'contract/release-verify.mjs'])
    assert(publisher.includes(path), `${path} is part of what the release publisher loads`);
  assert.deepEqual(sourceClosure(repository, ['scripts/check-boundaries.mjs']).map(file => file.slice(repository.length + 1)).sort(),
    ['scripts/check-boundaries.mjs', 'scripts/lib/temp-dir-guard.mjs']);
});
