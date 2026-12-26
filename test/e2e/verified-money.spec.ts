// A verified page with money of its own (docs/VERIFIED_PAGES.md): its owner begins a currency, people say which passkey is theirs, and
// one pays another. Each payment is signed in the service's approval window and never by the page.
import { test, expect, chromium, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { createAgentWorkspace, type AgentWorkspace } from './agent-workspace';
import { LOCAL_WORKER_HOST_RULES, LOCAL_WORKER_PORT } from '../../scripts/e2e-network.mjs';
import { localCertificatePin } from '../../scripts/first-app-fixture.mjs';
import { SERVICE } from './local-helpers';

test.use({ launchOptions: {}, permissions: [] });
const NAME = `money-${process.pid}`, OWNER = `${NAME}@example.test`, FRIEND = `friend-${NAME}@example.test`, THIRD = `third-${NAME}@example.test`;
let ws: AgentWorkspace, url: string, invited: string, id: string, browser: Browser;
const signIn = async (page: Page, email: string) => {
  await page.getByLabel('Local dev email (no password)').fill(email);
  await page.getByRole('button', { name: 'Continue locally' }).click();
};

test.beforeAll(async () => {
  test.setTimeout(240_000);
  ws = await createAgentWorkspace('e2e-verified-');
  await ws.tendril('workspace', 'init', '--service', SERVICE, '--owner', OWNER, '--handle', NAME);
  const created = await ws.tendril('page', 'new', 'money', '--template', 'verified-money', '--param', 'title=Points', '--param', 'currency=points', '--handle', `keeper-${process.pid}`);
  id = created.id ?? created.page?.id;
  await ws.tendril('page', 'publish', 'money', '--init');
  url = await ws.patchPageUrl(id);
  ws.startAgent();
  await ws.waitFor(event => event.page === id && event.canAuthor === true, 'the page is ready', 90_000);
  invited = (await ws.tendril('page', 'invite', 'money', '--email', FRIEND, '--role', 'writer')).link;
  browser = await chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    args: [`--host-resolver-rules=${LOCAL_WORKER_HOST_RULES}`, `--ignore-certificate-errors-spki-list=${await localCertificatePin(LOCAL_WORKER_PORT)}`] });
});
test.afterAll(async () => { await browser?.close(); await ws?.cleanup([id].filter(Boolean)); });

/** Somebody with a passkey. A test's passkey goes with its window, so the window stays and is asked again. */
async function person(email: string, name: string) {
  const context: BrowserContext = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1000, height: 900 } }), said: string[] = [];
  await context.addInitScript({ content: "window.close = () => {}; { const open = window.open.bind(window); window.open = (url, _, how) => open(url, 'approval', how); }" });
  const page = await context.newPage();
  let popup: Page | null = null;
  page.on('console', message => said.push(message.text())); page.on('pageerror', error => said.push(error.stack ?? error.message));
  const button = (words: string | RegExp) => page.getByRole('button', { name: words, exact: typeof words === 'string' });
  const press = async (words: string | RegExp) => { await expect(button(words)).toBeEnabled({ timeout: 60_000 }); await page.waitForTimeout(260); await button(words).click(); };
  /** What the approval window shows once `ask` was pressed, and then its answer. */
  const approve = async (ask: () => Promise<unknown>, yes: RegExp) => {
    let window = popup;
    if (window) await Promise.all([window.waitForEvent('load'), ask()]);
    else {
      [window] = await Promise.all([context.waitForEvent('page'), ask()]);
      const cdp = await context.newCDPSession(window);
      await cdp.send('WebAuthn.enable');
      await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, hasPrf: true, isUserVerified: true, automaticPresenceSimulation: true } });
      popup = window;
    }
    expect(new URL(window.url()).origin).toBe(new URL(SERVICE).origin);
    await expect(window.getByRole('button', { name: yes })).toBeEnabled({ timeout: 30_000 });
    const shown = await window.locator('body').innerText();
    await window.waitForTimeout(700);
    await window.getByRole('button', { name: yes }).click();
    return shown;
  };
  const open = async (link = url) => {
    await page.goto(link);
    await signIn(page, email);
    const automatic = button('Automatic'), use = button('Use my passkey');
    await expect(automatic.or(use)).toBeVisible({ timeout: 90_000 }).catch(async error => { throw new Error(`${error.message}\nThe page said: ${said.join('\n')}\nIt shows: ${await page.locator('body').innerText()}`); });
    if (await automatic.isVisible()) { await automatic.click(); await page.waitForURL(on => on.origin === new URL(url).origin, { timeout: 60_000 }); }
    await expect(use).toBeVisible({ timeout: 90_000 });
    await approve(() => use.click(), /make a passkey/iu);
  };
  const joins = async () => {
    await page.getByLabel('Your name').fill(name);
    await press('Go on');
    await expect(page.getByText('They see you as')).toBeVisible();
    await press('Let them');
    await expect(page.getByLabel('Your name')).toHaveCount(0, { timeout: 60_000 });
  };
  return { page, said, press, approve, open, joins };
}

test('the owner begins a currency, and people pay one another by passkey', async () => {
  test.setTimeout(420_000);
  const ada = await person(OWNER, 'Ada'), bea = await person(FRIEND, 'Bea');
  await ada.open();
  await expect(ada.page.getByText('This page has no points yet')).toBeVisible({ timeout: 90_000 }).catch(async error => { throw new Error(`${error.message}\nThe page said: ${ada.said.join('\n')}\nIt shows: ${await ada.page.locator('body').innerText()}`); });
  await ada.page.getByLabel('How much').fill('1000');
  await ada.press('Go on');
  await expect(ada.page.getByText('1000.00 points')).toBeVisible();
  await ada.press('Begin');
  await ada.joins();
  await expect(ada.page.getByText('1000.00 points').first()).toBeVisible({ timeout: 60_000 });

  await bea.open(invited);
  await bea.joins();

  await ada.press('Bea');
  await ada.page.getByLabel('Amount').fill('12.5');
  const shown = await ada.approve(() => ada.press('Pay 12.50 points to Bea (directory)'), /^Pay/u);
  expect(shown).toContain('Pay 12.5 “points” [1]?');
  await expect(ada.page.getByText('Done', { exact: true })).toBeVisible({ timeout: 60_000 });
  await expect(bea.page.getByText('12.50 points').first()).toBeVisible({ timeout: 60_000 });

  // Up to a daily limit, this device pays without the passkey
  await ada.press('OK');
  await ada.press('Set a daily limit');
  await ada.page.getByLabel('A day').fill('20');
  await ada.page.getByLabel('Put in').fill('50');
  await ada.press('Go on');
  await expect(ada.page.getByText('This device can pay each day')).toBeVisible();
  await ada.approve(() => ada.press('Allow it'), /^(Sign|Allow)/u);
  await expect(ada.page.getByText('Done', { exact: true })).toBeVisible({ timeout: 60_000 }).catch(async error => { throw new Error(`${error.message}\nThe page said: ${ada.said.join('\n')}\nIt shows: ${await ada.page.locator('body').innerText()}`); });
  await ada.press('OK');
  await expect(ada.page.getByText('Without your passkey: 50.00 points')).toBeVisible({ timeout: 60_000 });
  await expect(ada.page.getByText('20.00 points left today', { exact: false })).toBeVisible();
  await ada.press('Bea');
  await ada.page.getByLabel('Amount').fill('5');
  await expect(ada.page.getByText('This goes out at once.')).toBeVisible();
  await ada.press('Pay 5.00 points to Bea (directory)');
  await ada.press('OK');
  await expect(ada.page.getByText('Without your passkey: 45.00 points')).toBeVisible({ timeout: 60_000 });
  await expect(ada.page.getByText('15.00 points left today', { exact: false })).toBeVisible();
  await expect(bea.page.getByText('17.50 points').first()).toBeVisible({ timeout: 60_000 });

  // Whoever is removed is out at once
  await expect(ada.page.getByText('Who is here')).toBeVisible();
  await ada.press('Remove');
  await expect(ada.page.getByText('Their devices are out at once')).toBeVisible();
  await ada.press('Remove them');
  await expect(ada.page.getByRole('button', { name: 'Remove', exact: true })).toHaveCount(0, { timeout: 60_000 });

  // The page's owner makes a link, and whoever has it joins
  await ada.press('Invite');
  await expect(ada.page.getByText('Whoever has the link, and only the first who does')).toBeVisible();
  await ada.press('Make the link');
  const link = ada.page.getByLabel('Invitation link');
  await expect(link).toHaveValue(/#/u, { timeout: 60_000 });
  const cyd = await person(THIRD, 'Cyd');
  await cyd.open(await link.inputValue());
  await cyd.joins();

  // and says what they may do
  const may = ada.page.getByRole('combobox', { name: 'What Cyd may do' });
  await expect(may).toHaveText('Can edit', { timeout: 60_000 });
  await may.click();
  await ada.page.getByRole('option', { name: 'Can read' }).click();
  await expect(ada.page.getByText('Change what somebody may do here')).toBeVisible();
  await ada.press('Change it');
  await expect(may).toHaveText('Can read', { timeout: 60_000 });

  // A new version waits until the owner has seen its number and lets it in. (The same app in other bytes is another version)
  // To have one of its own, the page first gets its own copy of the template's files.
  await ws.tendril('page', 'eject', 'money');
  const file = join(ws.app, 'pages/money/verified/app.release');
  await writeFile(file, gzipSync(gunzipSync(await readFile(file)), { level: 1 }));
  const handed = await ws.tendril('page', 'publish', 'money', '--hand-in');
  expect(handed.handedIn).toBe(true);
  await expect(ada.page.getByText('A new version of this page waits for you')).toBeVisible({ timeout: 60_000 });
  await ada.press('See what it is');
  await expect(ada.page.getByText(handed.number, { exact: true })).toBeVisible();
  await ada.press('Let it in');
  await expect(ada.page.getByText('A new version of this page waits for you')).toHaveCount(0, { timeout: 90_000 });
  expect((await ws.tendril('page', 'publish', 'money', '--hand-in')).handedIn).toBe(false); // it runs that one now

  // It is on the log, and the page knows the passkey again
  await ada.page.reload();
  await expect(ada.page.getByText('937.50 points').first()).toBeVisible({ timeout: 90_000 });
});
