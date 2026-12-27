// SPDX-License-Identifier: MIT
// Real Chromium integration test for the Chronolog OS Desktop Browser app:
// - Direct best-effort browsing with no sharing host / companion (localhost & iframe-compatible pages)
// - Seamless escape to a real browser tab for iframe-incompatible pages
// - Default OS browser integration: terminal OSC 777;open-url and clicked links launch & navigate
//   the Desktop Browser window directly.
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import { chromium } from '@playwright/test';
import { build } from '../../lib/esbuild.ts';

async function startLocalTarget(): Promise<{ url: string; close(): Promise<void> }> {
  const server = http.createServer((req, res) => {
    if (req.url === '/from-os') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><title>OS Launched</title><h1 id="heading">Opened from Chronolog OS</h1>');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><title>Localhost App</title><h1 id="heading">Live Localhost Page</h1>');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise(resolve => server.close(() => resolve())),
  };
}

test('Desktop Browser handles localhost, real-tab escape, and OS terminal default-browser launch', { timeout: 60_000 }, async t => {
  const target = await startLocalTarget();
  t.after(() => target.close());

  const bundle = await build({
    stdin: {
      contents: `
        export { createSharedBrowser } from './docs/tutorial/templates/desktop/shared-browser.ts';
        export { createTerminalWidget } from './docs/tutorial/shared/helpers/xterm-terminal.ts';
        export { createProgramStore } from './docs/tutorial/shared/helpers/terminal-who.ts';
      `,
      resolveDir: process.cwd(),
      loader: 'ts',
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    loader: { '.css': 'text' },
    write: false,
  });
  const js = bundle.outputFiles[0]!.text;

  const host = http.createServer((req, res) => {
    if (req.url === '/app.mjs') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      res.end(js);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
      <body style="margin:0;display:grid;grid-template-columns:1fr 1fr;height:100vh">
        <div id="term" style="height:100%"></div>
        <div id="browser" style="height:100%"></div>
        <script type="module">
          import { createSharedBrowser, createTerminalWidget, createProgramStore } from '/app.mjs';
          const browser = createSharedBrowser(document.getElementById('browser'), {
            session: null,
            links: null,
            canWrite: () => true,
            label: 'Tester',
          });
          const store = createProgramStore();
          store.launched('demo-pid');
          const term = createTerminalWidget(document.getElementById('term'), {
            mode: 'tui',
            rawKeys: true,
            onOpenUrl: url => browser.openUrl(url),
            program: {
              memory: store.of('demo-pid'),
              speaks: () => true,
              send: () => {},
            },
          });
          globalThis.__desktopTest = { browser, term };
        </script>
      </body>`);
  });
  await new Promise<void>(resolve => host.listen(0, '127.0.0.1', resolve));
  const hostPort = (host.address() as { port: number }).port;
  t.after(() => new Promise<void>(resolve => host.close(() => resolve())));

  const chromiumBrowser = await chromium.launch();
  t.after(() => chromiumBrowser.close());
  const context = await chromiumBrowser.newContext();
  const page = await context.newPage();
  await page.goto(`http://127.0.0.1:${hostPort}/`);

  const address = page.getByLabel('Address');
  await address.waitFor();

  // 1. Direct localhost browsing without any companion or host.
  await address.fill(target.url.replace(/^http:\/\//, ''));
  await address.press('Enter');
  const frame = page.frameLocator('[data-testid="direct-browser-frame"]');
  await frame.locator('#heading').filter({ hasText: 'Live Localhost Page' }).waitFor({ timeout: 10_000 });

  // 2. Iframe-incompatible site escapes cleanly to a real browser tab.
  await address.fill('github.com/werg/chronolog-os');
  await address.press('Enter');
  await page.getByRole('heading', { name: 'github.com opens best in a real tab' }).waitFor({ timeout: 5_000 });
  const escapeLink = page.getByRole('link', { name: /Open github\.com in a real tab/i });
  assert.equal(await escapeLink.getAttribute('href'), 'https://github.com/werg/chronolog-os');
  assert.equal(await escapeLink.getAttribute('target'), '_blank');

  // 3. Code in the OS emitting OSC 777;open-url launches the Desktop Browser right to that URL!
  const osUrl = `${target.url}/from-os`;
  await page.evaluate((u: string) => {
    const w = globalThis as unknown as {
      __desktopTest: { term: { setAnsiText(text: string, opts?: Record<string, unknown>): void } };
    };
    const seq = `Launching browser...\r\n\x1b]777;open-url;${u}\x07`;
    w.__desktopTest.term.setAnsiText(seq, { force: true, position: seq.length });
  }, osUrl);
  await frame.locator('#heading').filter({ hasText: 'Opened from Chronolog OS' }).waitFor({ timeout: 10_000 });

  // 4. Escaping the currently loaded localhost page to a real tab works in 1 click from the strip.
  const [realTab] = await Promise.all([
    context.waitForEvent('page'),
    page.locator('a.strip-link').click(),
  ]);
  await realTab.waitForLoadState('domcontentloaded');
  assert.equal(realTab.url(), osUrl);
  await realTab.close();

  // 5. Clicking Home shows the start card cleanly, and Back returns right to the previous page.
  await page.getByRole('button', { name: 'Browser home' }).click();
  await page.getByRole('heading', { name: 'Browse directly' }).waitFor({ timeout: 5_000 });
  await page.getByRole('button', { name: 'Back' }).click();
  await frame.locator('#heading').filter({ hasText: 'Opened from Chronolog OS' }).waitFor({ timeout: 10_000 });
});
