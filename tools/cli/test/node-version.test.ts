// The npm kit's executables refuse a Node older than 24 before anything else loads, and point to the standalone binary.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { hiddenStandaloneBinary, nodeVersionProblem } from '../lib/node-version.ts';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.ts';

const tools = fileURLToPath(new URL('../..', import.meta.url));

test('an npm copy that hides an installed standalone binary names it', (t) => {
  const home = tempDir(t, 'tendril-hidden-');
  const npm = join(home, 'npm');
  const bin = join(home, '.local', 'bin');
  for (const directory of [npm, bin]) mkdirSync(directory, { recursive: true });
  writeFileSync(join(npm, 'tendril'), '#!/usr/bin/env node\n');
  writeFileSync(join(bin, 'tendril'), '#!/bin/sh\n');
  assert.equal(hiddenStandaloneBinary({ PATH: `${npm}:${bin}`, HOME: home }, 'linux'), null, 'a script or a wrapper is no standalone binary');
  truncateSync(join(bin, 'tendril'), 64 * 1024 * 1024);
  for (const PATH of [`${npm}:${bin}`, npm]) assert.equal(hiddenStandaloneBinary({ PATH, HOME: home }, 'linux'), join(bin, 'tendril'));
  const problem = nodeVersionProblem('22.22.1', 'tendril', { otherRuntime: false, standalone: join(bin, 'tendril') });
  assert.ok(problem);
  assert.equal(problem.standalone, join(bin, 'tendril'));
  assert.match(problem.message, /installed at .*\.local\/bin\/tendril, but this npm copy comes first on PATH/);
});

test('every executable refuses an older Node at startup, before loading the command', (t) => {
  const directory = tempDir(t, 'tendril-node-version-');
  // Report Node 22.15.0 to everything that loads after this preload.
  const preload = join(directory, 'node22.mjs');
  writeFileSync(preload, "Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '22.15.0' } });\n");
  for (const [name, entry] of [
    ['tendril', 'cli/bin/tendril.ts'],
    ['git-remote-tendril', 'cli/bin/git-remote-tendril.ts'],
    ['tendril-preview', 'preview/bin/tendril-preview.ts'],
  ]) {
    const result = spawnSync(process.execPath, ['--import', preload, join(tools, entry), '--version'], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 1, `${name}: ${result.stderr}`);
    assert.equal(result.stdout, '', `${name} printed nothing else`);
    const { error } = JSON.parse(result.stderr.trim().split('\n').at(-1) ?? '') as { error: { code: string; node: string; message: string } };
    assert.equal(error.code, 'node_unsupported');
    assert.equal(error.node, '22.15.0');
    assert.match(error.message, new RegExp(`^${name} needs Node 24 or newer`));
  }
});
