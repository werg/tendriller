import { test, expect } from '@playwright/test';
import { writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { startServer } from '../lib/preview.mjs';
import { ContentAddressedStore, MemoryBytesStore } from '@chronolog/peer-session/log-service';
import { buildRuntimeBundle, buildRuntimePage, RUNTIME_PAGE_PROTOCOL } from '../../cli/lib/runtime-bundle.mjs';
import { MockServer } from '../../../runtime/test/mock-server';
import { savedForOffline } from '../../../runtime/test/publication';
import { ownedTempDir } from '../../../scripts/test/helpers/temp-dir.mjs';

test('authored pages keep their own interaction and relative assets without a protocol emulator', async ({ page }) => {
  const root = ownedTempDir('authored-browser-preview-');
  await writeFile(join(root, 'index.html'), '<!doctype html><head><title>Authored preview</title><script type="module" src="page.mjs"></script></head><body><button>Record click</button><output>0</output></body>');
  await writeFile(join(root, 'page.mjs'), 'let value=0;document.querySelector("button").onclick=()=>document.querySelector("output").textContent=String(++value);');
  const server = await startServer(root), requests: string[] = [];
  page.on('request', request => requests.push(request.url()));
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw Error('Expected a TCP preview server');
    await page.goto(`http://127.0.0.1:${address.port}`);
    await page.getByRole('button').click(); await expect(page.locator('output')).toHaveText('1');
    expect(requests.some(path => /\/(?:ws|events|state|streams)(?:\?|$)/.test(path))).toBe(false);
    expect(await page.evaluate(() => typeof (globalThis as any).tendril)).toBe('undefined');
  } finally { await server.stopPreview(); await rm(root, { recursive: true, force: true }); }
});

test('a pinned SDK page on a branch boots a new module Worker again offline', async ({ page, context }) => {
  const root = join(import.meta.dirname, '../../..');
  const cas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const runtime = await buildRuntimeBundle({
    cas, workspaceRoot: root, sharedDir: join(root, 'dist/kit'),
    modules: ['@tendriller/kit/helpers/boot-fetch', '@tendriller/kit/helpers/browser-profile'],
  });
  const applicationId = 'a'.repeat(64);
  const files = new Map([
    ['page/index.html', Buffer.from('<output id="result"></output><script type="module" src="./page.mjs"></script>')],
    ['page/src/main.ts', Buffer.from(`
      import { browserProfileId } from '@tendriller/kit/helpers/browser-profile';
      const worker = new Worker(new URL('./worker.mjs', import.meta.url), { type: 'module' });
      worker.onmessage = ({ data }) => {
        document.querySelector('#result').textContent = browserProfileId(data.id) + ' ' + data.status;
      };
    `)],
    ['page/src/worker.ts', Buffer.from(`
      import { fetchBootJsonOnce } from '@tendriller/kit/helpers/boot-fetch';
      const config = await fetchBootJsonOnce(new URL('./configuration.json', import.meta.url));
      postMessage({ id: config.applicationId, status: navigator.onLine ? 'online' : 'offline' });
    `)],
  ]);
  const built = await buildRuntimePage({ runtime, files, params: {
    protocol: RUNTIME_PAGE_PROTOCOL, root: 'page', entry: 'src/main.ts', workerEntry: 'src/worker.ts', configuration: { applicationId },
  } });
  const server = new MockServer();
  const fixture = server.create({ branch: 'review', noSw: false, html: Buffer.from(built.get('index.html')).toString() });
  for (const [path, bytes] of built) {
    if (path === 'index.html') continue;
    fixture.files[path] = { body: Buffer.from(bytes).toString(), type: path.endsWith('.json') ? 'application/json' : 'text/javascript' };
  }
  await server.start();
  try {
    await server.prepareBrowser(page, fixture);
    const url = server.url(fixture) + '~review/';
    await page.goto(url);
    const result = page.locator('#result');
    await expect(result).toHaveText('tendriller-browser-' + applicationId + ' online');
    expect(await savedForOffline(page)).toBe(String(fixture.version));
    await context.setOffline(true);
    expect((await page.reload())?.fromServiceWorker()).toBe(true);
    await expect(page).toHaveURL(url);
    await expect(result).toHaveText('tendriller-browser-' + applicationId + ' offline');
  } finally {
    await context.setOffline(false);
    await server.stop();
  }
});
