// Owner dashboard page list at scale (issue #168): active pages as cards, archived pages as a
// dense, separately searched and paged row list, bulk actions and meters, at desktop and phone
// widths. The e2e server seeds 45 archived session-page tombstones (15 with the host copy
// deleted) for a dedicated dashboard account, so the bulk archive cannot touch other specs' pages; this spec adds real active pages.
import { test, expect, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { claim, createPage, deletePage, SERVICE, DASHBOARD_OWNER, DASHBOARD_TOKEN, type Handle } from './local-helpers';

const shots = process.env.DASHBOARD_SHOTS ?? join(process.cwd(), 'test-results', 'dashboard-pages');
const ownerCookie = { name: '__Host-tendriller', value: DASHBOARD_TOKEN, domain: 'service.localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' as const };
const SEEDED = 45;

/** Rows whose box lies fully inside the viewport. */
const rowsOnScreen = (page: Page) => page.evaluate(() => [...document.querySelectorAll('.tomb-table tbody tr')]
  .filter(row => { const box = row.getBoundingClientRect(); return box.top >= 0 && box.bottom <= window.innerHeight; }).length);

test('the owner page list shows active cards and a dense, searchable archived list at desktop and phone widths', async ({ browser }) => {
  mkdirSync(shots, { recursive: true });
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
  await context.addCookies([ownerCookie]);
  const pages: Handle[] = [];
  try {
    for (let i = 0; i < 2; i++) { const handle = await createPage(DASHBOARD_OWNER); await claim(context, handle); pages.push(handle); }
    const page = await context.newPage();
    const active = (await (await page.request.get(`${SERVICE}/api/account/pages?state=active&limit=1`)).json() as { total: number }).total;
    expect(active).toBeGreaterThanOrEqual(2);

    await page.goto(`${SERVICE}/dashboard#pages`);
    await expect(page.getByRole('heading', { name: 'Your pages' })).toBeVisible();
    await expect(page.locator('#meter-active-label')).toHaveText('Active pages');
    await expect(page.locator('#meter-storage-label')).toHaveText('Host storage');
    // Active pages are cards; archived pages wait in a collapsed section.
    await expect(page.locator('article.page-card[data-lifecycle="active"]')).toHaveCount(Math.min(25, active));
    const archived = page.locator('details#archived');
    await expect(archived).not.toHaveAttribute('open', '');
    await expect(archived.locator(':scope > summary')).toContainText(`Archived (${SEEDED})`);
    await archived.locator(':scope > summary').click();
    await expect(page.locator('.tomb-table tbody tr')).toHaveCount(SEEDED);
    await expect(page.getByRole('rowheader', { name: /Session 07 notes/ })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Restore Session 07 notes' })).toBeVisible();
    await expect(page.locator('.tomb-note')).toHaveCount(1);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: join(shots, 'dashboard-desktop.png'), fullPage: true });
    await archived.scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(shots, 'dashboard-desktop-archived.png') });

    // Archived search and page size, keyboard only.
    await page.locator('#archived-q').focus();
    await page.keyboard.type('session 07');
    await page.keyboard.press('Enter');
    await expect(page.locator('.tomb-table tbody tr')).toHaveCount(1);
    await page.goto(`${SERVICE}/dashboard?asize=25#archived`);
    await expect(page.locator('.tomb-table tbody tr')).toHaveCount(25);
    await expect(page.getByText(`Showing 25 of ${SEEDED}`)).toBeVisible();
    await page.locator('#archived').getByRole('link', { name: /Next/ }).click();
    await expect(page.locator('.tomb-table tbody tr')).toHaveCount(SEEDED - 25);

    // The host-copy-deleted filter shows only those rows, with the peer explanation once.
    await page.goto(`${SERVICE}/dashboard?state=host_data_deleted#archived`);
    await expect(page.locator('.tomb-table tbody tr[data-lifecycle="host_data_deleted"]')).toHaveCount(15);
    await expect(page.locator('.tomb-note')).toContainText('need a peer to restore');

    // Bulk-archive the active pages.
    await page.goto(`${SERVICE}/dashboard?state=active#pages`);
    await expect(page.locator('article.page-card[data-lifecycle="active"]')).toHaveCount(Math.min(25, active));
    await page.locator('#select-all').check();
    await page.locator('#bulk-action').selectOption('archive');
    await page.locator('#bulk-submit').click();
    await expect(page.getByText(`${Math.min(25, active)} pages archived.`)).toBeVisible();
    const after = await (await page.request.get(`${SERVICE}/api/account/pages?limit=1`)).json() as { usage: { activePages: { used: number }; archivedPages: number } };
    expect(after.usage.activePages.used).toBe(active - Math.min(25, active));

    // Phone width: no horizontal scroll and at least 8 archived rows per screen.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(`${SERVICE}/dashboard?asize=50#archived`);
    // Name any element that sticks out past the viewport, for a readable failure.
    expect(await page.evaluate(() => [...document.querySelectorAll('body *')].filter(el => el.getBoundingClientRect().right > window.innerWidth + 1
      && getComputedStyle(el).position !== 'fixed' && !el.closest('dialog, .sr-only, .row-menu')).slice(0, 5)
      .map(el => `${el.tagName.toLowerCase()}.${el.className} ${Math.round(el.getBoundingClientRect().right)}`))).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await page.locator('.tomb-table tbody tr').nth(2).evaluate(row => row.scrollIntoView({ block: 'start' }));
    await expect.poll(() => rowsOnScreen(page)).toBeGreaterThanOrEqual(8); // the page scrolls smoothly
    await page.screenshot({ path: join(shots, 'dashboard-390-archived.png') });
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: join(shots, 'dashboard-390.png'), fullPage: true });
  } finally {
    for (const handle of pages) await deletePage(handle).catch(() => undefined);
    await context.close();
  }
});
