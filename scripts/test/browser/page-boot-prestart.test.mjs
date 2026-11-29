// First-visit boot waterfall: the page runtime starts the page Worker from the document and
// compiles the Worker's WASM from the document's preloaded responses, so neither waits for the
// page's own modules. Served the way the host serves a starter page: the build's boot hints as
// Link headers (server/src/boot-hints.ts) and `__TENDRIL__.boot`, the build's own <link> hints
// in the HTML, and the runtime's prestart (runtime/src/prestart.ts) ahead of the page module.
// page.mjs is held back for PAGE_DELAY_MS, standing in for a slow page module graph.
// Run: node --test scripts/test/browser/page-boot-prestart.test.mjs (after `npm run build`).
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { chromium } from '@playwright/test';
import { build } from 'esbuild';
import { BOOT_HINTS_FILE, bundlePage } from '../../../docs/tutorial/shared/page-build.mjs';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const sdk = JSON.parse(await readFile(join(root, 'dist/sdk/package.json'), 'utf8'));
const builtCore = { name: 'built-core', setup(builder) {
  builder.onResolve({ filter: /^@tendriller\/core(\/.*)?$/ }, args => {
    const entry = sdk.exports['.' + (args.path.slice('@tendriller/core'.length) || '')];
    const target = typeof entry === 'string' ? entry : entry?.import;
    if (!target) return { errors: [{ text: `No built export for ${args.path}` }] };
    return { path: join(root, 'dist/sdk', target) };
  });
} };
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
  await mkdir(src); await mkdir(out);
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
    'worker.mjs': `import sqliteWasmUrl from ${JSON.stringify(join(root, 'node_modules/@chronolog/peer-session/wasm/sqlite-cas.wasm'))};
      import { servePageWorker } from ${JSON.stringify(join(root, 'docs/tutorial/shared/helpers/page-worker.mjs'))};
      servePageWorker({ sqliteWasmUrl });`,
  };
  for (const [name, body] of Object.entries(files)) await writeFile(join(src, name), body);
  await writeFile(join(out, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><title>t</title></head><body><script type="module" src="./page.mjs"></script></body></html>');
  await writeFile(join(out, 'configuration.json'), JSON.stringify({ applicationId: 'a'.repeat(64) }));
  await bundlePage(build, { root: pathToFileURL(src + '/'), output: pathToFileURL(out + '/'), extra: { logLevel: 'silent', plugins: [builtCore] } });

  const hintsText = await readFile(join(out, BOOT_HINTS_FILE), 'utf8');
  const hints = JSON.parse(hintsText);
  assert.equal(hints.worker, 'worker.mjs');
  assert.equal(hints.wasm.length, 2, `QuickJS and SQLite: ${hints.wasm.join(', ')}`);
  // The host's own validation and Link rendering, applied to the build's output.
  const host = await import('data:text/javascript;base64,' + Buffer.from(
    (await build({ entryPoints: [join(root, 'server/src/boot-hints.ts')], bundle: true, write: false, format: 'esm', logLevel: 'silent' })).outputFiles[0].text).toString('base64'));
  const fileMap = new Map();
  for (const path of ['index.html', 'configuration.json', ...hints.modules, hints.worker, ...hints.wasm]) {
    fileMap.set(path, { path, size: 1, type: types[extname(path)] ?? 'application/octet-stream' });
  }
  const validated = host.parseBootHints(hintsText, fileMap, 'index.html');
  assert.deepEqual(validated.wasm, hints.wasm);
  const links = host.bootLinks(validated, '/').join(', ');
  const prestart = await bundled(join(root, 'runtime/src/prestart.ts'), 'TendrilPrestart');
  const html = (await readFile(join(out, 'index.html'), 'utf8')).replace('<head>', '<head><base href="/">' +
    `<script>window.__TENDRIL__=${JSON.stringify({ publication: { base: '/' }, documentPath: 'index.html', boot: host.runtimeBoot(validated) })};</script>` +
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
  await page.waitForFunction(() => window.pageReady && window.timeline.filter(name => name.includes('wasm-from-document')).length >= 2, null, { timeout: 15_000 });

  assert.equal(await page.evaluate(() => window.workerError ?? null), null);
  assert.equal(await page.evaluate(() => performance.getEntriesByName('tendril:runtime:worker-adopted').length), 1, 'the page adopted the started Worker');
  assert.deepEqual(await page.evaluate(() => ({ native: window.nativeWorkerKept, unrelated: window.unrelatedAdopted, otherUrl: window.otherUrlTaken, taken: window.workerTaken, second: window.secondTake })),
    { native: true, unrelated: false, otherUrl: false, taken: true, second: false },
    'window.Worker is the browser\'s own; only an explicit take for the Worker\'s URL hands it over, once');
  const pageLoaded = responded.get('page.mjs');
  assert.ok(requests.get('worker.mjs')[0] < pageLoaded - 1_000, 'worker.mjs was requested while page.mjs was still loading');
  for (const path of hints.wasm) assert.ok(requests.get(path)[0] < pageLoaded - 1_000, `${path} was requested while page.mjs was still loading`);
  // Both WASM modules came from the document (the Worker downloaded neither).
  assert.equal((await page.evaluate(() => window.timeline)).filter(name => name.includes('wasm-from-document')).length, 2);

  // Chrome reports an unused preload a few seconds after the load event.
  await page.waitForTimeout(4_000);
  assert.deepEqual(warnings, [], 'no preload went unused or mismatched');
  for (const path of ['configuration.json', ...hints.modules, hints.worker, ...hints.wasm]) {
    assert.equal(requests.get(path)?.length, 1, `${path} fetched once (Link header and <link> share one request): ${requests.get(path)?.length}`);
  }

  // A warm visit: the immutable files come from the cache, nothing is fetched twice.
  const before = new Map([...requests].map(([path, times]) => [path, times.length]));
  await page.reload();
  await page.waitForFunction(() => window.pageReady && window.timeline.filter(name => name.includes('wasm-from-document')).length >= 2, null, { timeout: 15_000 });
  for (const path of [hints.worker, ...hints.wasm]) {
    assert.ok((requests.get(path)?.length ?? 0) - before.get(path) <= 0, `${path} not downloaded again on a warm visit`);
  }
  await page.waitForTimeout(4_000);
  assert.deepEqual(warnings, [], 'no preload unused on the warm visit either');

  // Repeated reloads: each document starts its own Worker and the page adopts exactly that one,
  // with the WASM from the document, while the previous document's Worker goes away.
  for (let n = 0; n < 4; n++) {
    await page.reload();
    await page.waitForFunction(() => window.pageReady && window.timeline.filter(name => name.includes('wasm-from-document')).length >= 2, null, { timeout: 15_000 });
    assert.equal(await page.evaluate(() => window.workerError ?? null), null, `reload ${n + 1}: the Worker loaded`);
    assert.deepEqual(await page.evaluate(() => ['runtime:worker-prestart', 'runtime:worker-adopted'].map(name => performance.getEntriesByName(`tendril:${name}`).length)), [1, 1],
      `reload ${n + 1}: one Worker started and adopted`);
  }
});
