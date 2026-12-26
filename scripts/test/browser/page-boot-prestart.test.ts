// What a first visit loads first: the Worker, its modules and its WASM start from the document, ahead
// of the page's own modules, and nothing is fetched twice. Run after `npm run build`.
import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';
import { build } from '../../lib/esbuild.ts';
import { BOOT_HINTS_FILE, buildPageDirectory } from '../../../tools/cli/lib/page-derivation.ts';
import type { BootHints } from '../../../server/src/boot-hints.ts';
import { tempDir } from '../helpers/temp-dir.ts';

interface PrestartWindow extends Window {
  pageReady?: string;
  timeline: string[];
  workerError?: string | null;
}

const root = fileURLToPath(new URL('../../../', import.meta.url));
const types: Record<string, string> = {
  '.mjs': 'text/javascript',
  '.js': 'text/javascript',
  '.wasm': 'application/wasm',
  '.json': 'application/json',
  '.html': 'text/html',
};
const PAGE_DELAY_MS = 1_500;

async function bundled(entry: string, globalName: string): Promise<string> {
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: 'iife',
    globalName,
    platform: 'browser',
    target: 'es2022',
    logLevel: 'silent',
  });
  return result.outputFiles[0].text;
}

test('the page Worker and its WASM load from the document before page.mjs; nothing is fetched twice', async t => {
  const dir = tempDir(t, 'page-boot-prestart-');
  const src = join(dir, 'src');
  const out = join(dir, 'dist');
  await mkdir(src);
  // The workspace installs the built SDK, as `npm ci` in a kit does.
  await mkdir(join(dir, 'node_modules/@tendriller'), { recursive: true });
  await symlink(join(root, 'dist/sdk'), join(dir, 'node_modules/@tendriller/core'));
  // A starter-shaped page: page.mjs with a first-level chunk, taking the prestarted Worker the
  // way openBrowserOwner does, and the real starter page Worker with SQLite.
  const files: Record<string, string> = {
    'page.mjs': `import { shared } from './shared.mjs';
      const configuration = await (await fetch(new URL('./configuration.json', import.meta.url), { mode: 'no-cors', credentials: 'include' })).json();
      const workerUrl = new URL('./worker.mjs', import.meta.url);
      const taken = window.tendril.takeWorker(workerUrl);
      const worker = taken ?? new Worker(workerUrl, { type: 'module', name: 'tendriller-tab-test' });
      window.timeline = [];
      worker.addEventListener('message', ({ data }) => { if (data?.type === 'timeline') window.timeline.push(...data.entries.map(entry => entry.name)); });
      worker.addEventListener('error', event => { window.workerError = event.message || 'failed'; });
      window.pageReady = shared(configuration.applicationId);
      document.onclick = () => import('./lazy.mjs');`,
    'shared.mjs': 'export const shared = value => value;',
    'lazy.mjs': "import { shared } from './shared.mjs'; export default shared('lazy');",
    'worker.mjs': `import { servePageWorker } from ${JSON.stringify(join(root, 'docs/tutorial/shared/helpers/page-worker.ts'))};
      servePageWorker();`,
  };
  for (const [name, body] of Object.entries(files)) await writeFile(join(src, name), body);
  await writeFile(join(src, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><title>t</title></head><body><script type="module" src="./page.mjs"></script></body></html>');
  await buildPageDirectory({
    workspaceRoot: dir,
    pageDir: src,
    output: out,
    params: { entry: 'page.mjs', workerEntry: 'worker.mjs', runtimeGroups: 1, configuration: { applicationId: 'a'.repeat(64) } },
  });

  const hintsText = await readFile(join(out, BOOT_HINTS_FILE), 'utf8');
  const hints = JSON.parse(hintsText) as BootHints;
  assert.equal(hints.worker, 'worker.mjs');
  // QuickJS compiles at start; SQLite-CAS is the lazy `chronolog:sqlite` builtin's
  assert.equal(hints.wasm.length, 1, `QuickJS only: ${hints.wasm.join(', ')}`);
  assert.match(hints.builtins?.['chronolog:sqlite'] ?? '', /(?:^|\/)sqlite-cas-[^/]+\.wasm$/u);
  // The Link headers and boot configuration exactly as the host makes them
  const host = (await import(
    'data:text/javascript;base64,' + Buffer.from(
      (await build({ entryPoints: [join(root, 'server/src/boot-hints.ts')], bundle: true, write: false, format: 'esm', logLevel: 'silent' })).outputFiles[0].text,
    ).toString('base64')
  )) as {
    parseBootHints: (text: string, files: Map<string, { path: string; size: number; type: string }>, entry: string) => unknown;
    runtimeBoot: (validated: unknown) => { wasm: string[] };
    bootLinks: (validated: unknown, base: string) => string[];
  };
  const fileMap = new Map<string, { path: string; size: number; type: string }>();
  for (const path of ['index.html', 'configuration.json', ...hints.modules, ...(hints.worker ? [hints.worker] : []), ...hints.workerModules, ...hints.wasm, ...Object.values(hints.builtins).filter((v): v is string => typeof v === 'string')]) {
    fileMap.set(path, { path, size: 1, type: types[extname(path)] ?? 'application/octet-stream' });
  }
  const validated = host.parseBootHints(hintsText, fileMap, 'index.html');
  const boot = host.runtimeBoot(validated);
  const links = host.bootLinks(validated, '/').join(', ');
  const prestart = await bundled(join(root, 'runtime/src/prestart.ts'), 'TendrilPrestart');
  const html = (await readFile(join(out, 'index.html'), 'utf8')).replace(
    '<head>',
    '<head><base href="/">'
      + `<script>window.__TENDRIL__=${JSON.stringify({ publication: { base: '/' }, documentPath: 'index.html', boot })};</script>`
      + '<script defer src="/_runtime/prestart.js"></script>',
  );

  const requests = new Map<string, number[]>();
  const responded = new Map<string, number>();
  const server = createServer(async (request, response) => {
    const path = decodeURIComponent(new URL(request.url ?? '/', 'http://x').pathname.slice(1)) || 'index.html';
    requests.set(path, [...(requests.get(path) ?? []), performance.now()]);
    const finish = (status: number, headers: Record<string, string>, body: string | Buffer) => {
      response.writeHead(status, headers);
      response.end(body);
      responded.set(path, performance.now());
    };
    if (path === 'index.html') return finish(200, { 'Content-Type': 'text/html', 'Cache-Control': 'no-cache', Link: links }, html);
    if (path === '_runtime/prestart.js') {
      return finish(
        200,
        { 'Content-Type': 'text/javascript' },
        `${prestart};const prestarted=TendrilPrestart.prestartPageWorker(window.__TENDRIL__);`
          + 'window.tendril={takeWorker:url=>prestarted?.take(url)};',
      );
    }
    if (path === 'page.mjs') await new Promise<void>(resolve => setTimeout(resolve, PAGE_DELAY_MS));
    try {
      finish(200, { 'Content-Type': types[extname(path)] ?? 'application/octet-stream', 'Cache-Control': 'max-age=31536000, immutable' }, await readFile(join(out, path)));
    } catch {
      finish(404, {}, '');
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const warnings: string[] = [];
  page.on('console', message => { if (/preload/i.test(message.text())) warnings.push(message.text()); });
  await page.goto(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`);
  await page.waitForFunction(() => {
    const win = window as unknown as PrestartWindow;
    return Boolean(win.pageReady) && win.timeline.filter(name => name.includes('wasm-from-document')).length >= 1;
  }, null, { timeout: 15_000 });

  assert.equal(await page.evaluate(() => (window as unknown as PrestartWindow).workerError ?? null), null);
  assert.equal(await page.evaluate(() => performance.getEntriesByName('tendril:runtime:worker-adopted').length), 1, 'the page adopted the started Worker');
  const pageLoaded = responded.get('page.mjs') ?? 0;
  for (const path of [...(hints.worker ? [hints.worker] : []), ...hints.workerModules, ...boot.wasm]) {
    const first = requests.get(path)?.[0];
    assert.ok(first !== undefined && first < pageLoaded - 1_000, `${path} was requested while page.mjs was still loading`);
  }

  // Chrome reports an unused preload a few seconds after the load event.
  await page.waitForTimeout(4_000);
  assert.deepEqual(warnings, [], 'no preload went unused or mismatched');
  assert.equal(requests.has(hints.builtins['chronolog:sqlite'] ?? ''), false, 'startup alone never downloads SQLite-CAS');
  for (const [path, times] of requests) assert.equal(times.length, 1, `${path} fetched once`);
});
