import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { tempDir } from './helpers/temp-dir.ts';

interface SeaLauncher {
  esbuildServiceScript(argv: string[], env: Record<string, string | undefined>): { rest: string[] } | null;
  privateDirectory(path: string): boolean;
  ensurePrivateDirectory(path: string): boolean;
}

const require = createRequire(import.meta.url);
const { esbuildServiceScript, privateDirectory, ensurePrivateDirectory } = require('../../tools/sea/launcher.cjs') as SeaLauncher;

const posix = typeof process.getuid === 'function';

test('the SEA cache is used only when it is a real directory no other user can write', { skip: !posix }, t => {
  const base = tempDir(t, 'sea-launcher-');
  const own = join(base, 'own');
  assert.equal(ensurePrivateDirectory(own), true);
  const shared = join(base, 'shared');
  mkdirSync(shared);
  chmodSync(shared, 0o777);
  assert.equal(privateDirectory(shared), false, 'a world-writable cache (a shared /tmp path) is refused');
  chmodSync(shared, 0o775);
  assert.equal(privateDirectory(shared), false, 'a group-writable cache is refused');
  const link = join(base, 'link');
  symlinkSync(own, link);
  assert.equal(privateDirectory(link), false, 'a symlinked cache is refused');
  assert.equal(privateDirectory(join(base, 'missing')), false);
});

test('only the hydrated runtime\'s own esbuild-wasm service script runs in-process', t => {
  const runtime = tempDir(t, 'sea-runtime-');
  const bin = join(runtime, 'node_modules', 'esbuild-wasm', 'bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'esbuild'), '');
  const elsewhere = join(tempDir(t, 'sea-elsewhere-'), 'esbuild-wasm', 'bin');
  mkdirSync(elsewhere, { recursive: true });
  writeFileSync(join(elsewhere, 'esbuild'), '');
  const env = { TENDRIL_SEA_RUNTIME_DIR: runtime };

  const own = esbuildServiceScript(['sea', join(bin, 'esbuild'), '--service=1'], env);
  assert.deepEqual(own?.rest, ['--service=1']);
  assert.equal(esbuildServiceScript(['sea', join(elsewhere, 'esbuild'), '--service=1'], env), null, 'a planted script elsewhere is not run');
  assert.equal(esbuildServiceScript(['sea', join(bin, 'esbuild')], {}), null, 'no runtime named: nothing runs');
  assert.equal(esbuildServiceScript(['sea', 'deploy', 'x'], env), null);
});
