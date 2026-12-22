// The npm kit's executables refuse a Node older than 24 before anything else loads, and point to the standalone binary.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MINIMUM_NODE_MAJOR, hiddenStandaloneBinary, nodeVersionProblem } from '../lib/node-version.mjs';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.mjs';

const tools = fileURLToPath(new URL('../..', import.meta.url));

test('Node 24 and newer are supported; Node 22 and older are refused with the binary as the way out', () => {
  assert.equal(MINIMUM_NODE_MAJOR, 24);
  for (const version of ['24.0.0', '24.22.2', 'v25.1.0', '26.0.0-pre']) assert.equal(nodeVersionProblem(version, 'tendril', { otherRuntime: false, standalone: null }), null, version);
  for (const version of ['22.15.0', '22.20.1', '20.19.0', '23.11.0', 'v18.0.0', 'garbage']) {
    const problem = nodeVersionProblem(version, 'tendril', { otherRuntime: false, standalone: null });
    assert.equal(problem?.code, 'node_unsupported', version);
    assert.equal(problem.required, '>=24');
    assert.match(problem.message, /needs Node 24 or newer/);
    assert.match(problem.message, new RegExp(`this is Node ${version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(problem.message, /standalone tendril binary/);
    assert.match(problem.message, /docs\/tools\/CLI\.md#install/);
  }
  // Bun and Deno report their own Node-compatibility versions; the minimum is about Node.
  assert.equal(nodeVersionProblem('22.0.0', 'tendril', { otherRuntime: true }), null);
});

test('an npm copy that hides an installed standalone binary names it', t => {
  const home = tempDir(t, 'tendril-hidden-'), npm = join(home, 'npm'), bin = join(home, '.local', 'bin');
  for (const directory of [npm, bin]) mkdirSync(directory, { recursive: true });
  writeFileSync(join(npm, 'tendril'), '#!/usr/bin/env node\n');
  writeFileSync(join(bin, 'tendril'), '#!/bin/sh\n');
  assert.equal(hiddenStandaloneBinary({ PATH: `${npm}:${bin}`, HOME: home }, 'linux'), null, 'a script or a wrapper is no standalone binary');
  truncateSync(join(bin, 'tendril'), 64 * 1024 * 1024);
  for (const PATH of [`${npm}:${bin}`, npm]) assert.equal(hiddenStandaloneBinary({ PATH, HOME: home }, 'linux'), join(bin, 'tendril'));
  const problem = nodeVersionProblem('22.22.1', 'tendril', { otherRuntime: false, standalone: join(bin, 'tendril') });
  assert.equal(problem.standalone, join(bin, 'tendril'));
  assert.match(problem.message, /installed at .*\.local\/bin\/tendril, but this npm copy comes first on PATH/);
});

test('every executable refuses an older Node at startup, before loading the command', t => {
  const directory = tempDir(t, 'tendril-node-version-');
  // Report Node 22.15.0 to everything that loads after this preload.
  const preload = join(directory, 'node22.mjs');
  writeFileSync(preload, "Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '22.15.0' } });\n");
  for (const [name, entry] of [['tendril', 'cli/bin/tendril.mjs'], ['git-remote-tendril', 'cli/bin/git-remote-tendril.mjs'], ['tendril-preview', 'preview/bin/tendril-preview.mjs']]) {
    const result = spawnSync(process.execPath, ['--import', preload, join(tools, entry), '--version'], { encoding: 'utf8', timeout: 30_000 });
    assert.equal(result.status, 1, `${name}: ${result.stderr}`);
    assert.equal(result.stdout, '', `${name} printed nothing else`);
    const { error } = JSON.parse(result.stderr.trim().split('\n').at(-1));
    assert.equal(error.code, 'node_unsupported');
    assert.equal(error.node, '22.15.0');
    assert.match(error.message, new RegExp(`^${name} needs Node 24 or newer`));
  }
});
