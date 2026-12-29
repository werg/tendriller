// A phone's connection can die with a question to the page service on it. The page then asks again,
// says what is slow or failed meanwhile, and opens; nobody is left with a screen that says nothing.
import { test as base, expect } from '@playwright/test';
import { createAgentWorkspace } from './agent-workspace';
import { LOCAL_WORKER_PORT } from '../../scripts/e2e-network.ts';
import { localCertificatePin } from '../../scripts/first-app-fixture.ts';
import { SERVICE } from './local-helpers';

const ENGINE = (process.env.TENDRILLER_BROWSER ?? 'chromium') as 'chromium' | 'firefox' | 'webkit';
const test = base.extend({
  browserName: [ENGINE, { scope: 'worker' }],
  permissions: ENGINE === 'chromium' ? ['camera', 'microphone', 'geolocation'] : [],
  launchOptions: [async ({ launchOptions }, use) => {
    if (ENGINE !== 'chromium') {
      await use(ENGINE === 'firefox' ? { firefoxUserPrefs: { 'network.dns.forceResolve': '127.0.0.1', 'network.dns.disableIPv6': false } } : {});
      return;
    }
    const certificatePin = await localCertificatePin(LOCAL_WORKER_PORT);
    await use({ ...launchOptions, args: [...(launchOptions.args ?? []), `--ignore-certificate-errors-spki-list=${certificatePin}`] });
  }, { scope: 'worker' }],
});

test('a private page opens though an answer on the way in is lost, and says what it waits for', async ({ browser }) => {
  test.setTimeout(420_000);
  const ws = await createAgentWorkspace('e2e-lost-answer-'), ids: string[] = [], email = 'lost-answer@example.test';
  try {
    await ws.tendril('workspace', 'init', '--service', SERVICE, '--owner', email, '--handle', 'lost-answer');
    const created = await ws.tendril('page', 'new', 'notes', '--template', 'notes', '--handle', 'keeper-lost-answer');
    const id: string = created.id ?? created.page?.id;
    ids.push(id);
    const url = await ws.patchPageUrl(id);
    ws.startAgent();
    await ws.waitFor(event => event.page === id && event.canAuthor === true, 'the page is ready', 90_000);
    const signedIn = await browser.newContext({ ignoreHTTPSErrors: true });
    const first = await signedIn.newPage();
    await first.goto(url);
    await first.getByLabel('Local dev email (no password)').fill(email);
    await first.getByRole('button', { name: 'Continue locally' }).click();
    await first.getByRole('button', { name: 'Automatic' }).click();
    await expect(first.locator('#connection-status')).toHaveAttribute('data-ready', 'author', { timeout: 90_000 });
    const cookies = await signedIn.cookies();
    await signedIn.close();
    // A new device each time: its first question of that kind gets no answer
    for (const route of ['attest', 'selfAdmit', 'getContent']) {
      const context = await browser.newContext({ ignoreHTTPSErrors: true });
      await context.addCookies(cookies);
      let lost = 0;
      await context.route(new RegExp(`/_tendril/log/${route}(?:[?]|$)`), async handler => { if (lost++ > 0) await handler.fallback(); });
      const page = await context.newPage();
      await page.goto(url);
      await expect(page.locator('.tendril-shell-more'), route).toContainText('The page service is slow to answer', { timeout: 30_000 });
      await expect(page.locator('.tendril-shell-more').getByRole('button', { name: 'Try again' })).toBeVisible();
      await expect(page.locator('#connection-status'), route).toHaveAttribute('data-ready', 'author', { timeout: 60_000 });
      expect(lost, route).toBeGreaterThan(1);
      await context.close();
    }
    // One whose answers never come: the page goes on saying so, and keeps the failure with its errors
    const context = await browser.newContext({ ignoreHTTPSErrors: true });
    await context.addCookies(cookies);
    await context.route(/\/_tendril\/log\/selfAdmit\?/u, () => {});
    const page = await context.newPage();
    await page.goto(url);
    await expect(page.locator('.tendril-shell-more')).toContainText('The page service did not answer', { timeout: 60_000 });
    const kept = await page.evaluate(() => (window as unknown as { tendril: { errors: { list(): { message: string; context?: string }[] } } }).tendril.errors.list());
    expect(kept.map(entry => entry.context)).toContain('opening:owner');
    expect(JSON.stringify(kept)).not.toMatch(/[0-9a-f]{32}/u);
    await context.close();
  } finally { await ws.cleanup(ids); }
});
