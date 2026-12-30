// The three kinds of page people open (a private one, a public one, a Home) open in each browser
// engine, on a device that was never here: with nothing the browser refuses on the way and no file
// fetched twice. The other suites run in Chromium, so what only Firefox or WebKit refuses shows here.
import { test, expect, chromium, firefox, webkit, type Browser, type Page } from '@playwright/test';
import { createAgentWorkspace, type AgentWorkspace } from './agent-workspace';
import { LOCAL_WORKER_HOST_RULES, LOCAL_WORKER_PORT } from '../../scripts/e2e-network.ts';
import { localCertificatePin } from '../../scripts/first-app-fixture.ts';
import { SERVICE } from './local-helpers';

// The configuration's launch options and permissions are Chromium's
test.use({ launchOptions: {}, permissions: [] });

// A worker that starts again after a failure sets up an owner of its own
const NAME = `every-browser-${process.pid}`, EMAIL = `${NAME}@example.test`;
// The certificate pin and host rules are Chromium's; the others resolve *.localhost themselves
const ENGINES: Record<string, () => Promise<Browser>> = {
  chromium: async () => chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    args: [`--host-resolver-rules=${LOCAL_WORKER_HOST_RULES}`, `--ignore-certificate-errors-spki-list=${await localCertificatePin(LOCAL_WORKER_PORT)}`] }),
  firefox: () => firefox.launch({ firefoxUserPrefs: { 'network.dns.forceResolve': '127.0.0.1', 'network.dns.disableIPv6': false } }),
  webkit: () => webkit.launch(),
};

const signIn = async (page: Page) => {
  await page.getByLabel('Local dev email (no password)').fill(EMAIL);
  await page.getByRole('button', { name: 'Continue locally' }).click();
};
const ready = (page: Page) => expect(page.locator('#connection-status')).toHaveAttribute('data-ready', 'author', { timeout: 60_000 });

let ws: AgentWorkspace, privateUrl: string, publicUrl: string;
const ids: string[] = [];
test.beforeAll(async () => {
  test.setTimeout(240_000);
  ws = await createAgentWorkspace('e2e-every-browser-');
  await ws.tendril('workspace', 'init', '--service', SERVICE, '--owner', EMAIL, '--handle', NAME);
  const make = async (slug: string, template: string) => {
    const created = await ws.tendril('page', 'new', slug, '--template', template, '--handle', `keeper-${slug}-${process.pid}`, '--param', `title=${slug}`);
    const id: string = created.id ?? created.page?.id;
    ids.push(id);
    return ws.patchPageUrl(id);
  };
  privateUrl = await make('notes', 'notes');
  const publicCreated = await ws.tendril('page', 'new', 'public-notes', '--template', 'notes', '--access', 'read', '--handle', `keeper-public-${process.pid}`, '--param', 'title=public-notes');
  const publicId: string = publicCreated.id ?? publicCreated.page?.id;
  ids.push(publicId);
  publicUrl = await ws.patchPageUrl(publicId);
  ws.startAgent();
  await ws.waitFor(event => event.page === ids[0] && event.canAuthor === true, 'the page is ready', 90_000);
  // The owner's first device is asked once how their devices unlock; those of the tests come after it
  const browser = await ENGINES.chromium!();
  const page = await browser.newPage({ ignoreHTTPSErrors: true });
  await page.goto(privateUrl);
  await signIn(page);
  await page.getByRole('button', { name: 'Automatic' }).click({ timeout: 60_000 });
  await ready(page);
  await browser.close();
});
test.afterAll(async () => { await ws?.cleanup(ids); });

/** Open `url` on a new device; `opened` waits for what the person came for. */
async function opens(browser: Browser, kind: string, url: string, opened: (page: Page) => Promise<void>) {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1100, height: 900 } });
  try {
    const page = await context.newPage();
    const refused: string[] = [];
    page.on('pageerror', error => refused.push(error.message));
    page.on('console', message => { if (/import map/iu.test(message.text())) refused.push(message.text()); });
    // What a failure to open is told by: the browsers here are launched by hand, so no trace is kept
    const seen: string[] = [];
    page.on('console', message => { if (message.type() === 'error' || message.type() === 'warning') seen.push(`console ${message.type()}: ${message.text()}`); });
    page.on('requestfailed', request => seen.push(`failed ${request.url()}: ${request.failure()?.errorText}`));
    // A form that was never sent and one that was never answered leave the same page behind
    page.on('request', request => { if (request.method() !== 'GET') seen.push(`sent ${request.method()} ${new URL(request.url()).pathname}`); });
    page.on('requestfinished', request => { if (request.method() !== 'GET') seen.push(`answered ${request.method()} ${new URL(request.url()).pathname}`); });
    page.on('response', response => { if (response.status() >= 400) seen.push(`${response.status()} ${response.url()}`); });
    const began = Date.now();
    await page.goto(url);
    await opened(page).catch(async error => {
      const status = await page.locator('#connection-status').textContent({ timeout: 1_000 }).catch(() => null);
      const shown = await page.locator('body').innerText({ timeout: 1_000 }).catch(() => '');
      console.log(`@@failed ${browser.browserType().name()} ${kind}: ${status}\nat ${new URL(page.url()).pathname}, showing: ${shown.replace(/\s+/gu, ' ').slice(0, 1500)}\n${[...refused, ...seen].slice(-60).join('\n')}`);
      throw error;
    });
    const took = Date.now() - began;
    // What came over the network, by address: an entry from the cache has no transfer
    const loaded = await page.evaluate(() => (performance.getEntriesByType('resource') as PerformanceResourceTiming[])
      .filter(e => e.transferSize > 0 && /\.(?:m?js|wasm|css|json)$/u.test(new URL(e.name).pathname)).map(e => new URL(e.name).pathname));
    console.log(`@@opens ${browser.browserType().name()} ${kind} ${JSON.stringify({ took, files: loaded.length })}`);
    expect.soft(refused, `${kind}: what the browser refused`).toEqual([]);
    expect.soft(loaded.filter((path, i) => loaded.indexOf(path) !== i), `${kind}: fetched twice`).toEqual([]);
  } finally { await context.close(); }
}

for (const [engine, launch] of Object.entries(ENGINES)) {
  test(`a private page, a public page and Home open in ${engine}`, async () => {
    test.setTimeout(240_000);
    const browser = await launch();
    try {
      await opens(browser, 'public page', publicUrl, async page => {
        // Nobody signed in: they read it, and wait for nobody to let them in
        await expect(page.locator('#connection-status')).toHaveAttribute('data-ready', 'read', { timeout: 60_000 });
        await expect(page.getByText('waiting for approval')).toHaveCount(0);
        // The document asked for the log while the page's code was loading, and the Worker took that answer
        const { asked, taken } = await page.evaluate(() => ({
          asked: performance.getEntriesByType('resource').filter(e => e.name.includes('/_tendril/log/boot?')).length,
          taken: (window as unknown as { tendril: { perf(): { entries: { name: string }[] } } }).tendril.perf().entries.filter(e => e.name === 'worker:first-read-from-document').length,
        }));
        expect.soft({ asked, taken }, 'the first read of the log').toEqual({ asked: 1, taken: 1 });
      });
      await opens(browser, 'Home', `${SERVICE}/home`, async page => {
        await signIn(page);
        await expect(page.getByRole('heading', { name: 'My Home', exact: true }).first()).toBeVisible({ timeout: 60_000 });
      });
      await opens(browser, 'private page', privateUrl, async page => { await signIn(page); await ready(page); });
    } finally { await browser.close(); }
  });
}
