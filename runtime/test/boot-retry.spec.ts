// A first visit whose page module scripts or service worker meet transient 503s recovers by
// itself, without a click, and says so while it waits (runtime/src/boot-retry.ts, kernel.ts).
import { test, expect } from '@playwright/test';
import { MockServer } from './mock-server';
let mock: MockServer;
test.beforeAll(async () => { mock = new MockServer(); await mock.start(); });
test.afterAll(async () => { await mock.stop(); });

const html = '<main id="app">Loading…</main><script type="module" src="./page.mjs"></script>';
const files = {
  'page.mjs': { type: 'text/javascript', body: "import { label } from './dep.mjs'; document.getElementById('app').textContent = label; window.pageRan = (window.pageRan || 0) + 1;" },
  'dep.mjs': { type: 'text/javascript', body: "export const label = 'Page ready';" },
};

for (const failing of ['page.mjs', 'dep.mjs']) {
  test(`a 503 for ${failing} is retried until the page runs, with a visible notice`, async ({ page }) => {
    const fixture = mock.create({ html }); fixture.files = files;
    const base = `_publications/${fixture.version}/`;
    mock.faults.set(base + failing, 1);
    await mock.prepareBrowser(page, fixture);
    await page.goto(mock.url(fixture));
    await expect(page.getByRole('status')).toContainText(/Opening retries in \d+ s/);
    await expect(page.locator('#app')).toHaveText('Page ready', { timeout: 25_000 });
    expect(await page.evaluate(() => (window as Window & { pageRan?: number }).pageRan)).toBe(1);
    await expect(page.locator('tendril-boot-retry')).toHaveCount(0);
    expect(mock.faults.get(base + failing)).toBe(0);
  });
}

test('an inline module whose import fails reloads the document once it is reachable again', async ({ page }) => {
  const fixture = mock.create({ html: '<main id="app">Loading…</main><script type="module">import \'./page.mjs\';</script>' }); fixture.files = files;
  mock.faults.set(`_publications/${fixture.version}/dep.mjs`, 1);
  await mock.prepareBrowser(page, fixture);
  let documents = 0;
  page.on('framenavigated', frame => { if (frame === page.mainFrame()) documents++; });
  await page.goto(mock.url(fixture));
  await expect(page.locator('#app')).toHaveText('Page ready', { timeout: 25_000 });
  expect(documents).toBe(2);
});

test('a page whose entry keeps failing keeps waiting with backoff instead of sitting silent', async ({ page }) => {
  const fixture = mock.create({ html }); fixture.files = files;
  const entry = `_publications/${fixture.version}/page.mjs`;
  mock.faults.set(entry, 2);
  await mock.prepareBrowser(page, fixture);
  await page.goto(mock.url(fixture));
  await expect(page.getByRole('status')).toContainText(/Opening retries in \d+ s/);
  await expect(page.locator('#app')).toHaveText('Page ready', { timeout: 25_000 });
  expect(mock.requests.filter(path => path === mock.base(fixture) + entry).length).toBe(3);
});

test('a failed service worker registration retries later in the session', async ({ page }) => {
  test.setTimeout(60_000);
  const fixture = mock.create({ html: '<main>Owned application</main>', noSw: false });
  mock.faults.set('_tendril/sw.js', 1);
  await mock.prepareBrowser(page, fixture);
  await page.goto(mock.url(fixture));
  await page.waitForFunction(() => !!window.tendril);
  await page.evaluate(() => window.tendril.ready());
  await expect.poll(() => mock.faults.get('_tendril/sw.js'), { timeout: 15_000 }).toBe(0);
  await expect.poll(() => page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration())), { timeout: 30_000 }).toBe(true);
});

test('a runtime that answers 503 on a first visit is retried with a notice, and the page opens with it, without a click', async ({ page }) => {
  const fixture = mock.create({ html, injection: 'host' }); fixture.files = files;
  const runtime = mock.runtimeUrl(fixture).slice(mock.base(fixture).length) + 'tendril.js';
  mock.faults.set(runtime, 2);
  await mock.prepareBrowser(page, fixture);
  await page.goto(mock.url(fixture));
  await expect(page.getByRole('status')).toContainText(/Opening retries in \d+ s/);
  await page.waitForFunction(() => !!window.tendril, null, { timeout: 30_000 });
  await expect(page.locator('#app')).toHaveText('Page ready');
  expect(mock.faults.get(runtime)).toBe(0);
  await expect(page.locator('tendril-boot-retry')).toHaveCount(0);
});

async function controlled(page: import('@playwright/test').Page, fixture: ReturnType<MockServer['create']>) {
  await mock.prepareBrowser(page, fixture);
  await page.goto(mock.url(fixture));
  await page.waitForFunction(() => !!window.tendril);
  await page.evaluate(() => window.tendril.ready());
  await expect.poll(() => page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration())?.active), { timeout: 30_000 }).toBe(true);
  await page.reload();
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller), { timeout: 15_000 }).toBe(true);
}

test('the service worker retries transient failures of a document it has not saved, so the page opens', async ({ page }) => {
  test.setTimeout(90_000);
  const fixture = mock.create({ html, noSw: false }); fixture.files = files;
  await controlled(page, fixture);
  mock.publication(fixture, 2);
  mock.faults.set('_publications/2/', 2);
  await page.goto(mock.url(fixture) + '_publications/2/');
  await expect(page.locator('#app')).toHaveText('Page ready', { timeout: 30_000 });
  expect(mock.faults.get('_publications/2/')).toBe(0);
});

test('a document that keeps failing shows a page that retries by itself, then opens when the host answers', async ({ page }) => {
  test.setTimeout(120_000);
  const fixture = mock.create({ html, noSw: false }); fixture.files = files;
  await controlled(page, fixture);
  mock.publication(fixture, 3);
  mock.faults.set('_publications/3/', 1_000);
  await page.goto(mock.url(fixture) + '_publications/3/');
  await expect(page.getByRole('status')).toContainText(/Opening retries in \d+ s/);
  mock.faults.set('_publications/3/', 0);
  await expect(page.locator('#app')).toHaveText('Page ready', { timeout: 60_000 });
});

test('a page that no longer exists says so and is not asked for again', async ({ page }) => {
  await page.clock.install();
  const fixture = mock.create({ html }); fixture.files = files;
  // The entry script fails for good; the third try asks for the document
  mock.faults.set(`_publications/${fixture.version}/page.mjs`, 1_000);
  await mock.prepareBrowser(page, fixture);
  await page.goto(mock.url(fixture));
  await expect(page.getByRole('status')).toContainText(/Opening retries in \d+ s/);
  mock.pages.delete(fixture.id);
  await expect(async () => {
    await page.clock.runFor(5_000);
    await expect(page.getByRole('status')).toHaveText('This page is no longer here.', { timeout: 200 });
  }).toPass({ timeout: 20_000 });
  const asked = mock.requests.length;
  await page.clock.runFor(10 * 60_000);
  expect(mock.requests.length).toBe(asked);
});

test('an open tab says in one sentence that its page was deleted, whatever else it had to report', async ({ page }) => {
  const fixture = mock.create({ html }); fixture.files = files;
  await mock.prepareBrowser(page, fixture);
  await page.goto(mock.url(fixture));
  await page.waitForFunction(() => !!window.tendril);
  await page.evaluate(() => window.tendril.ready());
  const report = (type: string, detail: unknown) => page.evaluate(([name, value]) => { dispatchEvent(new CustomEvent(name as string, { detail: value })); }, [type, detail] as const);
  const quota = { kind: 'hard-quota', code: 'do_daily_quota_exceeded', metric: 'do_daily_requests' };
  await report('tendril:limit', quota);
  await report('tendril:page-gone', 'page');
  await report('tendril:limit', quota);
  // The notice's root is closed to page scripts: read what a screen reader gets
  const session = await page.context().newCDPSession(page);
  const { nodes } = await session.send('Accessibility.getFullAXTree');
  const alert = nodes.filter(node => node.role?.value === 'StaticText').map(node => String(node.name?.value)).join(' ');
  expect(alert).toContain('This page was deleted, and what you see is the copy on this device.');
  expect(alert).not.toContain('quota');
});
