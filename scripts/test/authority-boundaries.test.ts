import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { copySourceClosure } from './helpers/source-closure.ts';
import { tempDir } from './helpers/temp-dir.ts';

test('the host neither imports nor bundles the code that holds participant keys', (t) => {
  const root = tempDir(t, 'tendriller-boundary-');
  const write = (name: string, value: string | unknown): void => {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), typeof value === 'string' ? value : JSON.stringify(value));
  };
  for (const name of ['server/src', 'runtime/src', 'contract', 'dist/sdk', 'session']) {
    mkdirSync(join(root, name), { recursive: true });
  }
  copySourceClosure(resolve(import.meta.dirname, '../..'), ['scripts/check-boundaries.ts'], root);
  execFileSync('git', ['init', '-q'], { cwd: root });
  write('session/home-link.ts', "export { link } from '@chronolog/peer-session/browser';\n");
  write('session/home-signin.ts', "export { link } from './home-link.ts';\n");
  const signing = 'node_modules/@chronolog/peer-session/signing.mjs';
  write('dist/engine/inputs.json', [signing]);
  write('dist/engine/worker.mjs', 'export default {};\n');
  write('dist/runtime/inputs.json', []);
  write('dist/tools-inputs.json', []);
  const run = () => {
    execFileSync('git', ['add', '-A'], { cwd: root });
    return spawnSync(process.execPath, [join(root, 'scripts/check-boundaries.ts')], { encoding: 'utf8' });
  };
  const clean = run();
  assert.equal(clean.status, 0, clean.stderr);
  write('server/src/page.ts', "import { derive } from '../../session/keyring.mjs';\n");
  assert.match(run().stderr, /sits below that layer/);
  write('server/src/page.ts', '');
  write('dist/engine/inputs.json', [signing, 'session/keyring.mjs']);
  assert.match(run().stderr, /Worker includes participant-owner code/);
});
