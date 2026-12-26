import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildPortablePage } from '../../tools/cli/lib/sandbox-build.ts';
import type { PageManifest } from '../../contract/source-types.d.mts';
import { fake } from './helpers/fake.ts';
import { bareImports } from './helpers/bare-imports.ts';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CONTRIB_TEMPLATES = resolve(ROOT, '../tendriller-contrib/templates');
function walkTemplateDirs(): { name: string; dir: string }[] {
  const dirs: { name: string; dir: string }[] = [];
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

test('every standard declarative template builds cleanly with Oxc Wasm (buildPortablePage) and rewrites all bare SDK imports', { timeout: 120_000 }, async () => {
  const templates = walkTemplateDirs().filter(tpl => {
    const manifest = JSON.parse(readFileSync(join(tpl.dir, 'tendril.json'), 'utf8')) as PageManifest;
    // Home uses buildHomeBundle (multi-module route split); Desktop bundles desktop-assets & @xterm/xterm.
    if (manifest.name === 'home' || manifest.name === 'desktop' || manifest.name === 'chronolog-desktop' || manifest.name === 'copy-editor') return false;
    return existsSync(join(tpl.dir, manifest.entry ?? 'page.mjs'));
  });

  const appId = 'a'.repeat(64);
  const pubKey = 'b'.repeat(3904);
  const decoder = new TextDecoder();

  for (const tpl of templates) {
    const manifest = JSON.parse(readFileSync(join(tpl.dir, 'tendril.json'), 'utf8')) as PageManifest;
    const plan = {
      mode: 'bundle' as const,
      pageDir: tpl.dir,
      source: { kind: 'declarative' as const, directory: tpl.dir, manifest, output: join(tpl.dir, 'dist') },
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
      plan: fake<Parameters<typeof buildPortablePage>[0]['plan']>(plan as unknown as Parameters<typeof buildPortablePage>[0]['plan']),
      context: fake<Parameters<typeof buildPortablePage>[0]['context']>(context) });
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
