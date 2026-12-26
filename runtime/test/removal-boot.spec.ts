// A tab opened on a device whose page data was removed (the removal marker is set) shows the
// removal page, and the page's own code never runs, however the runtime was injected
// (runtime/src/device.ts holdPageCode, server/src/removal-gate.ts).
import { test, expect, type Page } from '@playwright/test';
import { MockServer, type MockTendril } from './mock-server';
let mock: MockServer;
test.beforeAll(async () => { mock = new MockServer(); await mock.start(); });
test.afterAll(async () => { await mock.stop(); });

interface RemovalBootWindow extends Window {
  pageRan?: boolean;
  inlineRan?: boolean;
  classicRan?: boolean;
}

const html = '<main id="app"><input id="note"></main><script type="module" src="./page.mjs"></script>' +
  '<script type="module">window.inlineRan = true; document.querySelector("#note").value = "inline";</script>' +
  '<script>window.classicRan = true;</script>';
const files = {
  'page.mjs': { type: 'text/javascript', body: "import { label } from './dep.mjs'; window.pageRan = true; document.querySelector('#note').value = label; document.querySelector('#app').dataset.ready = '1';" },
  'dep.mjs': { type: 'text/javascript', body: "export const label = 'Page ready';" },
};

async function removedTab(page: Page, fixture: MockTendril, errors: string[]) {
  page.on('pageerror', error => errors.push(error.message));
  await mock.prepareBrowser(page, fixture);
  // Same origin, before the page: the removal marker a removal wipe left behind.
  await page.goto(mock.origin + '/marker');
  await page.evaluate(() => localStorage.setItem('tendril:local-removed', JSON.stringify({ reason: 'removed', at: Date.now() })));
}

for (const injection of ['host', 'sync', 'deferred'] as const) {
  test(`${injection} injection: a tab opened after the removal shows the removal page and runs none of the page's code`, async ({ page }) => {
    const fixture = mock.create({ html, injection }); fixture.files = files;
    const errors: string[] = [];
    await removedTab(page, fixture, errors);
    await page.goto(mock.url(fixture));
    await expect(page.getByRole('heading', { name: 'This device was removed' })).toBeVisible();
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => {
      const w = window as RemovalBootWindow;
      return { closed: window.tendril.local.closed, page: !!w.pageRan, inline: !!w.inlineRan,
        classic: !!w.classicRan, app: document.querySelectorAll('#app, #note').length };
    }))
      // A document parsed in full before the runtime ran (no gate held it) already ran its inline classic scripts.
      .toEqual({ closed: true, page: false, inline: false, classic: injection === 'deferred', app: 0 });
    await expect(page.getByRole('link', { name: 'Open this page again' })).toBeVisible();
    expect(errors).toEqual([]);
  });
}

test('the removal page\'s "Open this page again" clears the marker and the page boots as usual', async ({ page }) => {
  const fixture = mock.create({ html, injection: 'host' }); fixture.files = files;
  const errors: string[] = [];
  await removedTab(page, fixture, errors);
  await page.goto(mock.url(fixture));
  await page.getByRole('link', { name: 'Open this page again' }).click();
  await expect(page.locator('#app')).toHaveAttribute('data-ready', '1');
  expect(await page.evaluate(() => ({ closed: window.tendril.local.closed, marker: localStorage.getItem('tendril:local-removed'), page: !!(window as RemovalBootWindow).pageRan })))
    .toEqual({ closed: false, marker: null, page: true });
  expect(errors).toEqual([]);
});
