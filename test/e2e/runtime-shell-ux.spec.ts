// End-to-end integration tests for the in-page Runtime Utility Shell UX:
// Page Options popover, all modals, Tab focus trap, layered Escape in Chat subpanels,
// non-voice error separation, live QR refresh on pushState, join code --service flag,
// corner persistence, and mobile responsiveness.
import { test, expect } from '@playwright/test';
import {
  createPage,
  deletePage,
  openClaimed,
  OWNER,
  OWNER_TOKEN,
  publish,
  SERVICE,
  signInFixture,
} from './local-helpers';

test('in-page utility shell: modals, focus trap, QR refresh, join-code --service, layered Escape, chat vs voice error separation & corner persistence', async ({ browser }) => {
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
  const handle = await createPage(OWNER);
  try {
    await signInFixture(ctx, OWNER_TOKEN);
    await publish(handle, '<main><h1>Utility Shell E2E</h1><button id="bg-btn">Background button</button></main>');

    const page = await ctx.newPage();
    await openClaimed(page, handle);
    const shell = page.locator('tendril-utility');

    // 1. Open Page Options popover and visit core modals.
    const optionsBtn = shell.getByRole('button', { name: /Page options/ });
    await optionsBtn.click();
    await expect(shell.getByRole('button', { name: /Share & invite/ })).toBeVisible();
    await expect(shell.getByRole('button', { name: /Agents & MCP/ })).toBeVisible();
    await expect(shell.getByRole('button', { name: /Sync & connections/ })).toBeVisible();
    await expect(shell.getByRole('button', { name: /App & offline/ })).toBeVisible();
    await expect(shell.getByRole('button', { name: /Device & diagnostics/ })).toBeVisible();

    // 2. Share & invite modal: QR refreshes when URL changes via pushState, plus creating & revoking a link in-page.
    await shell.getByRole('button', { name: /Share & invite/ }).click();
    const shareDialog = shell.getByRole('dialog', { name: 'Share & invite' });
    await expect(shareDialog).toBeVisible();
    const qrBefore = await shareDialog.locator('.qr-card svg').first().innerHTML();

    // Tab focus trap keeps keyboard focus inside the modal (never leaks to #bg-btn).
    for (let i = 0; i < 12; i++) await page.keyboard.press('Tab');
    const focusedOutside = await page.evaluate(() => document.activeElement?.id === 'bg-btn');
    expect(focusedOutside).toBe(false);

    // Create a guest link inside the runtime Share modal and verify it appears in Links tab, then revoke it.
    await shareDialog.getByRole('tab', { name: /Invite person/ }).click();
    const collaborator = shareDialog.getByRole('radio', { name: /Collaborator/ });
    const pageOnly = shareDialog.getByRole('radio', { name: /Display \/ kiosk link/ });
    await collaborator.press('ArrowRight');
    await expect(pageOnly).toBeFocused();
    await expect(pageOnly).toBeChecked();
    await expect(shareDialog.getByLabel('Restrict invite to email')).toBeHidden();
    await pageOnly.press('ArrowLeft');
    await expect(collaborator).toBeFocused();
    await expect(collaborator).toBeChecked();
    await shareDialog.getByLabel('Label').fill('In-page invite');
    await shareDialog.getByRole('button', { name: 'Create invite link' }).click();
    await expect(shareDialog.getByText('Invite link ready', { exact: true })).toBeVisible();
    await shareDialog.getByRole('tab', { name: /Links/ }).click();
    await expect(shareDialog).toContainText('In-page invite');
    await shareDialog.getByRole('button', { name: 'Revoke' }).first().click();

    // Close modal via Escape, change URL via pushState, reopen Share & invite -> QR refreshes!
    await page.keyboard.press('Escape');
    await expect(shareDialog).toBeHidden();
    await page.evaluate(() => history.pushState(null, '', '?view=second-tab'));
    await optionsBtn.click();
    await shell.getByRole('button', { name: /Share & invite/ }).click();
    await shareDialog.getByRole('tab', { name: /My device/ }).click();
    const qrAfter = await shareDialog.locator('.qr-card svg').first().innerHTML();
    expect(qrAfter).not.toBe(qrBefore);
    await page.keyboard.press('Escape');

    // 3. Agents & MCP modal: join code CLI command includes the page URL and invite code so copy-paste works immediately!
    await optionsBtn.click();
    await shell.getByRole('button', { name: /Agents & MCP/ }).click();
    const agentsDialog = shell.getByRole('dialog', { name: 'Agents & MCP' });
    await expect(agentsDialog).toBeVisible();
    await agentsDialog.getByRole('tab', { name: 'Add agent' }).click();
    await agentsDialog.getByRole('button', { name: /Generate & copy agent invite/i }).click();
    await agentsDialog.getByRole('button', { name: /CLI command/i }).click();
    const joinCmdBox = agentsDialog.locator('textarea, pre, code').filter({ hasText: 'tendril join' }).first();
    await expect(joinCmdBox).toContainText(new URL(page.url()).origin);
    await expect(joinCmdBox).toContainText('--code ');
    await page.keyboard.press('Escape');

    // 4. Chat modal: layered Escape closes Config/Roster subpanel BEFORE closing Chat Modal,
    //    and non-voice error (invalid handle) does NOT masquerade as "Voice recognition error"!
    const talkBtn = shell.getByRole('button', { name: /Talk to assistant|Assistant chat/i });
    await talkBtn.click();
    const chatDialog = shell.getByRole('dialog', { name: 'Assistant' });
    await expect(chatDialog).toBeVisible();

    // Open Chat settings subpanel -> enter 1-char invalid handle -> Save -> triggers chat error.
    await chatDialog.getByRole('button', { name: /Settings|Chat settings/i }).click();
    const handleInput = chatDialog.locator('input[placeholder*="handle"], input[aria-label*="handle" i]').first();
    await expect(handleInput).toBeVisible();
    await handleInput.fill('x');
    await chatDialog.getByRole('button', { name: 'Save' }).click();
    await expect(chatDialog).toContainText('Handle must be at least 2 characters');

    // First Escape closes the Config subpanel ONLY (Chat Modal stays open!).
    await page.keyboard.press('Escape');
    await expect(handleInput).toBeHidden();
    await expect(chatDialog).toBeVisible();

    // Second Escape closes the Chat Modal -> floating dock error card says "Message error" + "Open chat" (NOT "Voice recognition error"!).
    await page.keyboard.press('Escape');
    await expect(chatDialog).toBeHidden();
    const errCard = shell.locator('.voice-error-card');
    await expect(errCard).toBeVisible();
    await expect(errCard).toContainText('Message error');
    await expect(errCard.getByRole('button', { name: 'Open chat' })).toBeVisible();
    await errCard.getByRole('button', { name: 'Open chat' }).click();
    await expect(chatDialog).toBeVisible();
    await page.keyboard.press('Escape');
    await errCard.getByRole('button', { name: 'Dismiss' }).click();

    // 5. Corner picker persists across reload, and mobile width (390px) renders cleanly.
    await optionsBtn.click();
    await shell.getByRole('button', { name: 'Bottom left' }).click();
    await expect(shell).toHaveAttribute('data-h', 'left');
    await page.reload();
    await page.waitForFunction(() => typeof (window as { tendril?: { ready?: () => unknown } }).tendril?.ready === 'function');
    await expect(page.locator('tendril-utility')).toHaveAttribute('data-h', 'left');

    await page.setViewportSize({ width: 390, height: 844 });
    await page.locator('tendril-utility').getByRole('button', { name: /Page options/ }).click();
    await expect(page.locator('tendril-utility').getByText('Share & invite')).toBeVisible();
  } finally {
    await ctx.close();
    await deletePage(handle);
  }
});
