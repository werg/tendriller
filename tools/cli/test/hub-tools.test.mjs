// CLI unit tests for Repo Tools discovery, manifest validation, esbuild bundling,
// and `.tendriller/tools/copy-editor/actions.mjs` deterministic site-copy patching.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { bundleToolView, discoverRepoTools } from '../lib/hub-tools.mjs';
import { applyEditsToSiteCopy } from '../../../.tendriller/tools/copy-editor/actions.mjs';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));

test('discoverRepoTools finds this repository’s native copy-editor tool and bundles its browser view.mjs cleanly', async () => {
  const tools = await discoverRepoTools(REPO_ROOT);
  const editor = tools.find(t => t.id === 'copy-editor');
  assert.ok(editor, 'expected .tendriller/tools/copy-editor/tool.json to be discovered');
  assert.equal(editor.title, 'Site Copy Editor');
  assert.equal(editor.topic, 'tool/copy-editor');
  assert.equal(editor.kind, 'editor');
  assert.equal(editor.onWatchChange, 'rebuild_preview');
  assert.ok(editor.watchPaths.some(p => p.endsWith('server/src/site-copy.json')));
  assert.ok(editor.reducerPath?.endsWith('reducer.mjs'));
  assert.ok(editor.viewPath?.endsWith('view.mjs'));
  assert.ok(editor.actionsPath?.endsWith('actions.mjs'));

  const bundled = await bundleToolView(editor.viewPath);
  assert.ok(bundled.bytes.byteLength > 1000, 'bundled copy-editor view should be non-empty ESM');
  assert.match(bundled.sha256, /^[0-9a-f]{64}$/);
  const code = Buffer.from(bundled.bytes).toString('utf8');
  assert.match(code, /export\s*\{[^}]*mount/);
});

test('discoverRepoTools rejects escaping relative paths and invalid manifests', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tendril-tool-invalid-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const escapeTool = join(dir, '.tendriller/tools/bad-path');
  await mkdir(escapeTool, { recursive: true });
  await writeFile(join(escapeTool, 'tool.json'), JSON.stringify({
    id: 'bad-path',
    title: 'Escaping Tool',
    view: '../../secret.mjs',
  }));
  await assert.rejects(() => discoverRepoTools(dir), { code: 'tool_manifest_invalid' });

  await writeFile(join(escapeTool, 'tool.json'), JSON.stringify({
    id: 'bad-path',
    title: 'Bad Kind',
    kind: 'malware',
  }));
  await assert.rejects(() => discoverRepoTools(dir), { code: 'tool_manifest_invalid' });
});

test('applyEditsToSiteCopy patches nested keys & array indices on site-copy.json deterministically and rejects unknown paths', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'tendril-copy-patch-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const copyPath = join(dir, 'site-copy.json');
  const realCopy = JSON.parse(await readFile(join(REPO_ROOT, 'server/src/site-copy.json'), 'utf8'));
  await writeFile(copyPath, JSON.stringify(realCopy, null, 2) + '\n');

  const applied = applyEditsToSiteCopy(copyPath, [
    { key: 'home.hero.title', before: realCopy.home.hero.title, after: 'Collaborative\u00a0local-first apps' },
    { key: 'home.hero.ribbon.0', before: realCopy.home.hero.ribbon[0], after: 'Zero-trust E2EE' },
  ]);
  assert.deepEqual(applied, ['home.hero.title', 'home.hero.ribbon.0']);

  const updated = JSON.parse(await readFile(copyPath, 'utf8'));
  assert.equal(updated.home.hero.title, 'Collaborative local-first apps', 'NBSP normalized to ASCII space');
  assert.equal(updated.home.hero.ribbon[0], 'Zero-trust E2EE', 'numeric array index patched cleanly');

  assert.throws(
    () => applyEditsToSiteCopy(copyPath, [{ key: 'home.nonexistent.field', before: '', after: 'nope' }]),
    /Unknown copy key path/,
  );
  assert.throws(() => applyEditsToSiteCopy(copyPath, [
    { key: 'home.hero.ribbon.0', before: updated.home.hero.ribbon[0], after: 'New ribbon' },
    { key: 'home.hero.title', before: realCopy.home.hero.title, after: 'Stale title' },
  ]), { code: 'copy_edit_conflict' });
  assert.deepEqual(JSON.parse(await readFile(copyPath, 'utf8')), updated);

});
