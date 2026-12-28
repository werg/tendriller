import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import test from 'node:test';
import { packSeaRuntime } from '../sea.ts';
import { tempDir } from './helpers/temp-dir.ts';

interface SeaLauncher {
  esbuildServiceScript(argv: string[], env: Record<string, string | undefined>): { rest: string[] } | null;
  privateDirectory(path: string): boolean;
  ensurePrivateDirectory(path: string): boolean;
  extractRuntime(packed: Buffer, destination: string): void;
}

const require = createRequire(import.meta.url);
const { esbuildServiceScript, privateDirectory, ensurePrivateDirectory, extractRuntime } = require('../../tools/sea/launcher.cjs') as SeaLauncher;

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

test('the launcher unpacks the runtime the build packs, and refuses a cut-off one', t => {
  const source = tempDir(t, 'sea-pack-');
  mkdirSync(join(source, 'node_modules', 'dep', 'bin'), { recursive: true });
  writeFileSync(join(source, 'node_modules', 'dep', 'bin', 'run'), '#!/bin/sh\n', { mode: 0o755 });
  writeFileSync(join(source, 'package.json'), '{"type":"module"}\n');
  const packed = packSeaRuntime(source);

  const out = tempDir(t, 'sea-unpack-');
  extractRuntime(packed, out);
  assert.equal(readFileSync(join(out, 'package.json'), 'utf8'), '{"type":"module"}\n');
  assert.equal(readFileSync(join(out, 'node_modules', 'dep', 'bin', 'run'), 'utf8'), '#!/bin/sh\n');
  if (posix) assert.ok(statSync(join(out, 'node_modules', 'dep', 'bin', 'run')).mode & 0o100, 'an executable stays one');

  assert.throws(() => extractRuntime(packed.subarray(0, packed.length - 8), tempDir(t, 'sea-cut-')), { code: 'Z_BUF_ERROR' });
});
