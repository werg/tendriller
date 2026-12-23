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
/** A new account's Home with a saved recovery code; answers the code. */
async function newHome(page: Page, email: string): Promise<string> {
  await signIn(page, email);
  await page.getByRole('button', { name: 'Only I hold the key' }).click();
  const card = page.locator('main.home-first-run');
  await card.getByRole('button', { name: 'Use a recovery code' }).click({ timeout: 40_000 });
  const code = await card.getByLabel('Home recovery code').inputValue();
  await card.getByRole('button', { name: 'I saved my code' }).click();
  await expect(page.getByRole('heading', { name: 'My Home', exact: true }).first()).toBeVisible({ timeout: 45_000 });
  return code;
}
const call = (page: Page, name: string, ...args: unknown[]) => page.evaluate(([n, a]) =>
  (globalThis as any).tendril.session.extensions.call(n, a), [name, args] as const);
async function openDevices(page: Page): Promise<void> {
  if (await page.locator('dialog[open] #home-devices, dialog[open] .admission-members').first().isVisible()) return;
  await page.evaluate(() => { location.hash = '#/system/devices'; });
  await expect(page.locator('dialog[open] .admission-members')).toBeVisible({ timeout: 30_000 });
}
async function approveEveryDevice(page: Page): Promise<void> {
  await openDevices(page);
  await page.locator('dialog[open] input[id$="-paranoid"]').check();
  await expect.poll(async () => ((await call(page, 'admission.state')) as { paranoid: boolean }).paranoid, { timeout: 30_000 }).toBe(true);
}
const fingerprint = async (page: Page) => String(((await call(page, 'admission.state')) as { fingerprint: string }).fingerprint);
const phase = async (page: Page) => page.evaluate(async () => (await (globalThis as any).tendril?.session?.extensions.call('admission.state', []))?.phase ?? null).catch(() => null);
const isIn = (page: Page) => expect.poll(() => phase(page), { timeout: 60_000 }).toBe('admitted');
const waits = (page: Page) => expect.poll(() => phase(page), { timeout: 60_000 }).toBe('waiting-approval');
/** Confirms the one waiting device after comparing the fingerprint it shows. */
async function confirm(page: Page, shown: string, name: 'Approve this device' | 'Confirm this device' = 'Confirm this device'): Promise<void> {
  await openDevices(page);
  const row = page.locator('dialog[open] .admission-pending li').filter({ hasText: shown });
  await expect(row).toBeVisible({ timeout: 30_000 });
  await shoot(page, `confirm-${shown.slice(0, 4)}-${name.split(' ')[0].toLowerCase()}`);
  await row.getByRole('button', { name }).click();
}
async function useCode(page: Page, code: string): Promise<void> {
  await openDevices(page);
  await page.locator('dialog[open]').getByRole('button', { name: 'Recover Home' }).click();
  const dialog = page.getByRole('dialog').filter({ has: page.getByLabel('Home recovery code', { exact: true }) }).last();
  if (!await dialog.getByLabel('Home recovery code', { exact: true }).isVisible()) await dialog.getByText('Recovery code', { exact: true }).click();
  await dialog.getByLabel('Home recovery code', { exact: true }).fill(code);
  await shoot(page, `code-${code.slice(0, 4)}`);
  await dialog.getByRole('button', { name: 'Use my saved code' }).click();
}

test('a sole owner approves a second device, and comes back with the recovery code while no device is open', async ({ browser }) => {
  test.setTimeout(300_000);
  const email = 'approve-alone@example.test', laptop = await device(browser), phone = await device(browser, 390);
  const code = await newHome(laptop, email);
  await approveEveryDevice(laptop);
  await signIn(phone, email);
  await waits(phone);
  await shoot(phone, 'alone-waiting');
  await confirm(laptop, await fingerprint(phone), 'Approve this device');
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
  await shoot(tablet, 'alone-back');
});

test('where two people confirm, a second device and a return with the recovery code each take both', async ({ browser }) => {
  test.setTimeout(420_000);
  const mine = 'approve-both@example.test', theirs = 'approve-other@example.test';
  const laptop = await device(browser), other = await device(browser), phone = await device(browser, 390);
  const code = await newHome(laptop, mine);
  const invite = await call(laptop, 'admission.invite', { role: 'admin', binding: { kind: 'open' } }) as { link?: string; fragment: string };
  await signIn(other, theirs, invite.link ?? `${laptop.url().split('#')[0]}#${invite.fragment}`);
  const join = other.locator('.admission-banner').getByRole('button', { name: 'Join this page' });
  await expect.poll(async () => await phase(other) === 'admitted' || await join.isVisible(), { timeout: 60_000 }).toBe(true);
  if (await join.isVisible()) await join.click();
  await isIn(other);
  await approveEveryDevice(laptop);
  await laptop.evaluate(() => { location.hash = '#/system/governance'; });
  const panel = laptop.locator('[data-panel="governance"]');
  await panel.getByText('Require approval from several managers').click({ timeout: 30_000 });
  await panel.getByRole('button', { name: 'Require these approvals' }).click();
  await expect(panel.getByRole('status')).toContainText('2 of 2 approvers', { timeout: 30_000 });
  await shoot(laptop, 'both-quorum');

  await signIn(phone, mine);
  await waits(phone);
  await shoot(phone, 'both-waiting');
  const shown = await fingerprint(phone);
  await confirm(laptop, shown);
  await expect(laptop.locator('dialog[open] .admission-pending li').filter({ hasText: shown })).toContainText('You confirmed', { timeout: 30_000 });
  expect(await phase(phone)).toBe('waiting-approval');
  await confirm(other, shown);
  await isIn(phone);
  await laptop.context().close();
  await phone.context().close();

  const tablet = await device(browser, 820);
  await signIn(tablet, mine);
  await waits(tablet);
  await useCode(tablet, code);
  await shoot(tablet, 'both-code-used');
  await confirm(other, await fingerprint(tablet));
  await isIn(tablet);
  await shoot(tablet, 'both-back');
});
