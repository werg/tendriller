// A new device gets into a private page, reads it and writes on it while every other device and the
// agent program are off: each way in, in real browsers against the real service. What it writes is
// then read by another device that comes alone. (The service's side of each way, with its refusals,
// is server/test/alone.public.test.ts.)
import { test as base, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { createAgentWorkspace, type AgentWorkspace } from './agent-workspace';
import { LOCAL_WORKER_PORT } from '../../scripts/e2e-network.mjs';
import { localCertificatePin } from '../../scripts/first-app-fixture.mjs';
import { claim, GUEST2_TOKEN, joinWithInvite, localPageUrl, SERVICE, signInFixture } from './local-helpers';

// TENDRILLER_BROWSER=firefox|webkit runs the same cases there. The fake devices, host rules and
// certificate pin of the configuration are Chromium's; the others resolve *.localhost themselves.
const ENGINE = (process.env.TENDRILLER_BROWSER ?? 'chromium') as 'chromium' | 'firefox' | 'webkit';
const test = base.extend({
  browserName: [ENGINE, { scope: 'worker' }],
  permissions: ENGINE === 'chromium' ? ['camera', 'microphone', 'geolocation'] : [],
  launchOptions: [async ({ launchOptions }, use) => {
    if (ENGINE !== 'chromium') {
      await use(ENGINE === 'firefox' ? { firefoxUserPrefs: { 'network.dns.forceResolve': '127.0.0.1', 'network.dns.disableIPv6': false } } : {});
      return;
    }
    const certificatePin = await localCertificatePin(LOCAL_WORKER_PORT);
    await use({ ...launchOptions, args: [...(launchOptions.args ?? []), `--ignore-certificate-errors-spki-list=${certificatePin}`] });
  }, { scope: 'worker' }],
});

/** Every device open at the moment; each is a browser profile of its own. */
const devices = new Set<BrowserContext>();
async function device(browser: Browser): Promise<BrowserContext> {
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1100, height: 900 } });
  devices.add(context);
  return context;
}
const switchOff = async (context: BrowserContext) => { devices.delete(context); await context.close(); };
test.afterEach(async () => { for (const context of [...devices]) await switchOff(context); });

const ready = (page: Page) => expect(page.locator('#connection-status')).toHaveAttribute('data-ready', 'author', { timeout: 90_000 });
const shows = async (page: Page, texts: readonly string[]) => { for (const text of texts) await expect(page.locator('#notes')).toContainText(text, { timeout: 60_000 }); };
async function write(page: Page, text: string) {
  await page.getByLabel('New note').fill(text);
  await page.getByRole('button', { name: 'Save note', exact: true }).click();
  await shows(page, [text]);
  // Taken by the service: the device may go now
  const sent = page.getByRole('button', { name: 'Sync status: Up to date' });
  await expect(sent).toBeVisible({ timeout: 30_000 });
  await page.waitForTimeout(500);
  await expect(sent).toBeVisible({ timeout: 30_000 });
}
/** Open the page's address on this device and sign in as `email`. */
async function signIn(context: BrowserContext, url: string, email: string): Promise<Page> {
  const page = await context.newPage();
  await page.goto(url);
  await page.getByLabel('Local dev email (no password)').fill(email);
  await page.getByRole('button', { name: 'Continue locally' }).click();
  return page;
}

/**
 * A private page made by the owner's agent and opened once by the owner (`choose` answers how their
 * devices unlock). `before` runs on the owner's device; then it and the agent program are off.
 */
async function pageThenNobody(browser: Browser, name: string, ids: string[], ws: AgentWorkspace, email: string, choose: (page: Page) => Promise<void>, before: (page: Page, url: string) => Promise<void> = async () => {}) {
  await ws.tendril('workspace', 'init', '--service', SERVICE, '--owner', email, '--handle', `alone-${name}`);
  const created = await ws.tendril('page', 'new', 'notes', '--template', 'notes', '--handle', `keeper-${name}`);
  const id: string = created.id ?? created.page?.id;
  ids.push(id);
  const url = await ws.patchPageUrl(id);
  const agent = ws.startAgent();
  await ws.waitFor(event => event.page === id && event.canAuthor === true, 'the page is ready', 90_000);
  const first = await device(browser), page = await signIn(first, url, email);
  await choose(page);
  await ready(page);
  await write(page, 'from the first device');
  await before(page, url);
  await agent.stop();
  await switchOff(first);
  expect(devices.size, 'nobody else is there').toBe(0);
  return { id, url };
}
const automatic = (page: Page) => page.getByRole('button', { name: 'Automatic' }).click();

/** One way in: the workspace, its pages and their removal. */
const wayIn = (title: string, name: string, run: (browser: Browser, ws: AgentWorkspace, ids: string[], email: string) => Promise<void>) =>
  test(title, async ({ browser }) => {
    test.setTimeout(420_000);
    const ws = await createAgentWorkspace(`e2e-alone-${name}-`), ids: string[] = [];
    try { await run(browser, ws, ids, `alone-${name}@example.test`); } finally { await ws.cleanup(ids); }
  });

wayIn('alone on a private page: a new device of the owner’s own account', 'own-account', async (browser, ws, ids, email) => {
  const { url } = await pageThenNobody(browser, 'own-account', ids, ws, email, automatic);
  const second = await device(browser), page = await signIn(second, url, email);
  await ready(page);
  await shows(page, ['from the first device']);
  await write(page, 'from the second device');
  await switchOff(second);
  const third = await device(browser);
  await shows(await signIn(third, url, email), ['from the first device', 'from the second device']);
});

wayIn('alone on a private page: somebody with a one-time invite link that lets them write', 'invite-link', async (browser, ws, ids, email) => {
  let link = '';
  const { id, url } = await pageThenNobody(browser, 'invite-link', ids, ws, email, automatic, async () => {
    link = (await ws.tendril('page', 'invite', 'notes', '--open', '--role', 'writer')).link;
  });
  const guest = await device(browser);
  await signInFixture(guest, GUEST2_TOKEN);
  // What /invite/<page>/<invite> does (the fixture's addresses need their port, so the redirect is followed here)
  const [, , , inviteId] = new URL(link).pathname.split('/'), fragment = new URL(link).hash.slice(1);
  const redeemed = await guest.request.post(`${SERVICE}/api/invites/redeem`, { headers: { Origin: SERVICE, 'Content-Type': 'application/json' }, data: { tendril: id, invite: inviteId, fragment } });
  expect(redeemed.status(), await redeemed.text()).toBe(200);
  const session = await guest.request.get(localPageUrl({ page_url: (await redeemed.json()).url }), { maxRedirects: 0 });
  expect(session.status()).toBe(303);
  const page = await guest.newPage();
  await page.goto(`${localPageUrl({ page_url: session.headers().location })}#${fragment}`);
  await joinWithInvite(page);
  await ready(page);
  await shows(page, ['from the first device']);
  await write(page, 'from the invited guest');
  await switchOff(guest);
  const owner = await device(browser);
  await shows(await signIn(owner, url, email), ['from the first device', 'from the invited guest']);
});

wayIn('alone on a private page: through Home with the recovery code, when only the owner holds the key', 'through-home', async (browser, ws, ids, email) => {
  let code = '';
  const { url } = await pageThenNobody(browser, 'through-home', ids, ws, email, async page => {
    await page.getByRole('button', { name: 'Only I hold the key' }).click();
    await page.getByRole('button', { name: 'Use a recovery code' }).click();
    code = await page.getByLabel('Home recovery code').inputValue();
    await page.getByRole('button', { name: 'I saved my code' }).click();
  }, async (page, address) => {
    // Home opens the page from now on, and the service keeps no key to it
    const at = async (path: string) => (await page.request.get(new URL(`_tendril/log/${path}`, address).href)).json();
    await expect.poll(async () => (await at('home-seal')).seal?.keyring ?? null, { timeout: 60_000 }).not.toBeNull();
    await expect.poll(async () => (await at('central-access')).state, { timeout: 30_000 }).toBe('off');
    await page.getByRole('button', { name: 'More' }).click();
    await page.getByRole('menuitem', { name: /Devices/ }).click();
    await expect(page.getByText('Opens this page on your new devices')).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText('Central access (host)')).toHaveCount(0, { timeout: 30_000 });
  });
  const throughHome = async (context: BrowserContext) => {
    const page = await signIn(context, url, email);
    const open = page.getByRole('button', { name: 'Open via Home' }), main = page.getByRole('button', { name: 'Open with Home' });
    await expect(open.or(main).first()).toBeVisible({ timeout: 90_000 });
    if (!await open.isVisible()) await main.click();
    await expect(open).toBeVisible({ timeout: 30_000 });
    const [home] = await Promise.all([page.waitForEvent('popup'), open.click()]);
    const recover = home.getByRole('dialog', { name: 'Recover Home' });
    await recover.getByLabel('Home recovery code').fill(code, { timeout: 90_000 });
    await recover.getByRole('button', { name: 'Use my saved code' }).click();
    await ready(page);
    return page;
  };
  const second = await device(browser), page = await throughHome(second);
  await shows(page, ['from the first device']);
  await write(page, 'from the second device');
  await switchOff(second);
  await shows(await throughHome(await device(browser)), ['from the first device', 'from the second device']);
});

/** In the open devices view: switch approval on, keeping the page's recovery code first. Returns the code. */
async function askForApproval(page: Page): Promise<string> {
  const approval = page.getByLabel(/Require approval for each new device/).filter({ visible: true });
  await approval.scrollIntoViewIfNeeded();
  await approval.click();
  const kept = page.getByRole('button', { name: 'I kept it: switch on approval' }).filter({ visible: true });
  const code = await page.getByLabel('Recovery code for this page').filter({ visible: true }).inputValue();
  expect(code).toMatch(/^(?:[0-9a-f]{8}-){7}[0-9a-f]{8}$/);
  await expect(page.getByText('nobody gets back in without the recovery code, not even we').filter({ visible: true })).toBeVisible();
  await expect(page.getByText(/Whoever has it (?:is an owner of the page|can open them too)/u).filter({ visible: true })).toBeVisible();
  await kept.click();
  await expect(kept).toHaveCount(0, { timeout: 60_000 });
  await expect(approval).toBeChecked();
  return code;
}
/** On the device a code just let in, the view comes forward by itself and asks for the next code. */
async function keepNextCode(page: Page, used: string): Promise<string> {
  await expect(page.getByText('The recovery code of this page has been used.').filter({ visible: true })).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: 'Make a new recovery code' }).filter({ visible: true }).click();
  const next = await page.getByLabel('Recovery code for this page').filter({ visible: true }).inputValue();
  expect(next).not.toBe(used);
  await page.getByRole('button', { name: 'I kept it', exact: true }).filter({ visible: true }).click();
  await expect(page.getByText('The recovery code of this page has been used.')).toHaveCount(0, { timeout: 60_000 });
  return next;
}

wayIn('alone on a private page that asks for approval: the owner’s recovery code, once each', 'approval-code', async (browser, ws, ids, email) => {
  let code = '';
  const { url } = await pageThenNobody(browser, 'approval-code', ids, ws, email, automatic, async page => {
    await page.getByRole('button', { name: 'More' }).click();
    await page.getByRole('menuitem', { name: /Devices/ }).click();
    code = await askForApproval(page);
  });
  const waiting = async (context: BrowserContext) => {
    const page = await signIn(context, url, email);
    await expect(page.getByText('No approved device at hand?')).toBeVisible({ timeout: 90_000 });
    return page;
  };
  const withCode = async (page: Page, value: string) => {
    await page.getByLabel('Recovery code for this page').filter({ visible: true }).fill(value);
    await page.getByRole('button', { name: 'Open with the recovery code' }).click();
  };
  const second = await device(browser), page = await waiting(second);
  await withCode(page, 'f'.repeat(64));
  await expect(page.getByText('This code does not open this page.')).toBeVisible({ timeout: 60_000 });
  await withCode(page, code);
  await ready(page);
  await shows(page, ['from the first device']);
  const next = await keepNextCode(page, code);
  await page.keyboard.press('Escape');
  await write(page, 'from the second device');
  await switchOff(second);
  const third = await waiting(await device(browser));
  await withCode(third, code);
  await expect(third.getByText('This code does not open this page.')).toBeVisible({ timeout: 60_000 });
  await withCode(third, next);
  await ready(third);
  await shows(third, ['from the first device', 'from the second device']);
});

const openHome = (context: BrowserContext, email: string) => signIn(context, `${SERVICE}/home`, email);
/** A new device that opens Home with a recovery code. */
async function recoverHome(browser: Browser, email: string, value: string) {
  const context = await device(browser), page = await openHome(context, email);
  await page.getByRole('button', { name: 'Recover Home' }).filter({ visible: true }).last().click({ timeout: 90_000 });
  const dialog = page.getByRole('dialog', { name: 'Recover Home' });
  await dialog.getByLabel('Home recovery code').fill(value);
  await dialog.getByRole('button', { name: 'Use my saved code' }).click();
  return { context, page, dialog };
}

wayIn('alone with the only device left: the lost one goes with its recovery code, and the next code opens Home', 'lost-code', async (browser, _ws, _ids, email) => {
  const first = await device(browser), lost = await openHome(first, email);
  await lost.getByRole('button', { name: 'Only I hold the key' }).click();
  await lost.getByRole('button', { name: 'Use a recovery code' }).click({ timeout: 60_000 });
  const old = await lost.getByLabel('Home recovery code').inputValue();
  await lost.getByRole('button', { name: 'I saved my code' }).click();
  await expect(lost.getByRole('heading', { name: 'My Home', exact: true }).first()).toBeVisible({ timeout: 60_000 });
  await switchOff(first);

  const { context, page, dialog } = await recoverHome(browser, email, old);
  await expect(dialog).toHaveCount(0, { timeout: 90_000 });
  const remove = page.locator('[data-action="lost-remove"]').filter({ visible: true });
  if (!await remove.waitFor({ timeout: 15_000 }).then(() => true, () => false)) {
    await page.getByRole('tab', { name: 'Device access' }).click();
    await page.getByRole('button', { name: 'Manage devices & passkeys' }).click();
  }
  await remove.click();
  await expect(page.getByText('Could somebody else have this device, or your code?')).toBeVisible();
  await expect(page.getByText('your recovery code stops working at once')).toBeVisible();
  await expect(page.getByText('This will be your only device.')).toBeVisible();
  await page.getByRole('button', { name: 'Yes, stop the code' }).click();
  // The dialog for the next code comes by itself; closed, Home says what is at stake until there is one
  const byCode = page.getByRole('button', { name: 'Use a recovery code' });
  await expect(byCode).toBeVisible({ timeout: 90_000 });
  await page.keyboard.press('Escape');
  await expect(byCode).toHaveCount(0);
  await page.keyboard.press('Escape');
  const warning = page.getByText('If you lose this device, you lose your pages');
  await expect(warning).toBeVisible({ timeout: 60_000 });
  await page.getByRole('button', { name: 'Make a recovery code', exact: true }).click();
  await byCode.click({ timeout: 60_000 });
  const next = await page.getByLabel('Home recovery code').inputValue();
  expect(next).not.toBe(old);
  await page.getByRole('button', { name: 'I saved my code' }).click();
  await expect(warning).toHaveCount(0, { timeout: 90_000 });
  await switchOff(context);
  expect(devices.size, 'nobody else is there').toBe(0);

  const stale = await recoverHome(browser, email, old);
  await expect(stale.dialog.getByRole('status')).not.toBeEmpty({ timeout: 60_000 });
  await expect(stale.dialog).toBeVisible();
  await switchOff(stale.context);
  const back = await recoverHome(browser, email, next);
  await expect(back.dialog).toHaveCount(0, { timeout: 90_000 });
  await expect(back.page.getByRole('heading', { name: 'My Home', exact: true }).first()).toBeVisible({ timeout: 60_000 });
});

wayIn('alone on a Home that asks for approval: the owner’s recovery code, once each', 'approval-home', async (browser, _ws, _ids, email) => {
  const devicesView = async (page: Page) => {
    if (!await page.getByText('Require approval for each new device').filter({ visible: true }).count()) {
      await page.getByRole('tab', { name: 'Device access' }).click();
      await page.getByRole('button', { name: 'Manage devices & passkeys' }).click();
    }
    await expect(page.getByText('Require approval for each new device').filter({ visible: true })).toBeVisible({ timeout: 60_000 });
  };
  const first = await device(browser), page = await openHome(first, email);
  await page.getByRole('button', { name: 'Only I hold the key' }).click();
  await page.getByRole('button', { name: 'Use a recovery code' }).click({ timeout: 60_000 });
  const old = await page.getByLabel('Home recovery code').inputValue();
  await page.getByRole('button', { name: 'I saved my code' }).click();
  await expect(page.getByRole('heading', { name: 'My Home', exact: true }).first()).toBeVisible({ timeout: 60_000 });
  await devicesView(page);
  const code = await askForApproval(page);
  await switchOff(first);
  expect(devices.size, 'nobody else is there').toBe(0);

  const recover = (value: string) => recoverHome(browser, email, value);
  const stale = await recover(old);
  await expect(stale.dialog.getByRole('status')).not.toBeEmpty({ timeout: 60_000 });
  await expect(stale.dialog).toBeVisible();
  await switchOff(stale.context);
  const second = await recover(code);
  await expect(second.dialog).toHaveCount(0, { timeout: 90_000 });
  const next = await keepNextCode(second.page, code);
  await switchOff(second.context);
  const third = await recover(next);
  await expect(third.dialog).toHaveCount(0, { timeout: 90_000 });
  await expect(third.page.getByRole('heading', { name: 'My Home', exact: true }).first()).toBeVisible({ timeout: 60_000 });
});

wayIn('alone on a private page: somebody who signs in through a link with the role it gives', 'sign-in-link', async (browser, ws, ids, email) => {
  let link = '';
  const { url } = await pageThenNobody(browser, 'sign-in-link', ids, ws, email, automatic, async (page, address) => {
    // While a page follows its owner's Home, Home's list says who has a role; signing in alone gives one once it doesn't
    const home = await page.context().newPage();
    await home.goto(`${SERVICE}/home`);
    await expect(home.getByRole('heading', { name: 'My Home', exact: true }).first()).toBeVisible({ timeout: 60_000 });
    await home.evaluate(() => { location.hash = '#/system/access'; });
    await home.locator(`details[data-page="${ids.at(-1)}"] > summary`).click({ timeout: 60_000 });
    await home.locator('[data-action="page-follow-off"]').click({ timeout: 60_000 });
    await expect(home.locator('[data-action="page-follow-on"]')).toBeVisible({ timeout: 60_000 });
    await home.close();
    const made = await page.request.post(new URL('_tendril/links', address).href, { headers: { Origin: new URL(address).origin, 'Content-Type': 'application/json' }, data: { role: 'guest', label: 'Friends' } });
    expect(made.status(), await made.text()).toBe(201);
    link = localPageUrl({ page_url: (await made.json()).url });
  });
  const friend = await device(browser);
  await signInFixture(friend, GUEST2_TOKEN);
  await claim(friend, { page_url: link });
  const page = await friend.newPage();
  await page.goto(link);
  await ready(page);
  await shows(page, ['from the first device']);
  await write(page, 'from the friend');
  await switchOff(friend);
  const owner = await device(browser);
  await shows(await signIn(owner, url, email), ['from the first device', 'from the friend']);
});
