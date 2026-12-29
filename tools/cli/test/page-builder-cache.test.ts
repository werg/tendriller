import assert from 'node:assert/strict';
import { chmod, mkdir, readdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { createWasmPageExecutor, type SdkRuntime } from '../lib/wasm-page-build.ts';
import { tempDir } from '../../../scripts/test/helpers/temp-dir.ts';

const text = (value: string): Uint8Array => new TextEncoder().encode(value);
const imports = { '@tendriller/kit': './runtime/kit.mjs' };
const runtime: SdkRuntime = { imports, files: new Map([['runtime/kit.mjs', text('export const syncState = "Hi";')], ['importmap.json', text(JSON.stringify({ imports }))]]) };

async function build(title: string): Promise<Record<string, string>> {
  const wasm = createWasmPageExecutor();
  try {
    const { built } = await wasm.build({ runtime, configuration: { title }, files: new Map([
      ['page/tendril.json', text(JSON.stringify({ format: 'tendriller-page/v1', name: 'sample', entry: 'page.ts' }))],
      ['page/index.html', text('<head></head><body><script type="module" src="./page.mjs"></script></body>')],
      ['page/page.ts', text(`import { syncState } from "@tendriller/kit"; const title: string = syncState + ${JSON.stringify(title)}; document.title = title;`)],
      ['page/worker.mjs', text('export default {};')],
    ]) });
    return Object.fromEntries([...built].map(([path, bytes]) => [path, Buffer.from(bytes).toString()]).sort());
  } finally { await wasm.close(); }
}

test('the page builder is kept ready for the next command, and builds the same pages from there', async t => {
  const cache = tempDir(t, 'page-builder-'), dir = join(cache, 'tendriller', 'page-builder'), before = process.env.XDG_CACHE_HOME;
  process.env.XDG_CACHE_HOME = cache;
  t.after(() => { if (before === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = before; });
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, 'unused'), '');
  await utimes(join(dir, 'unused'), new Date(0), new Date(0));

  const first = await build('one'), [name, ...others] = await readdir(dir), file = join(dir, name ?? '');
  assert.match(first['page.mjs'] ?? '', /one/u);
  assert.match(name ?? '', /^[0-9a-f]{64}$/u);
  assert.deepEqual(others, [], 'what no command used for a week is gone');
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o077, 0);
  const kept = await readFile(file);
  assert.equal(kept.includes('document.title'), false, 'nothing of a page is in it');

  const { ino, mtimeMs } = await stat(file);
  assert.deepEqual(await build('one'), first);
  assert.notDeepEqual(await build('two'), first, 'a build starts from an empty drive');
  assert.deepEqual([(await stat(file)).ino, (await stat(file)).mtimeMs], [ino, mtimeMs], 'made once');

  // One that is damaged is made again
  kept[kept.length >> 1]! ^= 1;
  await writeFile(file, kept);
  assert.deepEqual(await build('one'), first);
  assert.notDeepEqual(await readFile(file), kept);

  // What others may write to does not run here
  if (process.platform !== 'win32') {
    await chmod(dir, 0o777);
    const { mtimeMs: then } = await stat(file);
    assert.deepEqual(await build('one'), first);
    assert.equal((await stat(file)).mtimeMs, then);
  }
});
