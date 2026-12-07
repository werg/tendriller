// End-to-end integration tests for public service surfaces, authentication, dashboard IA & UX,
// blueprints, Pro billing & named subdomains, Team custom domains, admin signed broadcasts,
// suspended account & page-hold appeals, and GDPR data export + account deletion.
import { test, expect } from '@playwright/test';
import { createApplicationSession, createLogGenesis, openApplicationDevice } from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { exportPageBlueprint } from '../../session/blueprint.mjs';
import {
  ADMIN_TOKEN,
  claim,
  createPage,
  DELETE_TOKEN,
  deletePage,
  localPageUrl,
  openClaimed,
  PRO_OWNER,
  PRO_TOKEN,
  publish,
  provisionFixtureHome,
  SERVICE,
  signInFixture,
  SUSPENDED_TOKEN,
  TEAM_OWNER,
  TEAM_TOKEN,
  TEST_ACCESS_TOKEN,
} from './local-helpers';

test('public pages, interactive prompt builder, pricing toggle, platform guides, status & legal render cleanly', async ({ page, context }) => {
  // Anonymous landing page & interactive prompt builder.
  await page.goto(`${SERVICE}/`);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  await page.locator('#prompt-email').fill('alice@example.test');
  await page.locator('.idea-chip').first().click();
  await expect(page.locator('#prompt-text')).toContainText('alice@example.test');

  // Pricing monthly/annual toggle.
  await page.goto(`${SERVICE}/pricing`);
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
  const yearToggle = page.locator('#interval-year');
  if (await yearToggle.count()) {
    await yearToggle.click();
    await expect(page.locator('body')).toContainText('$100');
  }

  // Self-host, platform guides, status, and legal docs.
  for (const path of ['/self-host', '/agents', '/agents/claude-code', '/status', '/terms', '/privacy']) {
    const res = await page.goto(`${SERVICE}${path}`);
    expect(res?.status(), path).toBe(200);
    await expect(page.locator('main')).toBeVisible();
  }

  // The signed-in landing page opens the account without provisioning a Home.
  await signInFixture(context, PRO_TOKEN);
  await page.goto(`${SERVICE}/`);
  await expect(page.locator('.home-welcome-cta')).toHaveAttribute('href','/home');
  await page.goto(`${SERVICE}/?home=1`);
  await expect(page).toHaveURL(`${SERVICE}/?home=1`);
  await expect(page.locator('#prompt-text')).toBeVisible();
});

test('/auth/test strips token fragment, signs in, and offers the account access choice', async ({ browser }) => {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    const page = await ctx.newPage();
    await page.goto(`${SERVICE}/auth/test#token=${encodeURIComponent(TEST_ACCESS_TOKEN)}`);
    await expect(page).toHaveURL(`${SERVICE}/auth/test`);
    await expect(page.locator('input[name="token"]')).toHaveValue(TEST_ACCESS_TOKEN);
    await page.getByRole('button', { name: 'Open test account' }).click();
    await expect(page.getByRole('button', {name:'Use one Personal Home'})).toBeVisible();
  } finally {
    await ctx.close();
  }
});

test('Pro Home Tendril: pages-first IA, Account settings, PAYG billing, named subdomains, page activity & blueprint import', async ({ browser }) => {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
  const handle = await createPage(PRO_OWNER);
  let blueprintPageId: string | null = null;
  try {
    await signInFixture(ctx, PRO_TOKEN);
    await provisionFixtureHome(ctx);
    await claim(ctx, handle);
    await publish(handle, '<h1>Pro App</h1>');

    const page = await ctx.newPage();
    await page.goto(`${SERVICE}/dashboard`);
    await expect(page.locator('a.ds-item', { hasText: 'E2E page' })).toBeVisible({ timeout: 20_000 });

    // Account & billing tab exposes default_paranoid & auto_delete_archived toggles.
    await page.getByRole('tab', { name: 'Account & billing' }).click();
    await expect(page.locator('body')).toContainText('Default Paranoid mode');
    await expect(page.locator('body')).toContainText('Auto-free archived host copies');

    // Page Activity shows actual page name + Open page & Page settings buttons.
    await page.goto(`${SERVICE}/dashboard/t/${handle.id}`);
    await expect(page.locator('h1')).toContainText('E2E page');
    await expect(page.getByRole('link', { name: /Open page/ })).toBeVisible();
    await expect(page.getByRole('link', { name: /Page settings/ })).toBeVisible();

    // Import real portable PageBlueprint (v2) exported from a Chronolog SQL session -> lands on Page Activity with Open link.
    const bpDev = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
    const bpGenesis = await createLogGenesis({
      creator: {
        publicKey: bpDev.identity.publicKey,
        wrapKey: bpDev.wrapKey.publicKey,
        reader: true,
        writer: true,
        administrator: true,
      },
      privateLog: true,
      topics: { items: { module: 'chronolog/sql' } },
    });
    const bpSession = await createApplicationSession({
      device: bpDev,
      genesis: bpGenesis.genesisBytes,
      casNodes: bpGenesis.casNodes,
      epochKeys: new Map([[0, bpGenesis.epoch0Key!]]),
    });
    let exportedBlueprint: unknown;
    try {
      const mig = await bpSession.submit({
        operationId: 'bp-init-items',
        updates: [{ topic: 'items', input: { command: 'migrate', arguments: { statements: ['CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, title TEXT)'] } } }],
      });
      expect((await mig.materialized()).outcome).toBe('accepted');
      exportedBlueprint = await exportPageBlueprint(bpSession, { title: 'Blueprint Tracker', description: 'Portable E2E tracker' });
    } finally {
      await bpSession.close();
    }
    const bpRes = await ctx.request.post(`${SERVICE}/dashboard/pages/from-blueprint`, {
      headers: { Origin: SERVICE, 'Content-Type': 'application/json', Accept: 'application/json' },
      data: {
        name: 'Blueprint Tracker',
        blueprint: exportedBlueprint,
      },
    });
    expect(bpRes.status(), await bpRes.text()).toBe(201);
    const bpCreated = await bpRes.json() as { id: string };
    blueprintPageId = bpCreated.id;
    await page.goto(`${SERVICE}/dashboard/t/${blueprintPageId}`);
    await expect(page.locator('h1')).toContainText('Blueprint Tracker');
    await expect(page.getByRole('link', { name: /Open page/ })).toBeVisible();

    // Billing & PAYG settings.
    await page.goto(`${SERVICE}/dashboard/billing`);
    await expect(page.locator('body')).toContainText('Group video · up to 12 people, 720p');
    await expect(page.locator('body')).toContainText('Personal app connections');
    await page.locator('input[name="payg_enabled"]').check();
    await page.locator('#spend-cap-usd').fill('40');
    await page.getByRole('button', { name: 'Save overage settings' }).click();
    await expect(page).toHaveURL(/\/dashboard\/billing\?saved=1/);
    await expect(page.locator('#spend-cap-usd')).toHaveValue('40');

    // Named subdomains on /dashboard/domains show human-readable page names, not bare IDs.
    await page.goto(`${SERVICE}/dashboard/domains`);
    const subOptionText = await page.locator(`#sub-page option[value="${handle.id}"]`).textContent();
    expect(subOptionText).toContain('E2E page');
    const subName = `e2e-pro-${Date.now().toString(36).slice(-5)}`;
    await page.locator('#sub-page').selectOption(handle.id);
    await page.locator('#sub-name').fill(subName);
    await page.getByRole('button', { name: /Save subdomain/ }).click();
    await expect(page).toHaveURL(/status=subdomain_saved/);
    await expect(page.locator('#subdomains')).toContainText(`${subName}.pages.localhost`);

    // Remove named subdomain cleanly.
    await page.locator('#subdomains').getByRole('button', { name: 'Remove' }).first().click();
    await expect(page).toHaveURL(/status=subdomain_removed/);

    // Home manage sheet opens and closes cleanly on Escape.
    await page.goto(`${SERVICE}/dashboard`);
    const row = page.locator('li.has-action', { hasText: 'E2E page' });
    await expect(row).toBeVisible({ timeout: 20_000 });
    await row.locator('[data-action="manage-page"]').click();
    await expect(page.locator('dialog[open]')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.locator('dialog[open]')).toBeHidden();
  } finally {
    if (blueprintPageId) {
      await ctx.request.post(`${SERVICE}/dashboard/t/${blueprintPageId}/delete`, {
        headers: { Origin: SERVICE },
        form: { confirm: blueprintPageId },
      }).catch(() => {});
    }
    await ctx.close();
    await deletePage(handle);
  }
});

test('Team dashboard: linked OAuth badges & custom domains lifecycle', async ({ browser }) => {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
  const handle = await createPage(TEAM_OWNER);
  try {
    await signInFixture(ctx, TEAM_TOKEN);
    await provisionFixtureHome(ctx);
    await claim(ctx, handle);
    const page = await ctx.newPage();

    // Linked providers show verified checkmarks in Home → Account & billing.
    await page.goto(`${SERVICE}/dashboard`);
    await page.getByRole('tab', { name: 'Account & billing' }).click();
    await expect(page.locator('body')).toContainText('GitHub linked');
    await expect(page.locator('body')).toContainText('Google linked');

    // Add and remove custom domain with human-readable page label.
    await page.goto(`${SERVICE}/dashboard/domains`);
    const domainOptionText = await page.locator(`#domain-page option[value="${handle.id}"]`).textContent();
    expect(domainOptionText).toContain('E2E page');
    const customHost = `app-${Date.now().toString(36).slice(-5)}.example.test`;
    await page.locator('#domain-page').selectOption(handle.id);
    await page.locator('#domain-host').fill(customHost);
    await page.getByRole('button', { name: /Add custom domain/ }).click();
    await expect(page).toHaveURL(/status=added/);
    const domain = page.getByRole('listitem').filter({ hasText: customHost });
    await expect(domain).toContainText('Pending DNS');
    await domain.getByRole('button', { name: 'Remove', exact: true }).click();
    await expect(page).toHaveURL(/status=removed/);
    await expect(domain).toHaveCount(0);
  } finally {
    await ctx.close();
    await deletePage(handle);
  }
});

test('Admin console publishes a signed system broadcast visible on /status, /dashboard & in-page utility shell, then revokes it', async ({ browser }) => {
  const adminCtx = await browser.newContext({ ignoreHTTPSErrors: true });
  const userCtx = await browser.newContext({ ignoreHTTPSErrors: true });
  const handle = await createPage(PRO_OWNER);
  const title = `Scheduled maintenance ${Date.now().toString(36)}`;
  let publishedBroadcast = false;
  try {
    await signInFixture(adminCtx, ADMIN_TOKEN);
    await signInFixture(userCtx, PRO_TOKEN);
    await provisionFixtureHome(userCtx);
    await publish(handle, '<h1>Broadcast Check</h1>');

    const adminPage = await adminCtx.newPage();
    await adminPage.goto(`${SERVICE}/admin`);
    await expect(adminPage.locator('body')).toContainText(/Broadcast|Moderation|Admin/i);

    // Publish an info broadcast targeting dashboard, page_owners, and page_all.
    const form = adminPage.locator('form[action="/admin/broadcast"]');
    await form.locator('input[name="title"]').fill(title);
    await form.locator('textarea[name="summary"], input[name="summary"]').first().fill('Zero-downtime rolling update in progress.');
    await form.locator('select[name="kind"]').selectOption('maintenance');
    await form.locator('select[name="severity"]').selectOption('recommended');
    for (const aud of ['dashboard', 'page_owners', 'page_all']) {
      const box = form.locator(`input[name="audience"][value="${aud}"]`);
      if (await box.count()) await box.check();
    }
    await form.locator('button[type="submit"]').click();
    await expect(adminPage.locator('body')).toContainText(title);
    publishedBroadcast = true;

    // Visible on /status and /dashboard.
    const userPage = await userCtx.newPage();
    await userPage.goto(`${SERVICE}/status`);
    await expect(userPage.locator('body')).toContainText(title);
    await userPage.goto(`${SERVICE}/dashboard`);
    await expect(userPage.locator('body')).toContainText(title);

    // Visible inside an active page's runtime utility shell (Page options alert dot + Diagnostics badge!).
    await openClaimed(userPage, handle);
    const optionsBtn = userPage.locator('tendril-utility').getByRole('button', { name: /Page options/ });
    await expect(optionsBtn).toBeVisible();
    await optionsBtn.click();
    const diagBtn = userPage.locator('tendril-utility').getByRole('button', { name: /Device & diagnostics/ });
    await expect(diagBtn).toBeVisible();
    await expect(diagBtn).toContainText('1');

    // Revoke broadcast from /admin so subsequent tests stay clean.
    const revokeForm = adminPage.locator('form[action="/admin/broadcast/revoke"]').first();
    await revokeForm.locator('button[type="submit"]').click();
    publishedBroadcast = false;
    await adminPage.goto(`${SERVICE}/status`);
    await expect(adminPage.locator('body')).not.toContainText(title);
  } finally {
    if (publishedBroadcast) {
      const cleanupPage = await adminCtx.newPage().catch(() => null);
      if (cleanupPage) {
        await cleanupPage.goto(`${SERVICE}/admin`).catch(() => {});
        const btn = cleanupPage.locator('form[action="/admin/broadcast/revoke"] button[type="submit"]').first();
        if (await btn.count()) await btn.click().catch(() => {});
      }
    }
    await adminCtx.close();
    await userCtx.close();
    await deletePage(handle);
  }
});

test('Suspended account sees notices, held pages, and submits styled account & page-hold appeals', async ({ browser }) => {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
  try {
    await signInFixture(ctx, SUSPENDED_TOKEN);
    const page = await ctx.newPage();
    await page.goto(`${SERVICE}/dashboard`);
    await expect(page.getByRole('heading', { name: 'Your account is suspended' })).toBeVisible();
    await expect(page.locator('body')).toContainText('Synthetic suspension for E2E verification');
    await expect(page.locator('body')).toContainText('heldaaaaaaaa');

    // Submit account suspension appeal.
    await page.getByRole('link', { name: 'Appeal account suspension' }).click();
    await expect(page).toHaveURL(`${SERVICE}/appeal/account`);
    await page.locator('#appeal-account-reason').fill('Please review this synthetic suspension.');
    await page.getByRole('button', { name: 'Submit appeal' }).click();
    await expect(page.getByRole('heading', { name: 'Appeal received' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Back to dashboard' })).toBeVisible();

    // Submit held-page appeal.
    await page.goto(`${SERVICE}/appeal?tendril=heldaaaaaaaa`);
    await expect(page.getByRole('heading', { name: 'Appeal a hold' })).toBeVisible();
    await expect(page.locator('body')).toContainText('Held sample page');
    await page.locator('#appeal-reason').fill('False positive hold on sample page.');
    await page.getByRole('button', { name: 'Submit appeal' }).click();
    await expect(page.getByRole('heading', { name: 'Appeal received' })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Back to dashboard' })).toBeVisible();
  } finally {
    await ctx.close();
  }
});

test('GDPR account data export and permanent account deletion work cleanly', async ({ browser }) => {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true });
  let releaseDomains = () => {};
  const domainsGate = new Promise<void>(resolve => { releaseDomains = resolve; });
  try {
    await signInFixture(ctx, DELETE_TOKEN);
    await provisionFixtureHome(ctx);
    const exportRes = await ctx.request.get(`${SERVICE}/dashboard/export`);
    expect(exportRes.status()).toBe(200);
    const exported = await exportRes.json() as { account: { email: string } };
    expect(exported.account.email).toBe('delete-me@example.test');

    const page = await ctx.newPage();
    await page.route('**/_tendril/account/domains', async route => {
      await domainsGate;
      await route.continue();
    });
    await page.goto(`${SERVICE}/dashboard`);
    await page.getByRole('tab', { name: 'Account & billing' }).click();
    const details = page.locator('details', { hasText: 'Danger zone' });
    await details.locator('summary').click();
    const confirmation = page.getByLabel('Type DELETE to confirm account deletion');
    await confirmation.fill('DELETE');
    releaseDomains();
    await expect(page.getByText('Custom domains (e.g. app.yourteam.com) are included', { exact: false })).toBeVisible();
    await expect(confirmation).toBeFocused();
    await expect(confirmation).toHaveValue('DELETE');
    await page.getByRole('button', { name: 'Delete account permanently' }).click();
    await expect(page).toHaveURL(`${SERVICE}/`);
    // Session cookie is gone and /dashboard redirects to /auth.
    await page.goto(`${SERVICE}/dashboard`);
    await expect(page).toHaveURL(/\/auth/);
  } finally {
    releaseDomains();
    await ctx.close();
  }
});
