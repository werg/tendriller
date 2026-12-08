import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { copyForkSource, mergeWorkspacePages } from '../lib/page-forks.mjs';
import { parseArgs } from '../lib/args.mjs';

test('fork flags are boolean; merges are not on the page log yet', async () => {
  const parsed = parseArgs(['page', 'fork', 'notes', 'experiment', '--clean', '--no-publish']);
  assert.deepEqual(parsed.args, ['fork', 'notes', 'experiment']);
  assert.deepEqual(parsed.flags, { clean: true, 'no-publish': true });
  await assert.rejects(mergeWorkspacePages({}, { source: 'a', target: 'b' }), { code: 'fork_merge_unported' });
});

test('source copying excludes private stores/builds, retries exact files and refuses to overwrite edited code', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tendril-fork-source-'));
  try {
    const source = join(root, 'pages', 'notes');
    await mkdir(join(source, 'dist'), { recursive: true });
    await mkdir(join(source, '.tendriller'), { recursive: true });
    await writeFile(join(source, 'agent.mjs'), 'export const source = true;');
    await writeFile(join(source, 'configuration.json'), 'private page URL');
    await writeFile(join(source, '.env'), 'TOKEN=secret');
    await writeFile(join(source, 'dist', 'old.js'), 'old build');
    await writeFile(join(source, '.tendriller', 'keys.json'), 'private key');
    const provenance = { parentLogId: 'a'.repeat(64), logId: 'b'.repeat(64), mode: 'closed' };
    await copyForkSource({ root }, 'notes', 'experiment', provenance);
    await copyForkSource({ root }, 'notes', 'experiment', provenance);
    assert.equal(await readFile(join(root, 'pages', 'experiment', 'agent.mjs'), 'utf8'), 'export const source = true;');
    for (const name of ['configuration.json', '.env', 'dist/old.js', '.tendriller/keys.json'])
      await assert.rejects(readFile(join(root, 'pages', 'experiment', name)), { code: 'ENOENT' });
    await writeFile(join(root, 'pages', 'experiment', 'agent.mjs'), 'edited fork');
    await assert.rejects(copyForkSource({ root }, 'notes', 'experiment', provenance), { code: 'fork_source_changed' });
    assert.equal(await readFile(join(root, 'pages', 'experiment', 'agent.mjs'), 'utf8'), 'edited fork');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('source copying refuses symlinks instead of following them into another workspace or private file', async () => {
  const root = await mkdtemp(join(tmpdir(), 'tendril-fork-link-'));
  try {
    await mkdir(join(root, 'pages', 'notes'), { recursive: true });
    await writeFile(join(root, 'private.json'), 'secret');
    await symlink(join(root, 'private.json'), join(root, 'pages', 'notes', 'secrets.json'));
    await assert.rejects(copyForkSource({ root }, 'notes', 'experiment', {}), { code: 'fork_source_symlink' });
  } finally { await rm(root, { recursive: true, force: true }); }
});
