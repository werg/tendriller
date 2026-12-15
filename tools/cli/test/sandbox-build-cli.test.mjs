import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildDirectoryWithSandboxWasm } from '../lib/sandbox-directory-build.mjs';
import { BOOLEAN, parseArgs } from '../lib/args.mjs';

test('CLI --sandbox flag is a boolean switch and buildDirectoryWithSandboxWasm compiles TSX + worker with zero esbuild', async () => {
  assert.equal(BOOLEAN.has('sandbox'), true);
  const parsed = parseArgs(['page', 'build', 'demo', '--sandbox']);
  assert.equal(parsed.cmd, 'page');
  assert.deepEqual(parsed.args, ['build', 'demo']);
  assert.equal(parsed.flags.sandbox, true);

  const dir = await mkdtemp(join(tmpdir(), 'tendril-sandbox-cli-'));
  const pageDir = join(dir, 'page');
  const outDir = join(dir, 'dist');
  try {
    await mkdir(pageDir, { recursive: true });
    await writeFile(join(pageDir, 'tendril.json'), JSON.stringify({
      format: 'tendriller-page/v1',
      name: 'cli-sandbox-demo',
      entry: 'page.tsx',
      html: 'index.html',
    }));
    await writeFile(join(pageDir, 'index.html'), '<!doctype html><html><head><title>CLI Sandbox</title></head><body><script type="module" src="./page.mjs"></script></body></html>');
    await writeFile(join(pageDir, 'helper.ts'), 'export function tag(x: string): string { return `[${x}]`; }\n');
    await writeFile(join(pageDir, 'page.tsx'), [
      "import { openBrowserOwner } from '@tendriller/core/browser-owner';",
      "import { tag } from './helper.ts';",
      'export const label: string = tag(typeof openBrowserOwner);',
    ].join('\n'));
    await writeFile(join(pageDir, 'domain.mjs'), 'export const definition = { id: "cli-sandbox-demo" };\nexport function reduce(s) { return { ok: true, state: s ?? {} }; }\n');

    const res = await buildDirectoryWithSandboxWasm({ pageDir, output: outDir });
    assert.equal(res.engine, 'tendril-build.wasm');
    assert.equal(res.protocol, 'tendriller-page-build/v3-wasm');
    assert.ok(res.treeRoot.startsWith('cas:sha256-'));
    assert.equal(res.lint?.ok, true);

    const html = await readFile(join(outDir, 'index.html'), 'utf8');
    const pageJs = await readFile(join(outDir, 'page.mjs'), 'utf8');
    const workerJs = await readFile(join(outDir, 'worker.mjs'), 'utf8');
    const boot = JSON.parse(await readFile(join(outDir, 'tendriller-boot.json'), 'utf8'));

    assert.ok(html.includes('<script type="importmap">'));
    assert.ok(html.includes('/_tendril/sdk/core-browser-owner.mjs'));
    assert.ok(pageJs.includes('./helper.mjs'));
    assert.ok(pageJs.includes('/_tendril/sdk/core-browser-owner.mjs'));
    assert.ok(!pageJs.includes(': string'));
    assert.ok(workerJs.includes('/_tendril/sdk/kit-page-worker.mjs'));
    assert.ok(res.startup.hintedFiles >= 3);
    assert.ok(res.startup.hintedBytes > 0);
    assert.equal(boot.protocol, 'tendriller-page-build/v3-wasm');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
