// Owner Home Tendril page list at scale (issue #168): active pages as 1-click cards, archived
// pages in a collapsible section, and Usage & Quotas meters at desktop and phone widths.
import { test, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { claim, createPage, deletePage, SERVICE, DASHBOARD_OWNER, DASHBOARD_TOKEN, type Handle } from './local-helpers';

const shots = process.env.DASHBOARD_SHOTS ?? join(process.cwd(), 'test-results', 'dashboard-pages');
const ownerCookie = { name: '__Host-tendriller', value: DASHBOARD_TOKEN, domain: 'service.localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' as const };
const SEEDED = 45;

test('the owner Home Tendril shows active cards, archived pages, and usage meters at desktop and phone widths', async ({ browser }) => {
  mkdirSync(shots, { recursive: true });
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
  await context.addCookies([ownerCookie]);
  const pages: Handle[] = [];
  try {
    for (let i = 0; i < 2; i++) { const handle = await createPage(DASHBOARD_OWNER); await claim(context, handle); pages.push(handle); }
    const page = await context.newPage();
    const active = (await (await page.request.get(`${SERVICE}/api/account/pages?state=active&limit=1`)).json() as { total: number }).total;
    expect(active).toBeGreaterThanOrEqual(2);

    await page.goto(`${SERVICE}/dashboard`);
    await expect(page.getByRole('tab', { name: 'Pages' })).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('a.ds-item').first()).toBeVisible({ timeout: 15_000 });

    // Archived pages wait in a collapsed disclosure section.
    const archived = page.locator('details', { hasText: `Archived pages (${SEEDED})` });
    await expect(archived).toBeVisible();
    await expect(archived).not.toHaveAttribute('open', '');
    await archived.locator(':scope > summary').click();
    await expect(archived).toContainText('Session 07 notes');
    await expect(archived).toContainText('Host copy deleted');
    await page.screenshot({ path: join(shots, 'dashboard-desktop.png'), fullPage: true });

    // Usage & Quotas meters live in Account & billing.
    await page.getByRole('tab', { name: 'Account & billing' }).click();
    await expect(page.locator('body')).toContainText('Usage & Quotas');
    await expect(page.locator('body')).toContainText('Active pages');
    await expect(page.locator('body')).toContainText('Storage');

    // Phone width: zero horizontal overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('tab', { name: 'Pages' }).click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await page.screenshot({ path: join(shots, 'dashboard-390.png'), fullPage: true });
  } finally {
    for (const handle of pages) await deletePage(handle).catch(() => undefined);
    await context.close();
  }
});
