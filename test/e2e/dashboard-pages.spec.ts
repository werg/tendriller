// Owner Home Tendril page list at scale (issue #168): active pages as 1-click cards, archived
// pages in a collapsible section, and Usage & Quotas meters at desktop and phone widths.
import { test, expect, type Locator } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { createAgentWorkspace } from './agent-workspace';
import { join } from 'node:path';
import { claim, createPage, localPageUrl, provisionFixtureHome, publish, deletePage, SERVICE, DASHBOARD_OWNER, DASHBOARD_TOKEN, type Handle } from './local-helpers';

const shots = process.env.DASHBOARD_SHOTS ?? join(process.cwd(), 'test-results', 'dashboard-pages');
const ownerCookie = { name: '__Host-tendriller', value: DASHBOARD_TOKEN, domain: 'service.localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' as const };
const SEEDED = 45;

test('the owner Home Tendril shows active cards, archived pages, and usage meters at desktop and phone widths', async ({ browser }) => {
  mkdirSync(shots, { recursive: true });
  const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1280, height: 900 } });
  await context.addCookies([ownerCookie]);
  const pages: Handle[] = [];
  try {
    for (let i = 0; i < 2; i++) { const handle = await createPage(DASHBOARD_OWNER); await claim(context, handle); pages.push(handle); }
    const page = await context.newPage();
    const active = (await (await page.request.get(`${SERVICE}/api/account/pages?state=active&limit=1`)).json() as { total: number }).total;
    expect(active).toBeGreaterThanOrEqual(2);

    await provisionFixtureHome(context);
    await page.goto(`${SERVICE}/dashboard`);
    await expect(page.getByRole('tab', { name: 'Pages' })).toBeVisible({ timeout: 20_000 });
    await expect(page.locator('a.ds-item').first()).toBeVisible({ timeout: 15_000 });

    // Archived pages wait in a collapsed disclosure section.
    const archived = page.locator('section.home-archived-disclosure');
    const archivedToggle = archived.locator('button.home-archived-toggle');
    await expect(archived).toBeVisible();
    await expect(archived).toHaveAttribute('data-open', 'false');
    await expect(archivedToggle).toContainText('Archived pages');
    await expect(archivedToggle).toContainText(String(SEEDED));
    await archivedToggle.click();
    await expect(archived).toHaveAttribute('data-open', 'true');
    await expect(archived).toContainText('Session 07 notes');
    await expect(archived).toContainText('Host copy deleted');
    await page.screenshot({ path: join(shots, 'dashboard-desktop.png'), fullPage: true });

    // Usage & Quotas meters live in Account & billing.
    await page.getByRole('tab', { name: 'Account & billing' }).click();
    await expect(page.locator('body')).toContainText('Usage & Quotas');
    await expect(page.locator('body')).toContainText('Active pages');
    await expect(page.locator('body')).toContainText('Storage');

    // Phone width: zero horizontal overflow.
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole('tab', { name: 'Pages' }).click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1)).toBe(true);
    await page.screenshot({ path: join(shots, 'dashboard-390.png'), fullPage: true });
  } finally {
    for (const handle of pages) await deletePage(handle).catch(() => undefined);
    await context.close();
  }
});

async function saveRecoveryCode(dialog: Locator) {
  await dialog.getByRole('button', {name:'Use a recovery code'}).click();
  expect(await dialog.getByLabel('Home recovery code').inputValue()).toMatch(/^(?:[0-9a-f]{8}-){7}[0-9a-f]{8}$/);
  await dialog.getByRole('button', {name:'Copy code'}).click();
  await expect(dialog.getByRole('button', {name:'Copied'})).toBeVisible();
  await dialog.getByRole('button', {name:'I saved my code'}).click();
}

for (const choice of ['home', 'home-without-setup-cookie', 'separate', 'passkey', 'code'] as const) {
  test(`new account returns to its agent's Tendril after choosing ${choice} access`, async ({page}) => {
    test.setTimeout(120_000);
    const email = `first-${choice}@example.test`;
    const target = await createPage(email);
    try {
      if (choice === 'passkey') {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send('WebAuthn.enable');
        await cdp.send('WebAuthn.addVirtualAuthenticator', {options:{
          protocol:'ctap2',transport:'internal',hasResidentKey:true,hasUserVerification:true,isUserVerified:true,hasPrf:true,automaticPresenceSimulation:true,
        }});
      }
      await publish(target, '<h1>My requested Tendril</h1>');
      await page.setViewportSize({width:choice === 'home' ? 390 : 1280, height:844});
      const entry = localPageUrl(target);
      await page.goto(entry);
      await page.getByLabel('Local dev email (no password)').fill(email);
      await page.getByRole('button', {name:'Continue locally'}).click();
      await expect(page.getByRole('heading', {name:'Opening E2E page'})).toBeVisible();
      await expect(page.getByRole('button', {name:'Automatic'})).toBeVisible();
      await expect(page.getByRole('button', {name:'Only I hold the key'})).toBeVisible();
      const dashboardRequests: string[] = [];
      page.on('request', request => {
        const {pathname} = new URL(request.url());
        if (pathname.endsWith('/account/overview') || pathname.endsWith('/dashboard.mjs')) dashboardRequests.push(pathname);
      });
      let saveStart = 0;
      if (choice !== 'separate') {
        const setupStart = Date.now();
        if (choice === 'passkey') {
          await page.getByRole('button', {name:'Only I hold the key'}).click();
          const broker = page.frameLocator('main.home-first-run iframe').locator('#passkey');
          await broker.click({timeout:45_000});
          await expect(broker).toHaveText('Create a passkey');
          await broker.click();
          expect(dashboardRequests).toEqual([]);
        } else if (choice === 'code') {
          await page.getByRole('button', {name:'Only I hold the key'}).click();
          const card = page.locator('main.home-first-run');
          await expect(card.getByRole('button', {name:'Use a recovery code'})).toBeVisible({timeout:45_000});
          expect(dashboardRequests).toEqual([]);
          await expect(page.getByRole('dialog')).toHaveCount(0);
          await expect(page.getByLabel('Home recovery code')).toHaveCount(0);
          await saveRecoveryCode(card);
        } else {
          if (choice === 'home-without-setup-cookie') {
            await page.getByRole('button', {name:'Only I hold the key'}).click();
            const card = page.locator('main.home-first-run');
            await expect(card.getByRole('button', {name:'Other options'})).toBeVisible({timeout:45_000});
            const setupCookie = /^(__Host-home-setup-|home_setup_local_)/;
            expect((await page.context().cookies(SERVICE)).some(cookie => setupCookie.test(cookie.name))).toBe(true);
            await page.context().clearCookies({name:setupCookie});
            await card.getByRole('button', {name:'Other options'}).click();
            saveStart = Date.now();
            await card.getByRole('button', {name:'Automatic'}).click();
          } else {
            saveStart = Date.now();
            await page.getByRole('button', {name:'Automatic'}).click();
          }
          console.info('Home choice to recovery options (ms)', choice, Date.now() - setupStart);
        }
      } else {
        await page.goto(entry);
        await page.locator('details.access-more > summary').click();
        await page.getByRole('button', {name:'Manage each page separately'}).click();
      }
      await expect(page.getByRole('heading', {name:'My requested Tendril'})).toBeVisible({timeout:45_000});
      expect(dashboardRequests).toEqual([]);
      if (saveStart) console.info('Confirm recovery to requested page (ms)', choice, Date.now() - saveStart);
      expect(new URL(page.url()).hostname).toBe(new URL(target.page_url).hostname);
      const info = await (await page.request.get(`${SERVICE}/dashboard/home`)).json();
      expect(Boolean(info.home.account)).toBe(choice !== 'separate');
    } finally { await deletePage(target); }
  });
}

test('automatic signup reaches a usable Personal Home without a second open', async ({page}) => {
  test.setTimeout(90_000);
  await page.goto(`${SERVICE}/home`);
  await page.getByLabel('Local dev email (no password)').fill('website-home-auto@example.test');
  await page.getByRole('button', {name:'Continue locally'}).click();
  const assets: string[] = [];
  await page.evaluate(() => {
    document.addEventListener('submit', () => {
      requestAnimationFrame(() => {
        if (document.querySelector<HTMLElement>('.access-start button')?.offsetWidth) console.info('account-actions-visible');
      });
    }, {once:true});
  });
  const firstAction = page.waitForEvent('console', {
    predicate: message => message.text() === 'account-actions-visible', timeout:10_000,
  });
  const calls: string[] = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (path.includes('/_publications/')) assets.push(path);
    if (path.includes('/_tendril/log/')) calls.push(path.split('/').at(-1)!);
  });
  const start = Date.now();
  await Promise.all([firstAction.then(() => console.info('Automatic choice to account action (ms)', Date.now() - start)),
    page.getByRole('button', {name:'Automatic'}).click()]);
  await expect(page.locator('.home-recent').getByRole('button', {name:'Copy starter prompt', exact:true})).toBeVisible({timeout:30_000});
  console.info('Automatic choice to Home-origin action (ms)', Date.now() - start);
  await expect(page.getByRole('tab', {name:/Pages/})).toBeVisible({timeout:45_000});
  await expect(page.getByText(/Loading pages/i)).toHaveCount(0, {timeout:15_000});
  await expect(page.getByText('Could not start your Home')).toHaveCount(0);
  await expect(page.getByRole('button', {name:'Build or link', exact:true})).toBeEnabled();
  console.info('Automatic choice to Home directory (ms)', Date.now() - start);
  expect(calls.filter(method => method === 'info')).toHaveLength(0);
  expect(calls.filter(method => method === 'openLog')).toHaveLength(1);
  expect(calls.filter(method => method === 'boot')).toHaveLength(1);
  expect(assets.findIndex(path => path.endsWith('/worker.mjs'))).toBeLessThan(assets.findIndex(path => path.endsWith('/dashboard.mjs')));
  const configs = assets.filter(path => path.endsWith('/configuration.json'));
  expect(configs).toHaveLength(1);
  expect(configs[0]).toMatch(/\/_publications\/[^/]+\/configuration\.json$/);
  expect(assets.filter(path => path.endsWith('/worker.mjs'))).toEqual([configs[0].replace('configuration.json', 'worker.mjs')]);
  // One shared lazy verifier serves both the window and Worker bundles.
  expect(assets.some(path => path.includes('/finality-verifiers-wasm.generated-'))).toBe(true);
  expect(assets.some(path => /\/(?:page-replay|attest-quorum)-wasm-/.test(path))).toBe(false);
  const backup = await page.request.get(new URL('_tendril/account/recovery-backup', page.url()).href);
  expect((await backup.json()).hosted).toBe(true);
});

test('website signup opens Home after private recovery setup and remembers the choice', async ({page}) => {
  test.setTimeout(90_000);
  await page.goto(`${SERVICE}/home`);
  await page.getByLabel('Local dev email (no password)').fill('website-home@example.test');
  await page.getByRole('button', {name:'Continue locally'}).click();
  await page.getByRole('button', {name:'Only I hold the key'}).click();
  const card = page.locator('main.home-first-run');
  await expect(card.getByRole('button', {name:'Use a recovery code'})).toBeVisible({timeout:40_000});
  await saveRecoveryCode(card);
  await expect(page.getByRole('heading', {name:'My Home',exact:true}).first()).toBeVisible({timeout:45_000});
  await expect.poll(async () => {
    const endpoint = new URL('_tendril/account/overview', page.url());
    const res = await page.request.get(endpoint.href);
    return res.ok() ? (await res.json()).account?.accessMode : null;
  }, {timeout:25_000}).toBe('unified');
  await page.goto(`${SERVICE}/dashboard`);
  await expect(page.getByRole('tab', {name:/Pages/})).toBeVisible();
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const methods = await (await page.request.get(new URL('_tendril/account/recovery-backup', page.url()).href)).json();
  expect(methods.hosted).toBe(false);
  expect(methods.passkey).toBe(false);
});

test('the requested private Tendril links itself to Home at first setup; a new device opens it through central access, or with Home once that is off, while nothing else runs', async ({page, browser}) => {
  test.setTimeout(420_000);
  const ws = await createAgentWorkspace('e2e-home-arrival-');
  const ids: string[] = [];
  const tablet = await browser.newContext({ignoreHTTPSErrors:true, viewport:{width:820, height:1180}});
  const phone = await browser.newContext({ignoreHTTPSErrors:true, viewport:{width:390, height:844}});
  try {
    const email = 'first-connect@example.test';
    await ws.tendril('workspace', 'init', '--service', SERVICE, '--owner', email, '--handle', 'arrival-notes');
    const created = await ws.tendril('page', 'new', 'notes', '--template', 'notes', '--handle', 'notes-keeper');
    const id = created.id ?? created.page?.id;
    ids.push(id);
    const url = await ws.patchPageUrl(id);
    const agent = ws.startAgent();
    await ws.waitFor(event => event.page === id && event.canAuthor === true, 'notes initialized', 90_000);
    await page.goto(url);
    await page.getByLabel('Local dev email (no password)').fill(email);
    await page.getByRole('button', {name:'Continue locally'}).click();
    await page.getByRole('button', {name:'Automatic'}).click();
    // Back on the requested page: its owner's device links it to Home without asking
    await expect(page.locator('#connection-status')).toHaveAttribute('data-ready', 'author', {timeout:90_000});
    await expect.poll(async () => (await (await page.request.get(new URL('_tendril/log/home-seal', url).href)).json()).seal?.keyring ?? null,
      {timeout:60_000}).not.toBeNull();
    await expect(page.getByRole('button', {name:'Connect to Home', exact:true})).toHaveCount(0);
    const note = 'Opened on the phone through Home';
    await page.getByLabel('New note').fill(note);
    await page.getByRole('button', {name:'Save note', exact:true}).click();
    await expect(page.locator('body')).toContainText(note, {timeout:30_000});
    await expect.poll(async () => page.evaluate(() => (globalThis as any).tendril?.session?.status?.pendingOperations ?? 0), {timeout:30_000}).toBe(0);

    await page.getByRole('button', {name:'More'}).click();
    await page.getByRole('menuitem', {name:/Devices/}).click();
    await expect(page.getByText('Opens this page on your new devices')).toBeVisible({timeout:60_000});
    await page.waitForTimeout(3_000);
    // The agent and this device both linked: the page keeps one Home keyring, the one the host's seal names
    await expect(page.getByText('Opens this page on your new devices')).toHaveCount(1);
    await expect(page.getByRole('button', {name:'Disconnect from Home'})).toHaveCount(1);
    // Nothing else runs: the agent stops and the first device closes
    await agent.stop();
    await page.close();

    // Central access is on by default: the host, as the page's key courier, seals the keys to a new
    // device of the signed-in owner, so it opens the page at once without Home
    const second = await tablet.newPage();
    await second.goto(url);
    await second.getByLabel('Local dev email (no password)').fill(email);
    await second.getByRole('button', {name:'Continue locally'}).click();
    await expect(second.locator('#connection-status')).toHaveAttribute('data-ready', 'author', {timeout:90_000});
    await expect(second.locator('body')).toContainText(note, {timeout:60_000});
    await expect(second.locator('[data-state="waiting-keys"]')).toHaveCount(0);
    // The owner turns it off: the host forgets its secret and this device removes the keyring from
    // the log as it reopens, replacing the page keys
    const devices = async () => {
      await second.getByRole('button', {name:'More'}).click();
      await second.getByRole('menuitem', {name:/Devices/}).click();
      await expect(second.getByText('Opens this page on your new devices')).toBeVisible({timeout:60_000});
      await expect(second.getByText('Opens this page on your new devices')).toHaveCount(1);
      await expect(second.getByRole('button', {name:'Disconnect from Home'})).toHaveCount(1);
    };
    await devices();
    await expect(second.getByText('Central access (host)')).toBeVisible();
    const central = new URL('_tendril/log/central-access', url).href;
    expect((await (await second.request.delete(central)).json()).state).toBe('off');
    await second.goto(url);
    await expect(second.locator('#connection-status')).toHaveAttribute('data-ready', 'author', {timeout:90_000});
    await devices();
    await expect(second.getByText('Central access (host)')).toHaveCount(0, {timeout:30_000});
    await expect.poll(async () => second.evaluate(() => (globalThis as any).tendril?.session?.status?.pendingOperations ?? 0), {timeout:30_000}).toBe(0);
    await second.close();

    // A new device now waits for keys, and Home opens the page for it
    const mobile = await phone.newPage();
    await mobile.goto(url);
    await mobile.getByLabel('Local dev email (no password)').fill(email);
    await mobile.getByRole('button', {name:'Continue locally'}).click();
    // The page's app is a sealed release this device cannot read yet, so the page's shell says why
    // it waits and brings Home's button forward
    await expect(mobile.getByRole('status').filter({hasText:'Waiting for a device or agent that holds the page keys'})).toBeVisible({timeout:90_000});
    const open = mobile.getByRole('button', {name:'Open via Home'});
    const main = mobile.getByRole('button', {name:'Open with Home'});
    await expect(open.or(main).first()).toBeVisible({timeout:30_000});
    if (!await open.isVisible()) await main.click();
    await expect(open).toBeVisible({timeout:30_000});
    const [home] = await Promise.all([mobile.waitForEvent('popup'), open.click()]);
    // Home opens itself on this device with the account's copy, then opens the page
    await expect(home.getByRole('status')).toContainText('Opened', {timeout:90_000});
    await expect(mobile.locator('#connection-status')).toHaveAttribute('data-ready', 'author', {timeout:90_000});
    await expect(mobile.locator('body')).toContainText(note, {timeout:60_000});
  } finally {
    await tablet.close();
    await phone.close();
    await ws.cleanup(ids);
  }
});

test('Home setup keeps the named destination available when recovery options cannot load', async ({page}) => {
  test.setTimeout(90_000);
  const email = 'first-defer@example.test';
  const target = await createPage(email);
  try {
    await publish(target, '<h1>Deferred setup destination</h1>');
    await page.route('**/_tendril/account/access/setup', route => route.fulfill({status:503, json:{error:{message:'Recovery options unavailable'}}}));
    await page.goto(localPageUrl(target));
    await page.getByLabel('Local dev email (no password)').fill(email);
    await page.getByRole('button', {name:'Continue locally'}).click();
    await page.getByRole('button', {name:'Automatic'}).click();
    await expect(page.getByText('Recovery options unavailable')).toBeVisible({timeout:45_000});
    await page.getByRole('link', {name:'Skip and open E2E page'}).click();
    await expect(page.getByRole('heading', {name:'Deferred setup destination'})).toBeVisible({timeout:30_000});
  } finally { await deletePage(target); }
});

test('existing Personal Home does not intercept an account opening a different Tendril', async ({page}) => {
  const email = 'legacy-existing-home@example.test';
  const target = await createPage(email);
  try {
    await publish(target, '<h1>Requested page with an existing Home</h1>');
    const initialLogin = await page.request.post(`${SERVICE}/auth/local`, {
      form: {email, return_to:'/dashboard'}, headers:{Origin:SERVICE}, maxRedirects:0,
    });
    expect(initialLogin.headers()['location']).toContain('/dashboard/access');
    const provision = await page.request.post(`${SERVICE}/dashboard/home/provision`, {
      data:{name:'Existing Home'}, headers:{Origin:SERVICE},
    });
    expect(provision.status()).toBe(201);

    const chooser: string[] = [];
    page.on('request', request => {
      if (new URL(request.url()).pathname === '/dashboard/access') chooser.push(request.url());
    });
    const targetUrl = localPageUrl(target);
    const heading = page.getByRole('heading', {name:'Requested page with an existing Home'});
    await page.goto(targetUrl);
    await expect(heading).toBeVisible();

    await page.context().clearCookies();
    await page.goto(targetUrl);
    await page.getByLabel('Local dev email (no password)').fill(email);
    await page.getByRole('button', {name:'Continue locally'}).click();
    await expect(heading).toBeVisible();
    expect(chooser).toEqual([]);
  } finally { await deletePage(target); }
});
