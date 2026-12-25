import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadNativeJets, resolveNativeJetsModule } from '../lib/wasm-page-build.mjs';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.mjs';

test('resolveNativeJetsModule falls back across workspace shared/, workspace @tendriller/kit, sibling repo source, and null', async t => {
  const base = tempDir(t, 'tendril-wasm-jets-');
  const fakeCliLib = join(base, 'unbuilt-repo', 'tools', 'cli', 'lib');
  const fakeFromUrl = pathToFileURL(join(fakeCliLib, 'wasm-page-build.mjs')).href;
  await mkdir(fakeCliLib, { recursive: true });

  // 1. Completely isolated checkout with no dist/, no @tendriller/kit, and no docs/tutorial/shared
  assert.equal(resolveNativeJetsModule({ workspaceRoot: null, seaDir: null, fromUrl: fakeFromUrl }), null);
  assert.equal(await loadNativeJets({ workspaceRoot: null, seaDir: null, fromUrl: fakeFromUrl, env: {} }), undefined);

  // 2. Sibling repo source checkout fallback (docs/tutorial/shared/helpers/native-jets.mjs) without dist/
  const siblingJets = join(base, 'unbuilt-repo', 'docs', 'tutorial', 'shared', 'helpers', 'native-jets.mjs');
  await mkdir(join(base, 'unbuilt-repo', 'docs', 'tutorial', 'shared', 'helpers'), { recursive: true });
  await writeFile(siblingJets, 'export async function nativeJets() { return { source: "repo-sibling" }; }\n');
  assert.equal(resolveNativeJetsModule({ workspaceRoot: null, seaDir: null, fromUrl: fakeFromUrl }), siblingJets);
  assert.deepEqual(await loadNativeJets({ workspaceRoot: null, seaDir: null, fromUrl: fakeFromUrl, env: {} }), { source: 'repo-sibling' });

  // 3. Workspace node_modules/@tendriller/kit takes precedence over sibling repo checkout
  const workspace = join(base, 'workspace');
  const pkgDir = join(workspace, 'node_modules', '@tendriller', 'kit', 'helpers');
  await mkdir(pkgDir, { recursive: true });
  await writeFile(join(workspace, 'package.json'), JSON.stringify({ name: 'ws', type: 'module' }));
  await writeFile(join(workspace, 'node_modules', '@tendriller', 'kit', 'package.json'),
    JSON.stringify({ name: '@tendriller/kit', type: 'module', exports: { './helpers/*': './helpers/*.mjs' } }));
  const pkgJets = join(pkgDir, 'native-jets.mjs');
  await writeFile(pkgJets, 'export async function nativeJets() { return { source: "workspace-kit" }; }\n');
  assert.equal(resolveNativeJetsModule({ workspaceRoot: workspace, seaDir: null, fromUrl: fakeFromUrl }), pkgJets);
  assert.deepEqual(await loadNativeJets({ workspaceRoot: workspace, seaDir: null, fromUrl: fakeFromUrl, env: {} }), { source: 'workspace-kit' });

  // 4. Workspace shared/helpers/native-jets.mjs takes highest precedence
  const localJets = join(workspace, 'shared', 'helpers', 'native-jets.mjs');
  await mkdir(join(workspace, 'shared', 'helpers'), { recursive: true });
  await writeFile(localJets, 'export async function nativeJets() { return { source: "workspace-shared" }; }\n');
  assert.equal(resolveNativeJetsModule({ workspaceRoot: workspace, seaDir: null, fromUrl: fakeFromUrl }), localJets);
  assert.deepEqual(await loadNativeJets({ workspaceRoot: workspace, seaDir: null, fromUrl: fakeFromUrl, env: {} }), { source: 'workspace-shared' });

  // 5. Explicit opt-out env flags skip resolution and return undefined
  assert.equal(await loadNativeJets({ workspaceRoot: workspace, seaDir: null, fromUrl: fakeFromUrl, env: { CHRONOLOG_JETS: '0' } }), undefined);
  assert.equal(await loadNativeJets({ workspaceRoot: workspace, seaDir: null, fromUrl: fakeFromUrl, env: { CHRONOLOG_WASI_JET: '0' } }), undefined);
});

test('loadNativeJets swallows broken or throwing native-jets modules cleanly', async t => {
  const base = tempDir(t, 'tendril-wasm-jets-fail-');
  const workspace = join(base, 'workspace');
  const localJets = join(workspace, 'shared', 'helpers', 'native-jets.mjs');
  await mkdir(join(workspace, 'shared', 'helpers'), { recursive: true });
  await writeFile(localJets, 'export async function nativeJets() { throw new Error("addon_missing"); }\n');
  assert.equal(await loadNativeJets({ workspaceRoot: workspace, seaDir: null, env: {} }), undefined);
});
