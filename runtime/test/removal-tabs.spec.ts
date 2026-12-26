// Two live tabs of one page, entered through different URLs, at a removal (runtime/src/device.ts,
// runtime/src/sw.ts): every live sibling closes before anything is deleted, deletion follows the
// sibling's acknowledgement at once, and the service worker's forget never waits behind a release
// download, nor lets one write a cache afterwards.
import { test, expect, type Page } from '@playwright/test';
import { MockServer } from './mock-server';
let mock: MockServer;
test.beforeAll(async () => { mock = new MockServer(); await mock.start(); });
test.afterAll(async () => { await mock.stop(); });

interface Times { closed?: number; wipe?: number; done?: number }
interface RemovalTabsWindow extends Window {
  __removal?: Times;
}
// Each tab records, on the shared performance clock, when its local data closed, when its first
// registered wipe (the first deletion) started and when its whole forget finished.
async function instrument(page: Page) {
  await page.waitForFunction(() => !!window.tendril?.local);
  await page.evaluate(() => {
    const now = () => performance.timeOrigin + performance.now();
    const local = window.tendril.local;
    const times: Times = {};
    (window as RemovalTabsWindow).__removal = times;
    local.onClose(() => { times.closed = now(); queueMicrotask(() => local.forget({ reason: 'removed' }).then(() => { times.done = now(); })); });
    local.registerWipe(async () => { times.wipe ??= now(); });
  });
}
const finished = async (page: Page): Promise<Times> => (await page.waitForFunction(() => {
  const r = (window as RemovalTabsWindow).__removal;
  return r?.done ? r : undefined;
}, null, { timeout: 8_000 })).jsonValue() as Promise<Times>;
const remove = (page: Page) => page.evaluate(() => { void window.tendril.local.forget({ reason: 'removed' }); });

async function twoTabs(page: Page, second: Page, fixture: ReturnType<MockServer['create']>, beforeSecond?: () => Promise<void>) {
  for (const tab of [page, second]) await mock.prepareBrowser(tab, fixture);
  await page.goto(mock.url(fixture));
  await instrument(page);
  await beforeSecond?.();
  // The second tab enters through the page's document path rather than its base.
  await second.goto(mock.url(fixture) + 'index.html?tab=2');
  await instrument(second);
}

for (const both of [false, true]) {
  test(`two live tabs at different entry URLs, ${both ? 'both confirming' : 'one confirming'} the removal: the sibling closes first and deletion follows its ack at once`, async ({ context }) => {
    const fixture = mock.create();
    const first = await context.newPage(), second = await context.newPage();
    await twoTabs(first, second, fixture);
    await Promise.all((both ? [first, second] : [first]).map(remove));
    const [a, b] = [await finished(first), await finished(second)];
    // Every live tab closed before either tab deleted anything.
    expect(b.closed!).toBeLessThan(a.wipe!);
    expect(a.closed!).toBeLessThan(b.wipe!);
    // Neither waited out CLOSE_ACK_MAX_MS for an acknowledgement.
    expect(a.wipe! - a.closed!).toBeLessThan(300);
    expect(b.wipe! - b.closed!).toBeLessThan(300);
  });
}

test('a removal while the service worker saves a new release finishes without waiting for the download, and no cache is written afterwards', async ({ context }) => {
  const fixture = mock.create({ noSw: false });
  const first = await context.newPage(), second = await context.newPage();
  await twoTabs(first, second, fixture, async () => {
    // Release 1 saved and the worker controlling the page.
    await first.evaluate(() => window.tendril.publication.saveOffline());
    await first.waitForFunction(() => !!navigator.serviceWorker?.controller, null, { timeout: 10_000 });
    // A publish: the second tab's navigation makes the worker save release 2, whose one extra file downloads slowly.
    fixture.version = 2; fixture.files = { 'extra.js': { type: 'text/javascript', body: '// extra' } };
    mock.delays.set(`_publications/2/extra.js`, 1_500);
  });
  await expect.poll(() => mock.requests.filter(path => path === mock.base(fixture) + '_publications/2/extra.js').length, { timeout: 5_000 }).toBeGreaterThan(0);
  await remove(first);
  const [a, b] = [await finished(first), await finished(second)];
  expect(b.closed!).toBeLessThan(a.wipe!);
  expect(a.done! - a.closed!).toBeLessThan(300);
  expect(b.done! - b.closed!).toBeLessThan(300);
  // Past the slow download: the aborted save left no saved file and no worker remains (read
  // from a fresh tab of the origin; the closed tabs open no caches).
  await first.waitForTimeout(1_800);
  const probe = await context.newPage();
  await probe.goto(mock.origin + '/probe');
  expect(await probe.evaluate(async () => ({
    entries: (await Promise.all((await caches.keys()).map(async name => (await (await caches.open(name)).keys()).length))).reduce((sum, count) => sum + count, 0),
    workers: (await navigator.serviceWorker.getRegistrations()).length,
  }))).toEqual({ entries: 0, workers: 0 });
});
