// A copy of a page in the browser, on the page log: the owner's notes page seals the notes it can
// read to the new page's Worker, which creates the copy's log with them (session/log-forks.mjs).
// The notes page is private: its app is a sealed release, which the host does not copy. Listed as
// a public fork, the copy is a public page: the new page's Worker publishes the app as public
// content of the copy, and anyone opens it. The copy goes on independently of its parent.
import { test, expect } from '@playwright/test';
import { createAgentWorkspace } from './agent-workspace';
import { claim, OWNER, OWNER_TOKEN, SERVICE, signInFixture } from './local-helpers';

test('the owner copies a notes page with its notes into a new page that goes on independently', async ({ browser }) => {
  test.setTimeout(300_000);
  const ws = await createAgentWorkspace('e2e-page-forks-');
  const pageIds: string[] = [];
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
  try {
    const handle = `fork-${Date.now().toString(36).slice(-6)}`;
    await ws.tendril('workspace', 'init', '--service', SERVICE, '--owner', OWNER, '--handle', handle);
    const created = await ws.tendril('page', 'new', 'field', '--template', 'notes', '--handle', 'field-notes-bot',
      '--param', 'title=Field Notes', '--no-publish');
    const pageId: string = created.id ?? created.page?.id;
    pageIds.push(pageId);
    const pageUrl = await ws.patchPageUrl(pageId);
    await ws.tendril('page', 'publish', 'field');
    await signInFixture(ctx, OWNER_TOKEN);
    await claim(ctx, { page_url: pageUrl });
    ws.startAgent();
    await ws.waitFor(e => e.page === pageId && e.canAuthor === true, 'notes page can author', 90_000);

    const page = await ctx.newPage();
    await page.goto(pageUrl);
    await expect(page.locator('#connection-status')).toHaveAttribute('data-ready', 'author', { timeout: 90_000 });
    const kept = 'Kept in the copy: the river gauge reads 2.4 m';
    await page.getByLabel('New note').fill(kept);
    await page.getByRole('button', { name: 'Save note', exact: true }).click();
    await expect(page.locator('body')).toContainText(kept, { timeout: 30_000 });

    await page.getByRole('button', { name: 'More' }).click();
    await page.getByRole('menuitem', { name: /Versions & forks/ }).click();
    await page.getByLabel('New page name').fill('Field Notes copy');
    // The other choices wait under Options, with their defaults
    await page.locator('details.options > summary').click();
    await expect(page.getByLabel('Starting data')).toHaveValue('state');
    // Listed on this page: its name and origin, never its keyed link
    // Who may write the listed copy is offered only with listing, and starts as anyone
    await expect(page.getByLabel('Allow anonymous shared participation')).toBeHidden();
    await page.getByLabel('List as a public fork on this page').check();
    await expect(page.getByLabel('Allow anonymous shared participation')).toBeChecked();
    const popup = ctx.waitForEvent('page');
    await page.getByRole('button', { name: 'Fork', exact: true }).click();
    const copy = await popup;
    await expect(page.getByRole('status').filter({ hasText: 'Your copy is ready' }).first()).toBeVisible({ timeout: 150_000 });
    // The copy's shell boots the app from the copy's own release: without it the notes never show
    await expect(copy.locator('#connection-status')).toHaveAttribute('data-ready', 'author', { timeout: 90_000 });
    await expect(copy.locator('body')).toContainText(kept, { timeout: 30_000 });
    const listed = page.locator('section').filter({ hasText: 'Public forks listed on this page' });
    await expect(listed.getByRole('link', { name: 'Field Notes copy' })).toBeVisible({ timeout: 30_000 });
    expect(await listed.getByRole('link', { name: 'Field Notes copy' }).getAttribute('href')).toBe(new URL(copy.url()).origin + '/');
    // A public copy of this private page serves its app unencrypted: anyone opens it without signing in
    const visitor = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
    try {
      const anon = await visitor.newPage();
      await anon.goto(new URL(copy.url()).origin + '/');
      await expect(anon.locator('body')).toContainText(kept, { timeout: 90_000 });
    } finally { await visitor.close(); }

    // The copy goes on by itself: its notes do not reach the parent, and the parent's do not reach it
    const onlyCopy = 'Only in the copy';
    await copy.getByLabel('New note').fill(onlyCopy);
    await copy.getByRole('button', { name: 'Save note', exact: true }).click();
    await expect(copy.locator('body')).toContainText(onlyCopy, { timeout: 30_000 });
    await copy.reload();
    await expect(copy.locator('body')).toContainText(onlyCopy, { timeout: 90_000 });
    await expect(copy.locator('body')).toContainText(kept);
    await page.reload();
    await expect(page.locator('body')).toContainText(kept, { timeout: 90_000 });
    await expect(page.locator('body')).not.toContainText(onlyCopy);
  } finally {
    await ctx.close();
    await ws.cleanup(pageIds);
  }
});
