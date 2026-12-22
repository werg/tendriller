import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { defaultRuntimeImportmap } from '../../contract/sandbox-package.mjs';
import { buildPortablePage } from '../../tools/cli/lib/sandbox-build.mjs';
import { fake } from './helpers/fake.mjs';
import { bareImports } from './helpers/bare-imports.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CONTRIB_TEMPLATES = resolve(ROOT, '../tendriller-contrib/templates');

const NODE_ONLY_SCRIPTS = new Set(['agent.mjs', 'setup.mjs', 'demo.mjs', 'site-preview.mjs', 'source-watch.mjs', 'build.mjs', 'publish.mjs']);
function walkTemplateDirs() {
  const dirs = [];
  for (const parent of [join(ROOT, 'docs/tutorial/templates'), join(ROOT, '.tendriller/templates'), CONTRIB_TEMPLATES]) {
    if (!existsSync(parent)) continue;
    for (const entry of readdirSync(parent, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = join(parent, entry.name);
      if (existsSync(join(dir, 'tendril.json'))) {
        dirs.push({ name: `${relative(resolve(ROOT, '..'), dir)}`, dir });
      }
    }
  }
  if (existsSync(join(ROOT, 'scripts/copy-editor-app/tendril.json'))) {
    dirs.push({ name: 'tendriller/scripts/copy-editor-app', dir: join(ROOT, 'scripts/copy-editor-app') });
  }
  return dirs.sort((a, b) => a.name.localeCompare(b.name));
}

function listJsFiles(dir, prefix = '') {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'dist' || entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listJsFiles(abs, rel));
    else if (/\.(?:m?js|jsx|tsx?)$/u.test(entry.name) && !NODE_ONLY_SCRIPTS.has(entry.name)) out.push({ rel, abs });
  }
  return out;
}

test('every official template browser import (and every contrib template\'s, where tendriller-contrib sits beside this checkout) is covered by contract/sdk-importmap.mjs', () => {
  const importMap = defaultRuntimeImportmap().imports;
  const templates = walkTemplateDirs();
  // The official floor is the same everywhere (CI has no tendriller-contrib beside it); contrib adds its own when it is there
  const contrib = templates.filter(tpl => tpl.dir.startsWith(CONTRIB_TEMPLATES));
  const official = templates.length - contrib.length;
  assert.ok(official >= 9, `Expected >= 9 official declarative templates, found ${official}`);
  if (existsSync(CONTRIB_TEMPLATES)) assert.ok(contrib.length >= 1, `Expected >= 1 contrib declarative template, found ${contrib.length}`);
  const missing = [];
  for (const tpl of templates) {
    for (const file of listJsFiles(tpl.dir)) {
      const src = readFileSync(file.abs, 'utf8');
      for (const spec of bareImports(src)) {
        if (spec === '@tendriller/kit/local') continue;
        if (!Object.hasOwn(importMap, spec)) {
          missing.push(`${tpl.name}/${file.rel} -> ${spec}`);
        }
      }
    }
  }
  assert.deepEqual(missing, [], `Templates import bare SDK specifiers missing from contract/sdk-importmap.mjs:\n${missing.join('\n')}`);
});

test('every standard declarative template builds cleanly with Oxc Wasm (buildPortablePage) and rewrites all bare SDK imports', { timeout: 120_000 }, async () => {
  const templates = walkTemplateDirs().filter(tpl => {
    const manifest = JSON.parse(readFileSync(join(tpl.dir, 'tendril.json'), 'utf8'));
    // Home uses buildHomeBundle (multi-module route split); Desktop bundles desktop-assets & @xterm/xterm.
    if (manifest.name === 'home' || manifest.name === 'desktop' || manifest.name === 'chronolog-desktop' || manifest.name === 'copy-editor') return false;
    return existsSync(join(tpl.dir, manifest.entry ?? 'page.mjs'));
  });
  const contrib = templates.filter(tpl => tpl.dir.startsWith(CONTRIB_TEMPLATES));
  const official = templates.length - contrib.length;
  assert.ok(official >= 6, `Expected >= 6 official portable templates, found ${official}`);
  if (existsSync(CONTRIB_TEMPLATES)) assert.ok(contrib.length >= 2, `Expected >= 2 contrib portable templates, found ${contrib.length}`);

  const appId = 'a'.repeat(64);
  const pubKey = 'b'.repeat(3904);
  const decoder = new TextDecoder();

  for (const tpl of templates) {
    const manifest = JSON.parse(readFileSync(join(tpl.dir, 'tendril.json'), 'utf8'));
    const plan = {
      mode: /** @type {const} */ ('bundle'),
      pageDir: tpl.dir,
      source: { kind: /** @type {const} */ ('declarative'), directory: tpl.dir, manifest, output: join(tpl.dir, 'dist') },
      params: {
        configuration: {
          applicationId: appId,
          page_url: 'https://matrix.example/',
          ...(manifest.worker && typeof manifest.worker === 'object' ? { worker: manifest.worker } : {}),
        },
        html: { params: { title: manifest.title ?? tpl.name }, pageName: tpl.name },
      },
    };
    const context = {
      page: { id: 'p00000000001', name: tpl.name, applicationId: appId, pageUrl: 'https://matrix.example/' },
      signer: { publicKey: pubKey },
      service: 'https://service.example',
    };
    const built = await buildPortablePage({ workspaceRoot: ROOT, writeOutput: false, allowEncrypted: true,
      // A plan and a context with what the bundler reads
      plan: /** @type {typeof fake<Parameters<typeof buildPortablePage>[0]['plan']>} */ (fake)(plan),
      context: /** @type {typeof fake<Parameters<typeof buildPortablePage>[0]['context']>} */ (fake)(context) });
    assert.equal(built.engine, 'tendril-build.wasm', `${tpl.name} should compile with tendril-build.wasm`);
    assert.ok(built.built.has('index.html'), `${tpl.name}: missing index.html`);
    assert.ok(built.built.has('page.mjs'), `${tpl.name}: missing page.mjs`);
    assert.ok(built.built.has('worker.mjs'), `${tpl.name}: missing worker.mjs`);
    for (const [path, bytes] of built.built.entries()) {
      if (!path.endsWith('.mjs')) continue;
      const code = decoder.decode(bytes);
      const leftover = bareImports(code);
      assert.deepEqual(leftover, [], `${tpl.name}/${path} left unresolved bare SDK imports: ${leftover.join(', ')}`);
    }
  }
});
