// Home's vault in real browsers (docs/MEMBERSHIP.md, "Home's vault"): one device starts it, a second one lists itself, both show the same
// code, and the first lets the second hold the vault and takes that back.
import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { SERVICE } from './local-helpers';

const shots = process.env.VAULT_SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const shoot = async (page: Page, name: string) => { if (shots) await page.screenshot({ path: join(shots, `${name}.png`), fullPage: true }); };
const contexts: BrowserContext[] = [];
test.afterEach(async () => { for (const context of contexts.splice(0)) await context.close().catch(() => undefined); });

/** A device of the same person, with Home's tab for the vault open. */
async function device(browser: Browser, email: string, width: number): Promise<Page> {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width, height: 900 } });
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`${SERVICE}/home`);
  await page.getByLabel('Local dev email (no password)').fill(email);
  await page.getByRole('button', { name: 'Continue locally' }).click();
  const automatic = page.getByRole('button', { name: 'Automatic' }), tab = page.getByRole('tab', { name: 'Facets & Sign-in' });
  await expect(automatic.or(tab).first()).toBeVisible({ timeout: 60_000 });
  if (await automatic.isVisible()) await automatic.click();
  await openTab(page);
  return page;
}
async function openTab(page: Page): Promise<void> {
  await page.getByRole('tab', { name: 'Facets & Sign-in' }).click({ timeout: 60_000 });
  await expect(page.getByText('Vault', { exact: true })).toBeVisible({ timeout: 60_000 });
}
/** Comes back to the tab until `seen` holds: what another device wrote arrives with a sync. */
const comesTo = (page: Page, seen: () => Promise<void>) => expect(async () => {
  await page.getByRole('tab', { name: 'Pages' }).click();
  await openTab(page);
  await seen();
}).toPass({ timeout: 60_000 });

test('a second device gets the vault once both show the same code, and loses it again', async ({ browser }) => {
  test.setTimeout(240_000);
  const email = `vault-${process.pid}@example.test`;
  const laptop = await device(browser, email, 1280);
  await expect(laptop.getByText('No vault yet')).toBeVisible();
  const right = Math.max(...await laptop.locator('.home-tab:visible').evaluateAll(tabs => tabs.map(tab => tab.getBoundingClientRect().right)));
  expect(right).toBeLessThanOrEqual((await laptop.locator('.home-nav-end').boundingBox())!.x); // no tab under what stands beside them
  await laptop.getByPlaceholder('Membership Roll log ID').fill('ab'.repeat(32));
  await laptop.getByPlaceholder('Membership Roll signing key').fill('cd'.repeat(1952));
  await laptop.getByPlaceholder('Seat #').fill('3');
  await laptop.getByPlaceholder('Optional handle (without @)').fill('ada');
  await shoot(laptop, 'laptop-1-no-vault');
  await laptop.getByRole('button', { name: 'Initialize Vault' }).click();
  await expect(laptop.getByText('Holds the vault', { exact: true }).first()).toBeVisible({ timeout: 30_000 });
  await expect(laptop.getByText('Seat #3 · @ada')).toBeVisible();
  await expect(laptop.getByRole('button', { name: 'Take vault away' })).toHaveCount(0); // the only holder

  const phone = await device(browser, email, 390);
  await expect(phone.getByText('Daily device', { exact: true }).first()).toBeVisible({ timeout: 30_000 });
  await expect(phone.getByRole('button', { name: 'Initialize Vault' })).toHaveCount(0);
  await phone.getByLabel('Name of this device').fill('Phone');
  await phone.getByRole('button', { name: 'List this device' }).click();
  await expect(phone.getByRole('button', { name: 'List this device' })).toHaveCount(0, { timeout: 30_000 });
  // It has only signed in, and says so until a device its person already uses confirms it
  const unconfirmed = phone.getByText('Confirm this device on another one');
  await expect(unconfirmed).toBeVisible({ timeout: 30_000 });
  await expect(async () => {
    await laptop.evaluate(() => { location.hash = ''; location.hash = '#/system/devices'; });
    await laptop.locator('[data-action="confirm-own"]').last().click({ timeout: 3_000 });
  }).toPass({ timeout: 45_000 });
  await expect(unconfirmed).toHaveCount(0, { timeout: 45_000 });
  await laptop.keyboard.press('Escape');
  await shoot(phone, 'phone-1-listed');
  const shown = /Code of this device: ((?:[0-9a-f]{4} ){4}[0-9a-f]{4})/u.exec(await phone.locator('body').innerText())?.[1];
  expect(shown).toBeTruthy();
  const fits = async () => expect(await phone.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(391);
  await fits();

  await comesTo(laptop, async () => { await expect(laptop.getByRole('button', { name: 'Let it hold the vault' })).toBeVisible({ timeout: 2_000 }); });
  await laptop.getByRole('button', { name: 'Let it hold the vault' }).click();
  await expect(laptop.getByText(`Is “Code of this device” there ${shown}?`)).toBeVisible();
  await shoot(laptop, 'laptop-2-compare');
  await laptop.getByRole('button', { name: 'Same code, give it the vault' }).click();
  await expect(laptop.getByText('“Phone” holds the vault too.')).toBeVisible({ timeout: 30_000 });
  await shoot(laptop, 'laptop-3-two-holders');
  await comesTo(phone, async () => { await expect(phone.getByText('Seat #3 · @ada')).toBeVisible({ timeout: 2_000 }); });
  await expect(phone.getByText('Holds the vault', { exact: true }).first()).toBeVisible();
  await shoot(phone, 'phone-2-holds');
  await fits();

  await laptop.locator('button[data-action="take-vault"]').last().click();
  await laptop.getByRole('button', { name: 'Take vault away' }).last().click();
  await expect(laptop.getByText('no longer holds the vault.').first()).toBeVisible({ timeout: 30_000 });
  await comesTo(laptop, async () => { await expect(laptop.locator('button[data-action="take-vault"]')).toHaveCount(0, { timeout: 2_000 }); });
});
