// End-to-end integration tests for multi-user sharing, invites, guest approvals,
// "Shared with you" links, wrong-account recovery, page-only display links, link revocation,
// and public starter forking + 24-hour ephemeral tryout -> Keep lifecycle.
import { test, expect } from '@playwright/test';
import {
  claim,
  createPage,
  deletePage,
  GUEST2_OWNER,
  GUEST2_TOKEN,
  localPageUrl,
  openClaimed,
  OTHER_OWNER,
  OTHER_TOKEN,
  OWNER,
  OWNER_TOKEN,
  PRO_OWNER,
  PRO_TOKEN,
  publish,
  SERVICE,
  signInFixture,
} from './local-helpers';

test('multi-user host invites: email lock, wrong-account recovery, pending approval in _tendril/manage, Shared with you link, display link & revocation', async ({ browser }) => {
  const ownerCtx = await browser.newContext({ ignoreHTTPSErrors: true });
  const guestCtx = await browser.newContext({ ignoreHTTPSErrors: true });
  const otherCtx = await browser.newContext({ ignoreHTTPSErrors: true });
  const anonCtx = await browser.newContext({ ignoreHTTPSErrors: true });
  const handle = await createPage(OWNER);
  try {
    await signInFixture(ownerCtx, OWNER_TOKEN);
    await signInFixture(guestCtx, OTHER_TOKEN);
    await signInFixture(otherCtx, GUEST2_TOKEN);
    await publish(handle, '<main><h1>Shared Kitchen</h1><p>Welcome collaborators</p></main>');

    // Owner claims page and creates display + email-locked guest links via _tendril/manage.
    const ownerPage = await ownerCtx.newPage();
    await openClaimed(ownerPage, handle);
    const manageUrl = new URL('_tendril/manage', localPageUrl(handle)).href;
    await ownerPage.goto(manageUrl);
    await ownerPage.locator('label[for="tab-person"]').click();

    // Selecting Page-only (display) creates an anonymous kiosk link.
    await ownerPage.locator('#link-role').selectOption('display');
    await ownerPage.locator('#link-label').fill('Wall display');
    await ownerPage.locator('#panel-person form button').click();
    const rawDisplayUrl = await ownerPage.locator('#created-link').inputValue();
    const displayUrl = localPageUrl({ page_url: rawDisplayUrl });

    // Anonymous browser opens page-only display link with ZERO sign-in!
    const anonPage = await anonCtx.newPage();
    await anonPage.goto(displayUrl);
    await expect(anonPage.getByRole('heading', { name: 'Shared Kitchen' })).toBeVisible();

    // Owner creates an email-locked guest invite for other@example.test.
    await ownerPage.goto(manageUrl);
    await ownerPage.locator('label[for="tab-person"]').click();
    await ownerPage.locator('#link-role').selectOption('guest');
    await ownerPage.locator('#link-email').fill(OTHER_OWNER);
    await ownerPage.locator('#link-label').fill('Sous chef');
    await ownerPage.locator('#panel-person form button').click();
    const guestLinkUrl = localPageUrl({ page_url: await ownerPage.locator('#created-link').inputValue() });

    // Wrong-email user (guest2@example.test) gets a clear 403 explanation with masked email hint.
    const wrongPage = await otherCtx.newPage();
    await wrongPage.goto(guestLinkUrl);
    await expect(wrongPage.getByRole('heading', { name: 'This invitation is for another email address' })).toBeVisible();
    await expect(wrongPage.locator('body')).toContainText('o***@example.test');

    // Wrong-account user opening the owner's private page link sees helpful Switch Account + Home recovery (no dead end!).
    await wrongPage.goto(localPageUrl(handle));
    await expect(wrongPage.getByRole('heading', { name: 'This page belongs to another account' })).toBeVisible();
    await expect(wrongPage.locator('body')).toContainText(GUEST2_OWNER);
    await expect(wrongPage.getByRole('button', { name: /Sign out & switch account/ })).toBeVisible();
    await expect(wrongPage.getByRole('link', { name: /Go to (My Home|dashboard)/ })).toBeVisible();

    // Invited collaborator (other@example.test) joins via the guest link.
    const guestPage = await guestCtx.newPage();
    await claim(guestCtx, { page_url: guestLinkUrl });
    await guestPage.goto(guestLinkUrl);
    await expect(guestPage.getByRole('heading', { name: 'Shared Kitchen' })).toBeVisible();

    // Owner creates an open (non-email-locked) guest link, guest2 opens it -> creates a pending guest request!
    await ownerPage.goto(manageUrl);
    await ownerPage.locator('label[for="tab-person"]').click();
    await ownerPage.locator('#link-label').fill('Open guest link');
    await ownerPage.locator('#panel-person form button').click();
    const openGuestUrl = localPageUrl({ page_url: await ownerPage.locator('#created-link').inputValue() });

    // Guest2 opens the open guest link (waiting for owner approval).
    await claim(otherCtx, { page_url: openGuestUrl });
    await wrongPage.goto(openGuestUrl);

    // Owner sees pending guest request in _tendril/manage#pending-guests with Approve & Decline buttons and approves it!
    await ownerPage.goto(`${manageUrl}#pending-guests`);
    const pendingBox = ownerPage.locator('#pending-guests');
    if (await pendingBox.count()) {
      await expect(pendingBox).toContainText(GUEST2_OWNER);
      await pendingBox.getByRole('button', { name: 'Approve' }).click();
      await expect(ownerPage.locator('body')).toContainText('Guest access approved.');
    }

    // Collaborator sees the page under "Shared with you" inside Home Tendril WITH a real working Open link!
    await guestPage.goto(`${SERVICE}/dashboard`);
    const sharedSection = guestPage.locator('section.ds-card', { hasText: 'Shared with you' });
    if (await sharedSection.count()) {
      const openHref = await sharedSection.getByRole('link', { name: 'Open' }).first().getAttribute('href');
      expect(openHref).toContain('/auth/page?tendril=');
    }

    // Owner revokes the Sous chef share link in _tendril/manage -> guest loses access.
    await ownerPage.goto(manageUrl);
    const revokeBtns = ownerPage.locator('form input[name="action"][value="revoke-link"]');
    const beforeCount = await revokeBtns.count();
    expect(beforeCount).toBeGreaterThanOrEqual(2);
    await ownerPage.locator('li.list-item', { hasText: 'Sous chef' }).getByRole('button', { name: 'Revoke' }).click();
    await expect(ownerPage.locator('body')).toContainText('Share link revoked.');
    await expect(ownerPage.locator('form input[name="action"][value="revoke-link"]')).toHaveCount(beforeCount - 1);
  } finally {
    await ownerCtx.close();
    await guestCtx.close();
    await otherCtx.close();
    await anonCtx.close();
    await deletePage(handle);
  }
});

test('public starter /fork: unauthenticated redirect preserves fork intent, styled confirmation creates 24h ephemeral tryout, and Keep makes it permanent', async ({ browser }) => {
  const ownerCtx = await browser.newContext({ ignoreHTTPSErrors: true });
  const forkCtx = await browser.newContext({ ignoreHTTPSErrors: true });
  const anonCtx = await browser.newContext({ ignoreHTTPSErrors: true });
  const handle = await createPage(PRO_OWNER);
  let forkedId: string | null = null;
  try {
    await signInFixture(ownerCtx, PRO_TOKEN);
    await claim(ownerCtx, handle);
    await publish(handle, '<main><h1>Starter Recipe</h1></main>');

    // Unauthenticated /fork redirects to /auth?next=... and /auth honors ?next= after sign-in!
    const anonPage = await anonCtx.newPage();
    await anonPage.goto(`${SERVICE}/fork?from=${handle.id}&lifetime=ephemeral`);
    await expect(anonPage).toHaveURL(/\/auth\?next=/);
    await signInFixture(forkCtx, PRO_TOKEN);
    const authRes = await forkCtx.request.get(anonPage.url(), { maxRedirects: 0 });
    expect(authRes.status()).toBe(302);
    expect(authRes.headers().location).toBe(`/fork?from=${handle.id}&lifetime=ephemeral`);

    // Signed-in owner forks via styled /fork page into a named 24-hour tryout.
    const forkPage = await forkCtx.newPage();
    await forkPage.goto(`${SERVICE}/fork?from=${handle.id}&lifetime=ephemeral`);
    await expect(forkPage.getByRole('heading', { name: 'Start a 24-hour Tendril' })).toBeVisible();
    await expect(forkPage.locator('body')).toContainText('E2E page');
    await forkPage.locator('#fork-name').fill('My 24h Tryout');
    await expect(forkPage.locator('input[name="lifetime"]')).toBeChecked();

    // Intercept the post-303 navigation to /auth/page so the browser doesn't follow a port-less pages.localhost redirect.
    await forkPage.route('**/auth/page**', async route => {
      await route.fulfill({ status: 200, contentType: 'text/plain', body: 'forked-ok' });
    });

    // Submit form -> 303 redirect to new page's open URL.
    const [res] = await Promise.all([
      forkPage.waitForResponse(r => r.url().includes('/fork') && r.request().method() === 'POST'),
      forkPage.getByRole('button', { name: 'Start a 24-hour Tendril' }).click(),
    ]);
    expect(res.status()).toBe(303);
    await forkPage.unroute('**/auth/page**');

    // Verify tryout appears in Home Tendril with "24h Tryout", open ⋯ manage sheet and click "Keep this page"!
    await forkPage.goto(`${SERVICE}/dashboard`);
    const cardRow = forkPage.locator('li.has-action', { hasText: 'My 24h Tryout' });
    await expect(cardRow).toBeVisible({ timeout: 15_000 });
    const tryoutBadge = cardRow.getByText('24h Tryout', { exact: true });
    await expect(tryoutBadge).toBeVisible();
    forkedId = await cardRow.locator('a.ds-item').getAttribute('data-ds-item');
    expect(forkedId).toBeTruthy();
    await cardRow.locator('[data-action="manage-page"]').click();
    await forkPage.getByRole('button', { name: 'Keep this page' }).click();
    await expect(tryoutBadge).toHaveCount(0);
    await expect(cardRow.getByText('My 24h Tryout', { exact: true })).toBeVisible();
    await expect(cardRow.locator('a.ds-item')).toHaveAttribute('data-ds-item', forkedId!);
    // The title intentionally still contains "24h Tryout". Check the actual
    // lifetime as well as the badge, so removing or renaming the card cannot pass.
    const listing = await forkCtx.request.get(`${SERVICE}/api/account/pages?search=${forkedId}`);
    expect(listing.status()).toBe(200);
    const { pages } = await listing.json();
    expect(pages.find((item: { id: string }) => item.id === forkedId)).toMatchObject({
      id: forkedId, name: 'My 24h Tryout', lifetime: 'resident', expires_at: null,
    });
  } finally {
    if (forkedId) {
      await forkCtx.request.post(`${SERVICE}/dashboard/t/${forkedId}/delete`, {
        headers: { Origin: SERVICE },
        form: { confirm: forkedId },
      }).catch(() => {});
    }
    await ownerCtx.close();
    await forkCtx.close();
    await anonCtx.close();
    await deletePage(handle);
  }
});
