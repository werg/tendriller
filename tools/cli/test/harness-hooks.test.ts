import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chmod, lstat, mkdir, readFile, readdir, stat, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { hooksConfig, inspectHooks, installHooks, removeHooks } from '../lib/harness-hooks.ts';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.ts';

const json = async (path: string) => JSON.parse(await readFile(path, 'utf8')) as Record<string, any>;

test('our hooks go in and out of a harness file without touching the person\'s own', async (t) => {
  const path = join(tempDir(t, 'harness-hooks-'), 'settings.json');
  const lint = { type: 'command', command: './lint.sh' };
  // One entry with a hook of the person's and an earlier one of ours
  const own = { model: 'x', hooks: { Stop: [{ hooks: [lint, { type: 'command', command: 'tendril session hook stop-old' }] }] } };
  await writeFile(path, JSON.stringify(own));
  const config = hooksConfig('claude-code');

  assert.equal(await inspectHooks(path, config), 'outdated');
  assert.equal(await installHooks(path, config), 'updated');
  const installed = await json(path);
  assert.equal(installed.model, 'x');
  assert.deepEqual(installed.hooks.Stop[0], { hooks: [lint] });
  assert.equal(installed.hooks.Stop.length, 2);
  assert.equal(await inspectHooks(path, config), 'current');
  assert.equal(await installHooks(path, config), 'unchanged');

  assert.equal(await removeHooks(path, { dryRun: true }), 'removed');
  assert.equal(await inspectHooks(path, config), 'current', 'a dry run changes nothing');
  assert.equal(await removeHooks(path), 'removed');
  assert.deepEqual(await json(path), { model: 'x', hooks: { Stop: [{ hooks: [lint] }] } });
  assert.equal(await removeHooks(path), 'absent');
});

test('a harness file keeps its mode and its link, and one that is not JSON is left alone', { skip: process.platform === 'win32' }, async (t) => {
  const dir = tempDir(t, 'harness-hooks-');
  const real = join(dir, 'dotfiles', 'settings.json');
  const path = join(dir, 'settings.json');
  await mkdir(join(dir, 'dotfiles'));
  await writeFile(real, '{}');
  await chmod(real, 0o600);
  await symlink(real, path);
  const config = hooksConfig('codex');
  assert.equal(await installHooks(path, config), 'updated');
  assert.equal((await lstat(path)).isSymbolicLink(), true);
  assert.equal((await stat(real)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(join(dir, 'dotfiles')), ['settings.json'], 'nothing is left beside it');

  await writeFile(real, '{ not json');
  await assert.rejects(installHooks(path, config), { code: 'hook_config_invalid' });
  assert.equal(await readFile(real, 'utf8'), '{ not json');
});
