// DESKTOP_ONBOARD: the first 30 seconds. Ada is alone: the Desktop invites her to a second screen
// with the page's link and QR code. Bob opens the page in his own browser (another device): Ada
// hears that he joined and the invitation goes away. In the Shared Terminal each sees the other's
// pointer, typing and title-bar avatar, all over the window's live group. The tour's terminal step
// runs a real command that Bob sees run.
// Wired into desktop-wm-e2e.test.mjs as checkOnboard(owner, openVisitor, {launch}).
import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { withDialog } from './desktop-windows.mjs';

export async function checkOnboard(a, openVisitor, { launch }) {
  // Alone: the invitation, with this page's link (not a window's, no demo flag) and a QR code
  const alone = a.locator('[data-together="alone"]');
  await expect(alone).toBeVisible({ timeout: 60_000 });
  await expect(alone).toContainText('another browser or a private window');
  await expect(a.locator('#net-pill')).toHaveAttribute('data-state', 'alone');
  await alone.getByRole('button', { name: 'Show QR code and link' }).click();
  const link = await withDialog(async () => a.locator('dialog.invite-dialog[open]'), async dialog => {
    await expect(dialog.locator('#invite-title')).toHaveText('Invite someone to this desktop');
    const link = await dialog.locator('input').inputValue();
    assert.equal(new URL(link).origin, new URL(a.url()).origin);
    assert.doesNotMatch(link, /#\/window\/|[?&]demo=/u);
    await expect(dialog.locator('.invite-qr svg')).toHaveCount(1);
    return link;
  }, dialog => dialog.getByRole('button', { name: 'Done' }).click());

  // Bob arrives from that link on his own device
  const b = await openVisitor(link);
  await a.evaluate(key => window.fixtureAdmit(key), await b.evaluate(() => window.fixtureKey));
  await b.waitForFunction(() => window.fixtureReader());
  await expect(a.locator('.os-join', { hasText: 'joined' })).toBeVisible({ timeout: 45_000 });
  await expect(alone).toBeHidden();
  await expect(a.locator('#net-pill')).not.toHaveAttribute('data-state', 'alone', { timeout: 30_000 });
  const state = await a.locator('#net-pill').getAttribute('data-state');
  assert.ok(['direct', 'mixed', 'relay'].includes(state), state);
  console.log('DESKTOP_ONBOARD network', state, await a.locator('#net-pill').getAttribute('title'));

  // The Shared Terminal, open on both screens
  await launch(a, '#open-local-shell');
  const shell = '.wm-window.shared[data-win-kind="terminal"]';
  await a.locator(shell + ' .xterm:visible').click();
  // A peer opening a window updates Bob's taskbar without pulling him out
  // of the introduction or joining the terminal's viewer group for him.
  await expect(b.locator('#window-tabs .wtab.shared').first()).toBeVisible({ timeout: 45_000 });
  await expect(b.locator('#welcome')).toBeVisible();
  await expect(b.locator('#desktop')).toHaveJSProperty('inert', true);
  await expect(b.locator(shell)).toHaveCount(0);
  await b.getByRole('button', { name: 'Enter desktop', exact: true }).click();
  await expect(b.locator('#welcome')).toBeHidden();
  await expect(b.locator('#desktop')).toHaveJSProperty('inert', false);
  await b.locator(shell).first().waitFor({ timeout: 45_000 });
  await b.locator(shell + ' .wm-titlebar').first().click();
  await b.locator(shell + ' .xterm:visible').click();
  // Avatars: each sees the other in the window's title bar
  await expect(a.locator(shell + ' .wm-viewers .live-avatar')).toHaveCount(1, { timeout: 30_000 });
  await expect(b.locator(shell + ' .wm-viewers .live-avatar')).toHaveCount(1, { timeout: 30_000 });
  // Typing: Bob sees Ada's command line before she presses Enter
  await a.keyboard.type('echo onboard-typing');
  await expect(b.locator(shell + ' .live-typing')).toContainText('is typing: echo onboard-typing', { timeout: 20_000 });
  await a.keyboard.press('Enter');
  await expect(b.locator(shell + ' .live-typing')).toBeHidden({ timeout: 20_000 });
  // Pointer: Ada's cursor, with her name, over Bob's copy of the window
  const box = await a.locator(shell + ' .wm-body').boundingBox();
  for (let i = 0; i < 4; i++) await a.mouse.move(box.x + box.width * (0.3 + i * 0.1), box.y + box.height * 0.5);
  await expect(b.locator(shell + ' .live-cursor')).toHaveCount(1, { timeout: 20_000 });

  // The tour: with Bob here, "Bring a second screen" is already done; the terminal step runs a
  // real command, which Bob sees
  await a.locator('#sb-session').click();
  await a.locator('#people-pop [data-together="tour"]').click();
  const card = a.locator('.tour-card');
  await expect(card).toHaveAttribute('data-step', 'invite');
  await expect(card).toHaveAttribute('data-done', '1', { timeout: 15_000 });
  await card.locator('[data-tour="next"]').click();
  await expect(card).toHaveAttribute('data-step', 'shell');
  await card.locator('[data-tour="act"]').click();
  await expect(card).toHaveAttribute('data-done', '1', { timeout: 45_000 });
  await b.locator(shell + ' .cterm-screen', { hasText: /hello from / }).first().waitFor({ state: 'attached', timeout: 45_000 });
  await card.locator('[data-tour="end"]').click();
  await expect(card).toBeHidden();
  return b;
}
