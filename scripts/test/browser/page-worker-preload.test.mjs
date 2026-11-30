// The starter page Worker fetches the lazy chunks session creation always needs with its first
// module wave, before its owner asks it to open a session: Chronolog's session runtime and
// IndexedDB store, and QuickJS's FFI and Emscripten loader (the pinned page build's `sessionChunks`).
// Run: node --test scripts/test/browser/page-worker-preload.test.mjs (after `npm run build`).
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, join, extname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from '@playwright/test';
import { BOOT_HINTS_FILE, buildPageDirectory } from '../../../tools/cli/lib/page-derivation.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const types = { '.mjs': 'text/javascript', '.js': 'text/javascript', '.wasm': 'application/wasm', '.json': 'application/json', '.html': 'text/html' };

test('the page Worker requests the session runtime, IndexedDB store and QuickJS loader chunks at start, before its owner asks it to open', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'page-worker-preload-')), out = join(dir, 'dist');
  t.after(() => rm(dir, { recursive: true, force: true }));
  // A workspace with the built SDK installed, building the notes template with the one pinned page build.
  await mkdir(join(dir, 'node_modules/@tendriller'), { recursive: true });
  await symlink(join(root, 'dist/sdk'), join(dir, 'node_modules/@tendriller/core'));
  await buildPageDirectory({ workspaceRoot: dir, pageDir: join(root, 'docs/tutorial/templates/notes'), output: out, sharedDir: join(root, 'docs/tutorial/shared'),
    params: { entry: 'page.mjs', workerEntry: 'worker.mjs', configuration: {} } });
  // The document and Worker have independent builds. The document's optional
  // branch tooling can produce its own runtime chunk in this shared directory;
  // only the Worker's static module wave must preload before session open.
  const chunks = JSON.parse(await readFile(join(out, BOOT_HINTS_FILE), 'utf8')).workerModules.map(path => basename(path));
  const named = prefix => {
    const found = chunks.filter(name => name.startsWith(prefix) && name.endsWith('.mjs'));
    assert.equal(found.length, 1, `one ${prefix}* chunk: ${chunks.join(', ')}`);
    return 'chunks/' + found[0];
  };
  const imports = text => [...text.matchAll(/(?:from|import)\s*"\.\/([^"]+)"/g)].map(match => match[1]);
  // Chronolog's session runtime and IndexedDB store, and QuickJS's FFI and Emscripten loader.
  const session = [named('runtime-'), named('indexeddb-bytes-store-'), named('ffi-'), named('emscripten-module')];
  const store = imports(await readFile(join(out, session[1]), 'utf8')).map(path => 'chunks/' + path);
  const workerStatic = new Set(imports(await readFile(join(out, 'worker.mjs'), 'utf8')));
  for (const path of session) assert.ok(workerStatic.has(path), `worker.mjs imports ${path} statically`);
  for (const path of store) assert.ok(workerStatic.has(path), `and the IndexedDB store's ${path}`);
  const wanted = [...session, ...store];

  const requests = new Map();
  const server = createServer(async (request, response) => {
    const path = decodeURIComponent(new URL(request.url, 'http://x').pathname.slice(1)) || 'index.html';
    if (!requests.has(path)) requests.set(path, performance.now());
    if (path === 'index.html') {
      response.writeHead(200, { 'Content-Type': 'text/html' });
      // The Worker is started and never sent a message: nothing asks it to load or open a session.
      response.end('<!doctype html><script>window.worker = new Worker("./worker.mjs", { type: "module" }); worker.onerror = event => { window.workerError = event.message || "failed"; };</script>');
      return;
    }
    try {
      const body = await readFile(join(out, path));
      response.writeHead(200, { 'Content-Type': types[extname(path)] ?? 'application/octet-stream' });
      response.end(body);
    } catch { response.writeHead(404); response.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  for (let i = 0; i < 100 && !wanted.every(path => requests.has(path)); i++) await new Promise(resolve => setTimeout(resolve, 50));
  const missing = wanted.filter(path => !requests.has(path));
  assert.deepEqual(missing, [], `requested at Worker start: ${[...requests.keys()].join(', ')}`);
  // The eager imports evaluated cleanly: the Worker's own body ran and started its QuickJS compile.
  for (let i = 0; i < 100 && ![...requests.keys()].some(path => path.endsWith('.wasm')); i++) await new Promise(resolve => setTimeout(resolve, 50));
  assert.ok([...requests.keys()].some(path => path.endsWith('.wasm')), 'the Worker body ran');
  assert.equal(await page.evaluate(() => window.workerError ?? null), null);
  const started = requests.get('worker.mjs');
  for (const path of wanted) assert.ok(requests.get(path) - started < 3_000, `${path} requested ${Math.round(requests.get(path) - started)} ms after worker.mjs`);
});
