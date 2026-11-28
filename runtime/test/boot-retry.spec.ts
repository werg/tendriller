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
    expect(await page.evaluate(() => (window as any).pageRan)).toBe(1);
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
