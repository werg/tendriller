// A Home that approves every device, in real browsers: its owner adds a second device, comes back
// with the recovery code alone, and does both again where two people have to confirm.
import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { SERVICE } from './local-helpers';

const shots = process.env.APPROVAL_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const shoot = async (page: Page, name: string) => { if (shots) await page.screenshot({ path: join(shots, `${name}.png`), fullPage: true }); };
const contexts: BrowserContext[] = [];
test.afterEach(async () => { for (const context of contexts.splice(0)) await context.close().catch(() => undefined); });

async function device(browser: Browser, width = 1280): Promise<Page> {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width, height: 844 } });
  contexts.push(context);
  return context.newPage();
}
async function signIn(page: Page, email: string, url = `${SERVICE}/home`): Promise<void> {
  await page.goto(url);
  await page.getByLabel('Local dev email (no password)').fill(email);
  await page.getByRole('button', { name: 'Continue locally' }).click();
}
/** A new account chooses to keep its recovery code itself. */
async function chooseCode(page: Page): Promise<void> {
  await page.getByRole('button', { name: 'Only I hold the key' }).click({ timeout: 40_000 });
  const card = page.locator('main.home-first-run');
  await card.getByRole('button', { name: 'Use a recovery code' }).click({ timeout: 40_000 });
  await card.getByRole('button', { name: 'I saved my code' }).click();
}
async function newHome(page: Page, email: string): Promise<void> {
  await signIn(page, email);
  await chooseCode(page);
  await expect(page.getByRole('heading', { name: 'My Home', exact: true }).first()).toBeVisible({ timeout: 45_000 });
}
/** Approval switched on without a new code took the first one back, and Home says so: its owner makes the next one there. */
async function nextCode(page: Page): Promise<string> {
  await openDevices(page);
  const ended = sheet(page).locator('[data-kind="recovery-code-ended"]');
  await expect(ended).toContainText('Your recovery code no longer works', { timeout: 30_000 });
  await ended.getByRole('button', { name: 'Make a new recovery code' }).click();
  const dialog = page.locator('dialog.home-access-setup');
  await dialog.getByRole('button', { name: 'Use a recovery code' }).click({ timeout: 30_000 });
  const code = await dialog.getByLabel('Home recovery code').inputValue();
  await shoot(page, `next-code-${page.viewportSize()!.width}`);
  await dialog.getByRole('button', { name: 'I saved my code' }).click();
  await expect(dialog).toHaveCount(0, { timeout: 45_000 });
  return code;
}
const sheet = (page: Page) => page.locator('dialog[open]').filter({ has: page.locator('#public-key') });
async function openDevices(page: Page): Promise<void> {
  // It opens by itself when a device asks, and closes once that is settled
  await expect(async () => {
    if (!await sheet(page).isVisible()) await page.evaluate(() => { if (location.hash === '#/system/devices') location.hash = ''; location.hash = '#/system/devices'; });
    await expect(sheet(page)).toBeVisible({ timeout: 2_000 });
  }).toPass({ timeout: 45_000 });
}
/** Switches approval on: with the code Home hands out first, or without one. Answers the code that lets its owner back in. */
async function approveEveryDevice(page: Page, first: 'with a code' | 'without a code'): Promise<string> {
  await openDevices(page);
  const mode = page.getByRole('switch', { name: 'Require approval for each new device' });
  await mode.click();
  const code = await sheet(page).getByLabel('Recovery code for this page').filter({ visible: true }).inputValue({ timeout: 30_000 });
  if (first === 'with a code') await sheet(page).getByRole('button', { name: 'I kept it: switch on approval' }).click();
  else {
    await sheet(page).getByRole('button', { name: 'Go on without a code' }).click();
    await sheet(page).locator('[data-action="confirm-no-code"]').click();
  }
  await expect(page.getByText('New devices will need approval')).toBeVisible({ timeout: 30_000 });
  await expect(mode).toBeChecked();
  return first === 'with a code' ? code : nextCode(page);
}
const waitingTitle = (page: Page) => page.getByText(/^(?:Waiting for approval|Confirm this .*|You confirmed this device)$/u).first();
/** The device waits; answers the fingerprint it shows. */
async function waits(page: Page): Promise<string> {
  await expect(waitingTitle(page)).toBeVisible({ timeout: 60_000 });
  await openDevices(page);
  const banner = sheet(page).locator('.admission-banner');
  await expect(banner).toContainText('Device fingerprint: ', { timeout: 30_000 });
  return /Device fingerprint: ([^.]+)\./u.exec(await banner.innerText())![1];
}
const isIn = async (page: Page) => {
  await expect(waitingTitle(page)).toHaveCount(0, { timeout: 60_000 });
  await expect(async () => { // The sheet that asked closes by itself once the device is in
    await openDevices(page);
    await expect(sheet(page).locator('.admission-members .you')).toBeVisible({ timeout: 3_000 });
  }).toPass({ timeout: 45_000 });
  await expect(page.getByText(/^(?:Admitted\. Waiting for|Waiting for access to)/u)).toHaveCount(0, { timeout: 60_000 }); // The page's keys have come too
  await expect(page.getByText('Your pages have not heard of the latest change')).toHaveCount(0, { timeout: 30_000 });
};
/** Confirms the one waiting device after comparing the fingerprint it shows. */
async function confirm(page: Page, shown: string, name: 'Approve this device' | 'Confirm this device' = 'Confirm this device'): Promise<void> {
  await openDevices(page);
  const row = sheet(page).locator('.admission-pending li').filter({ hasText: shown });
  await expect(row).toBeVisible({ timeout: 30_000 });
  await shoot(page, `confirm-${shown.slice(0, 4)}-${name.split(' ')[0].toLowerCase()}`);
  await row.getByRole('button', { name }).click();
}
async function useCode(page: Page, code: string): Promise<void> {
  await openDevices(page);
  await sheet(page).getByRole('button', { name: 'Recover Home' }).click();
  const dialog = page.getByRole('dialog').filter({ has: page.getByLabel('Home recovery code', { exact: true }) }).last();
  // The dialog opens the field by itself once it knows which ways there are
  await dialog.getByLabel('Home recovery code', { exact: true }).fill(code, { timeout: 30_000 });
  await shoot(page, `code-${code.slice(0, 4)}`);
  await dialog.getByRole('button', { name: 'Use my saved code' }).click();
}

test('a sole owner approves a second device, and comes back with the recovery code while no device is open', async ({ browser }) => {
  test.setTimeout(300_000);
  const email = 'approve-alone@example.test', laptop = await device(browser), phone = await device(browser, 390);
  await newHome(laptop, email);
  const code = await approveEveryDevice(laptop, 'without a code');
  await signIn(phone, email);
  const shown = await waits(phone);
  await shoot(phone, 'alone-waiting');
  await confirm(laptop, shown, 'Approve this device');
  await isIn(phone);
  await shoot(phone, 'alone-in');
  await laptop.context().close();
  await phone.context().close();

  const tablet = await device(browser, 820);
  await signIn(tablet, email);
  await waits(tablet);
  await useCode(tablet, code);
  await isIn(tablet);
  await expect(tablet.getByRole('heading', { name: 'My Home', exact: true }).first()).toBeVisible({ timeout: 45_000 });
  await expect(tablet.getByRole('heading', { name: 'Recover Home', exact: true })).toHaveCount(0, { timeout: 45_000 }); // The dialog ends by itself
  await shoot(tablet, 'alone-back');
});

test('where two people confirm, a second device and a return with the recovery code each take both', async ({ browser }) => {
  test.setTimeout(420_000);
  const mine = 'approve-both@example.test', theirs = 'approve-other@example.test';
  const laptop = await device(browser), other = await device(browser), phone = await device(browser, 390);
  await newHome(laptop, mine);
  await openDevices(laptop);
  await sheet(laptop).getByPlaceholder('friend@example.com').fill(theirs);
  await sheet(laptop).getByRole('radiogroup', { name: 'Invite role' }).getByText('Administrator', { exact: true }).click();
  await sheet(laptop).getByRole('button', { name: 'Create invite' }).click();
  await signIn(other, theirs, await sheet(laptop).getByLabel('Invite link').inputValue({ timeout: 30_000 }));
  await chooseCode(other);
  await other.locator('.admission-banner').getByRole('button', { name: 'Join this page' }).click({ timeout: 60_000 });
  await isIn(other);
  const code = await approveEveryDevice(laptop, 'with a code');
  await laptop.evaluate(() => { location.hash = '#/system/governance'; });
  const panel = laptop.locator('[data-panel="governance"]');
  await panel.getByText('Require approval from several managers').click({ timeout: 30_000 });
  await panel.getByRole('button', { name: 'Require these approvals' }).click();
  await expect(panel.getByRole('status')).toContainText('2 of 2 approvers', { timeout: 30_000 });
  await shoot(laptop, 'both-quorum');

  await signIn(phone, mine);
  const shown = await waits(phone);
  await shoot(phone, 'both-waiting');
  await confirm(laptop, shown);
  await expect(phone.getByText('You confirmed this device. One more approver').first()).toBeVisible({ timeout: 30_000 });
  await openDevices(laptop);
  const once = sheet(laptop).locator('.admission-pending li').filter({ hasText: shown });
  await expect(once).toContainText('You confirmed. One more approver', { timeout: 30_000 });
  await expect(once.getByRole('button', { name: 'Confirm this device' })).toHaveCount(0);
  await confirm(other, shown);
  await isIn(phone);
  await laptop.context().close();
  await phone.context().close();

  const tablet = await device(browser, 820);
  await signIn(tablet, mine);
  const back = await waits(tablet);
  await useCode(tablet, code);
  await shoot(tablet, 'both-code-used');
  await confirm(other, back);
  await isIn(tablet);
  await expect(tablet.getByRole('heading', { name: 'Recover Home', exact: true })).toHaveCount(0, { timeout: 45_000 });
  await shoot(tablet, 'both-back');
});
