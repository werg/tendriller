// First-visit boot waterfall: the page runtime starts the page Worker from the document and
// compiles the Worker's WASM from the document's preloaded responses, so neither waits for the
// page's own modules. SQLite-CAS is a lazy builtin: the document preloads and compiles it only for a
// page whose programs use SQL (the host names it, server/src/log-builtins.ts), as this one does. Served the way the host serves a starter page: the build's boot hints as
// Link headers (server/src/boot-hints.ts) and `__TENDRIL__.boot`, the build's own <link> hints
// in the HTML, and the runtime's prestart (runtime/src/prestart.ts) ahead of the page module.
// page.mjs is held back for PAGE_DELAY_MS, standing in for a slow page module graph.
// Run: node --test scripts/test/browser/page-boot-prestart.test.mjs (after `npm run build`).
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from '@playwright/test';
import { build } from 'esbuild';
import { BOOT_HINTS_FILE, buildPageDirectory } from '../../../tools/cli/lib/page-derivation.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const types = { '.mjs': 'text/javascript', '.js': 'text/javascript', '.wasm': 'application/wasm', '.json': 'application/json', '.html': 'text/html' };
const PAGE_DELAY_MS = 1_500;

async function bundled(entry, globalName) {
  const result = await build({ entryPoints: [entry], bundle: true, write: false, format: 'iife', globalName, platform: 'browser', target: 'es2022', logLevel: 'silent' });
  return result.outputFiles[0].text;
}

test('the runtime starts the page Worker and its WASM compiles before page.mjs has loaded; every preload is used', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'page-boot-prestart-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const src = join(dir, 'src'), out = join(dir, 'dist');
  await mkdir(src);
  // The workspace installs the built SDK, as `npm ci` in a kit does.
  await mkdir(join(dir, 'node_modules/@tendriller'), { recursive: true });
  await symlink(join(root, 'dist/sdk'), join(dir, 'node_modules/@tendriller/core'));
  // A starter-shaped page: page.mjs with a first-level chunk, taking the prestarted Worker the
  // way openBrowserOwner does (`tendril.takeWorker(url)`, else its own); the real starter page
  // Worker with SQLite. An ordinary construction of the same URL first proves that nothing is
  // interposed on `window.Worker`: it is a new Worker, and the take still gets the started one.
  const files = {
    'page.mjs': `import { shared } from './shared.mjs';
      const configuration = await (await fetch(new URL('./configuration.json', import.meta.url))).json();
      const workerUrl = new URL('./worker.mjs', import.meta.url);
      window.nativeWorkerKept = window.Worker === window.originalWorker;
      const unrelated = new Worker(workerUrl, { type: 'module', name: 'unrelated' });
      window.unrelatedAdopted = performance.getEntriesByName('tendril:runtime:worker-adopted').length > 0;
      unrelated.terminate();
      window.otherUrlTaken = window.tendril.takeWorker(new URL('./shared.mjs', import.meta.url)) !== undefined;
      const taken = window.tendril.takeWorker(workerUrl);
      window.workerTaken = taken !== undefined;
      window.secondTake = window.tendril.takeWorker(workerUrl) !== undefined;
      const worker = taken ?? new Worker(workerUrl, { type: 'module', name: 'tendriller-tab-test' });
      window.timeline = [];
      worker.addEventListener('message', ({ data }) => { if (data?.type === 'timeline') window.timeline.push(...data.entries.map(entry => entry.name)); });
      worker.addEventListener('error', event => { window.workerError = event.message || 'failed'; });
      window.pageReady = shared(configuration.applicationId);
      document.onclick = () => import('./lazy.mjs');`,
    'shared.mjs': 'export const shared = value => value;',
    'lazy.mjs': "import { shared } from './shared.mjs'; export default shared('lazy');",
    'worker.mjs': `import { servePageWorker } from ${JSON.stringify(join(root, 'docs/tutorial/shared/helpers/page-worker.mjs'))};
      servePageWorker();`,
  };
  for (const [name, body] of Object.entries(files)) await writeFile(join(src, name), body);
  await writeFile(join(src, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><title>t</title></head><body><script type="module" src="./page.mjs"></script></body></html>');
  await buildPageDirectory({ workspaceRoot: dir, pageDir: src, output: out, params: { entry: 'page.mjs', workerEntry: 'worker.mjs', configuration: { applicationId: 'a'.repeat(64) } } });

  const hintsText = await readFile(join(out, BOOT_HINTS_FILE), 'utf8');
  const hints = JSON.parse(hintsText);
  assert.equal(hints.worker, 'worker.mjs');
  // QuickJS compiles at start; SQLite-CAS is the lazy `chronolog:sqlite` builtin's
  assert.equal(hints.wasm.length, 1, `QuickJS only: ${hints.wasm.join(', ')}`);
  assert.match(hints.builtins?.['chronolog:sqlite'] ?? '', /(?:^|\/)sqlite-cas-[^/]+\.wasm$/u);
  // The host's own validation and Link rendering, applied to the build's output.
  const host = await import('data:text/javascript;base64,' + Buffer.from(
    (await build({ entryPoints: [join(root, 'server/src/boot-hints.ts')], bundle: true, write: false, format: 'esm', logLevel: 'silent' })).outputFiles[0].text).toString('base64'));
  const fileMap = new Map();
  for (const path of ['index.html', 'configuration.json', ...hints.modules, hints.worker, ...hints.wasm, ...Object.values(hints.builtins)]) {
    fileMap.set(path, { path, size: 1, type: types[extname(path)] ?? 'application/octet-stream' });
  }
  const validated = host.parseBootHints(hintsText, fileMap, 'index.html');
  assert.deepEqual(validated.wasm, hints.wasm);
  assert.deepEqual(validated.builtins, hints.builtins);
  // A page whose programs use no SQL: nothing of SQLite at boot
  assert.equal(host.bootLinks(validated, '/').some(link => link.includes('sqlite-cas')), false);
  assert.deepEqual(host.runtimeBoot(validated).wasm, hints.wasm);
  // This page's programs use SQL: the document preloads SQLite-CAS and compiles it for the Worker
  const used = ['chronolog:sqlite'];
  const bootWasm = [...hints.wasm, hints.builtins['chronolog:sqlite']];
  assert.deepEqual(host.runtimeBoot(validated, used).wasm, bootWasm);
  const links = host.bootLinks(validated, '/', used).join(', ');
  const prestart = await bundled(join(root, 'runtime/src/prestart.ts'), 'TendrilPrestart');
  const html = (await readFile(join(out, 'index.html'), 'utf8')).replace('<head>', '<head><base href="/">' +
    `<script>window.__TENDRIL__=${JSON.stringify({ publication: { base: '/' }, documentPath: 'index.html', boot: host.runtimeBoot(validated, used) })};</script>` +
    '<script defer src="/_runtime/prestart.js"></script>');

  const requests = new Map(), responded = new Map();
  const server = createServer(async (request, response) => {
    const path = decodeURIComponent(new URL(request.url, 'http://x').pathname.slice(1)) || 'index.html';
    requests.set(path, [...(requests.get(path) ?? []), performance.now()]);
    const finish = (status, headers, body) => { response.writeHead(status, headers); response.end(body); responded.set(path, performance.now()); };
    if (path === 'index.html') return finish(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-cache', Link: links }, html);
    if (path === '_runtime/prestart.js') {
      return finish(200, { 'Content-Type': 'text/javascript' }, `window.originalWorker=window.Worker;${prestart};const prestarted=TendrilPrestart.prestartPageWorker(window.__TENDRIL__);` +
        'window.tendril={takeWorker:url=>prestarted?.take(url)};');
    }
    if (path === 'page.mjs') await new Promise(resolve => setTimeout(resolve, PAGE_DELAY_MS));
    try {
      finish(200, { 'Content-Type': types[extname(path)] ?? 'application/octet-stream', 'Cache-Control': 'max-age=31536000, immutable' }, await readFile(join(out, path)));
    } catch { finish(404, {}, ''); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const warnings = [];
  page.on('console', message => { if (/preload/i.test(message.text())) warnings.push(message.text()); });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.waitForFunction(() => window.pageReady && window.timeline.filter(name => name.includes('wasm-from-document')).length >= 1, null, { timeout: 15_000 });

  assert.equal(await page.evaluate(() => window.workerError ?? null), null);
  assert.equal(await page.evaluate(() => performance.getEntriesByName('tendril:runtime:worker-adopted').length), 1, 'the page adopted the started Worker');
  assert.deepEqual(await page.evaluate(() => ({ native: window.nativeWorkerKept, unrelated: window.unrelatedAdopted, otherUrl: window.otherUrlTaken, taken: window.workerTaken, second: window.secondTake })),
    { native: true, unrelated: false, otherUrl: false, taken: true, second: false },
    'window.Worker is the browser\'s own; only an explicit take for the Worker\'s URL hands it over, once');
  const pageLoaded = responded.get('page.mjs');
  assert.ok(requests.get('worker.mjs')[0] < pageLoaded - 1_000, 'worker.mjs was requested while page.mjs was still loading');
  for (const path of bootWasm) assert.ok(requests.get(path)[0] < pageLoaded - 1_000, `${path} was requested while page.mjs was still loading`);
  // QuickJS came from the document (the Worker did not download it); SQLite-CAS waits there, compiled,
  // until a program needs it
  assert.equal((await page.evaluate(() => window.timeline)).filter(name => name.includes('wasm-from-document')).length, 1);

  // Chrome reports an unused preload a few seconds after the load event.
  await page.waitForTimeout(4_000);
  assert.deepEqual(warnings, [], 'no preload went unused or mismatched');
  for (const path of ['configuration.json', ...hints.modules, hints.worker, ...bootWasm]) {
    assert.equal(requests.get(path)?.length, 1, `${path} fetched once (Link header and <link> share one request): ${requests.get(path)?.length}`);
  }

  // A warm visit: the immutable files come from the cache, nothing is fetched twice.
  const before = new Map([...requests].map(([path, times]) => [path, times.length]));
  await page.reload();
  await page.waitForFunction(() => window.pageReady && window.timeline.filter(name => name.includes('wasm-from-document')).length >= 1, null, { timeout: 15_000 });
  for (const path of [hints.worker, ...bootWasm]) {
    assert.ok((requests.get(path)?.length ?? 0) - before.get(path) <= 0, `${path} not downloaded again on a warm visit`);
  }
  await page.waitForTimeout(4_000);
  assert.deepEqual(warnings, [], 'no preload unused on the warm visit either');

  // Repeated reloads: each document starts its own Worker and the page adopts exactly that one,
  // with the WASM from the document, while the previous document's Worker goes away.
  for (let n = 0; n < 4; n++) {
    await page.reload();
    await page.waitForFunction(() => window.pageReady && window.timeline.filter(name => name.includes('wasm-from-document')).length >= 1, null, { timeout: 15_000 });
    assert.equal(await page.evaluate(() => window.workerError ?? null), null, `reload ${n + 1}: the Worker loaded`);
    assert.deepEqual(await page.evaluate(() => ['runtime:worker-prestart', 'runtime:worker-adopted'].map(name => performance.getEntriesByName(`tendril:${name}`).length)), [1, 1],
      `reload ${n + 1}: one Worker started and adopted`);
  }
});
