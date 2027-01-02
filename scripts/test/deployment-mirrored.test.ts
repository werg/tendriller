import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { listMirrored, packDeployment, restoreMirrored } from '../deployment-bundle.ts';
import { tempDir } from './helpers/temp-dir.ts';

const runtime = 'a'.repeat(64);
const write = (root: string, path: string, body: string): void => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), body);
};

test('a runtime file that is also served goes into the deployment once and is unpacked into both places', t => {
  const root = tempDir(t, 'deployment-mirrored-');
  for (const path of ['dist/engine/e', 'dist/sdk/s', 'dist/kit/k', 'dist/tools/t', 'server/src/runtime-release.json', 'server/src/webcat-site.json']) write(root, path, path);
  write(root, 'dist/runtime/assets/wasm/engine.wasm', 'the same bytes');
  write(root, `server/public/_tendril/runtime/${runtime}/wasm/engine.wasm`, 'the same bytes');
  write(root, 'dist/runtime/assets/changed.js', 'as built');
  write(root, `server/public/_tendril/runtime/${runtime}/changed.js`, 'as served');
  write(root, 'dist/runtime/assets/only-built.js', 'only built');
  listMirrored(root, runtime);
  const archive = join(tempDir(t, 'deployment-mirrored-out-'), 'deployment.tgz');
  packDeployment(root, archive);
  const names = execFileSync('tar', ['-tzf', archive], { encoding: 'utf8' }).split('\n');
  assert.ok(!names.includes('dist/runtime/assets/wasm/engine.wasm'), 'the copy is left out');
  assert.ok(names.includes('dist/runtime/assets/changed.js') && names.includes('dist/runtime/assets/only-built.js'));

  const unpacked = tempDir(t, 'deployment-unpacked-');
  execFileSync('tar', ['-xzf', archive, '-C', unpacked]);
  restoreMirrored(unpacked);
  assert.equal(readFileSync(join(unpacked, 'dist/runtime/assets/wasm/engine.wasm'), 'utf8'), 'the same bytes');
  assert.equal(readFileSync(join(unpacked, 'dist/runtime/assets/changed.js'), 'utf8'), 'as built');
  const again = join(tempDir(t, 'deployment-again-'), 'deployment.tgz');
  packDeployment(unpacked, again);
  assert.deepEqual(readFileSync(again), readFileSync(archive), 'a restored tree packs to the same bytes');
});
