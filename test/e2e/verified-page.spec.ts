// A verified page (docs/VERIFIED_PAGES.md) in each browser engine: its log took the app only with its proof,
// people work with it, and nothing but the app writes: neither code in the tab nor a script that got into the page.
import { test, expect, chromium, firefox, webkit, type Browser, type Page } from '@playwright/test';
import { cp, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createAgentWorkspace, type AgentWorkspace } from './agent-workspace';
import { LOCAL_WORKER_HOST_RULES, LOCAL_WORKER_PORT } from '../../scripts/e2e-network.ts';
import { localCertificatePin } from '../../scripts/first-app-fixture.ts';
import { SERVICE } from './local-helpers';

test.use({ launchOptions: {}, permissions: [] });
const NAME = `verified-${process.pid}`, EMAIL = `${NAME}@example.test`;
const ENGINES: Record<string, () => Promise<Browser>> = {
  chromium: async () => chromium.launch({ executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined,
    args: [`--host-resolver-rules=${LOCAL_WORKER_HOST_RULES}`, `--ignore-certificate-errors-spki-list=${await localCertificatePin(LOCAL_WORKER_PORT)}`] }),
  firefox: () => firefox.launch({ firefoxUserPrefs: { 'network.dns.forceResolve': '127.0.0.1', 'network.dns.disableIPv6': false } }),
  webkit: () => webkit.launch(),
};
const signIn = async (page: Page, email = EMAIL) => {
  await page.getByLabel('Local dev email (no password)').fill(email);
  await page.getByRole('button', { name: 'Continue locally' }).click();
};

let ws: AgentWorkspace, url: string, id: string, teamUrl: string, teamId: string, starsUrl: string, starsId: string;
test.beforeAll(async () => {
  test.setTimeout(240_000);
  ws = await createAgentWorkspace('e2e-verified-');
  await ws.tendril('workspace', 'init', '--service', SERVICE, '--owner', EMAIL, '--handle', NAME);
  const created = await ws.tendril('page', 'new', 'board', '--template', 'verified-board', '--handle', `keeper-${process.pid}`, '--param', 'title=Our tasks');
  id = created.id ?? created.page?.id;
  url = await ws.patchPageUrl(id);
  // Its owner's first device there is the one that invites: a later one that only signed in may write, and no more until it is confirmed
  const team = await ws.tendril('page', 'new', 'team', '--template', 'verified-board', '--handle', `team-${process.pid}`, '--param', 'title=Our team');
  teamId = team.id ?? team.page?.id;
  teamUrl = await ws.patchPageUrl(teamId);
  // From a folder that `ui page` made: an app that is drawn with Material UI
  await cp(new URL('./fixtures/verified-stars', import.meta.url), join(ws.app, 'pages/stars'), { recursive: true });
  const stars = await ws.tendril('page', 'new', 'stars', '--name', 'Stars', '--handle', `stars-${process.pid}`);
  starsId = stars.id ?? stars.page?.id;
  await ws.tendril('page', 'publish', 'stars', '--init');
  starsUrl = await ws.patchPageUrl(starsId);
  ws.startAgent();
  await ws.waitFor(event => event.page === id && event.canAuthor === true, 'the page is ready', 90_000);
  // The owner's first device is asked once how their devices unlock
  const browser = await ENGINES.chromium!(), page = await browser.newPage({ ignoreHTTPSErrors: true });
  await page.goto(url);
  await signIn(page);
  await page.getByRole('button', { name: 'Automatic' }).click({ timeout: 60_000 });
  await page.waitForURL(url, { timeout: 60_000 });
  await browser.close();
});
test.afterAll(async () => { await ws?.cleanup([id, teamId, starsId].filter(Boolean)); });

for (const [engine, launch] of Object.entries(ENGINES)) {
  test(`people work with a proved app, and nothing else writes, in ${engine}`, async () => {
    test.setTimeout(240_000);
    const browser = await launch(), card = `Written in ${engine}`;
    try {
      const context = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1100, height: 900 } }), page = await context.newPage();
      const refused: string[] = [], said: string[] = [];
      page.on('console', message => said.push(message.text())); page.on('pageerror', error => said.push(error.stack ?? error.message));
      page.on('response', answer => { if (answer.status() >= 400) said.push(`${answer.status()} ${answer.url()}`); });
      // WebKit asks for the manifest of a private page without the cookie, and is sent to the sign-in instead, on every page
      page.on('console', message => { if (/content.security.policy|refused to/iu.test(message.text()) && !message.text().includes('manifest-src')) refused.push(message.text()); });
      await page.goto(url);
      await signIn(page);
      await page.getByRole('button', { name: 'New card' }).click({ timeout: 40_000 })
        .catch(async error => { throw new Error(`${error.message}\nThe page said: ${said.join('\n')}\nIt shows: ${await page.locator('body').innerText()}`); });
      const dialog = page.getByRole('dialog');
      await dialog.waitFor({ timeout: 20_000 });
      await page.waitForTimeout(260);
      await dialog.getByLabel('Title').fill(card);
      await dialog.locator('button[data-sending="form"]:not([disabled])').waitFor({ timeout: 20_000 });
      await page.waitForTimeout(260);
      await dialog.getByLabel('Title').press('Enter');
      await expect(page.getByText(card)).toBeVisible({ timeout: 30_000 });
      expect(refused, 'what the policy refused of the platform itself').toEqual([]);

      // It is on the log, and another load has it from there
      await page.reload();
      await expect(page.getByText(card)).toBeVisible({ timeout: 90_000 });

      // A script that got into the page doesn't run, and neither does one from any address an author can publish at
      const ran = await page.evaluate(async () => {
        const w = window as unknown as Record<string, unknown>, add = (how: (s: HTMLScriptElement) => void) => new Promise<void>(done => {
          const s = document.createElement('script'); how(s); s.onload = s.onerror = () => done(); document.head.append(s); setTimeout(done, 500);
        });
        await add(s => { s.textContent = 'window.inline = true'; });
        await add(s => { s.src = URL.createObjectURL(new Blob(['window.blob = true'], { type: 'text/javascript' })); });
        await add(s => { s.src = 'data:text/javascript,window.data = true'; });
        try { w['evaluated'] = (0, eval)('true'); } catch { /* refused */ }
        const worker = await new Promise(done => { try {
          const it = new Worker(URL.createObjectURL(new Blob(['postMessage(1)'], { type: 'text/javascript' })));
          it.onmessage = () => done('ran'); it.onerror = () => done('refused'); setTimeout(() => done('refused'), 1500);
        } catch { done('refused'); } });
        return { inline: w['inline'], blob: w['blob'], data: w['data'], evaluated: w['evaluated'], worker };
      });
      expect(ran).toEqual({ inline: undefined, blob: undefined, data: undefined, evaluated: undefined, worker: 'refused' });

      // And code of the platform's, in whoever's hands, gets no more from the Worker than what the app offers
      const wrote = await page.evaluate(async () => {
        // `?own`: this origin's copy. Without it the host sends a shared module to the static origin,
        // where this page's policy runs nothing
        const { openBrowserOwner } = await import(`${location.origin}/_tendril/sdk/core-browser-owner.mjs?own`), { browserProfileId } = await import(`${location.origin}/_tendril/sdk/kit-browser-profile.mjs?own`);
        const configuration = await (await fetch(new URL('./configuration.json', document.baseURI))).json();
        const { session } = await openBrowserOwner({ configuration, applicationId: configuration.applicationId, profileId: browserProfileId(configuration.applicationId),
          workerUrl: new URL('/_tendril/sdk/kit-verified-worker.mjs', location.origin) });
        const tried = (what: () => Promise<unknown>) => what().then(() => 'went through', (error: { code?: string }) => error.code ?? String(error));
        return { write: await tried(() => session.submit({ operationId: 'ab'.repeat(16), updates: [{ topic: 'board', command: 'say', input: {} }] })),
          rules: await tried(() => session.extensions.call('log.bind', [{ sources: {}, topics: {} }])) };
      });
      expect(wrote.write).toBe('LOG_OWNER_METHOD_REFUSED');
      expect(wrote.rules).not.toBe('went through');
    } finally { await browser.close(); }
  });
}

for (const [engine, launch] of Object.entries(ENGINES)) {
  test(`a proved app is drawn with Material UI in ${engine}`, async () => {
    test.setTimeout(120_000);
    const browser = await launch();
    try {
      const page = await (await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1000, height: 700 } })).newPage(), n = Object.keys(ENGINES).indexOf(engine) + 3;
      await page.goto(starsUrl);
      await signIn(page);
      await page.locator('.MuiRating-root label').nth(n - 1).click({ timeout: 60_000 });
      const give = page.getByRole('button', { name: `Give ${n} stars` });
      await expect(give).toBeEnabled();
      await page.waitForTimeout(260);
      await give.click();
      // The same person each time, so it's one gift
      await expect(page.getByText(`${n} stars from 1`)).toBeVisible({ timeout: 30_000 });
      // The page has no other document in it, and can't have one
      expect(page.frames().length).toBe(1);
      expect(await page.evaluate(() => { const f = document.createElement('iframe'); f.src = '/'; return new Promise(done => { document.addEventListener('securitypolicyviolation', e => done(e.effectiveDirective), { once: true }); document.body.append(f); setTimeout(() => done('loaded'), 3000); }); })).toBe('frame-src');
    } finally { await browser.close(); }
  });
}

test('its owner invites somebody and says what they may do, and nobody else sees any of that', async () => {
  test.setTimeout(240_000);
  const browser = await ENGINES.chromium!();
  const open = async (link: string, email: string) => {
    const page = await (await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1100, height: 900 } })).newPage(), said: string[] = [];
    page.on('console', message => said.push(message.text())); page.on('pageerror', error => said.push(error.stack ?? error.message));
    await page.goto(link);
    await signIn(page, email);
    const automatic = page.getByRole('button', { name: 'Automatic' }), board = page.getByRole('button', { name: 'New card' });
    await expect(automatic.or(board)).toBeVisible({ timeout: 90_000 }).catch(async error => { throw new Error(`${error.message}\nThe page said: ${said.join('\n')}\nIt shows: ${await page.locator('body').innerText()}`); });
    if (await automatic.isVisible()) await automatic.click();
    await expect(board).toBeEnabled({ timeout: 90_000 });
    const press = async (name: string) => { await expect(page.getByRole('button', { name, exact: true })).toBeEnabled({ timeout: 60_000 }); await page.waitForTimeout(260); await page.getByRole('button', { name, exact: true }).click(); };
    return { page, press };
  };
  try {
    const ada = await open(teamUrl, EMAIL);
    await ada.press('Invite');
    await expect(ada.page.getByText('Whoever has the link, and only the first who does')).toBeVisible();
    await ada.press('Make the link');
    const link = ada.page.getByLabel('Invitation link');
    await expect(link).toHaveValue(/#/u, { timeout: 60_000 });

    const bea = await open(await link.inputValue(), `friend-${EMAIL}`);
    await bea.press('New card');
    const dialog = bea.page.getByRole('dialog');
    await dialog.getByLabel('Title').fill('Written by who was invited');
    await bea.press('Add to To do');
    await expect(ada.page.getByText('Written by who was invited')).toBeVisible({ timeout: 60_000 });
    await expect(bea.page.getByText('Who is here')).toHaveCount(0);
    await expect(bea.page.getByRole('button', { name: 'Invite', exact: true })).toHaveCount(0);

    const may = ada.page.getByRole('combobox', { name: /^What .* may do$/u });
    await expect(may).toHaveText('Can edit', { timeout: 60_000 });
    await may.click();
    await ada.page.getByRole('option', { name: 'Can read' }).click();
    await ada.press('Change it');
    await expect(may).toHaveText('Can read', { timeout: 60_000 });
    await ada.press('Remove');
    await ada.press('Remove them');
    await expect(ada.page.getByRole('button', { name: 'Remove', exact: true })).toHaveCount(0, { timeout: 60_000 });
    await expect(ada.page.getByText('Written by who was invited')).toBeVisible();
  } finally { await browser.close(); }
});

test('a page that ships code of its own is not published as verified', async () => {
  test.setTimeout(120_000);
  const folder = join(ws.app, 'pages/board');
  const failed = async (...args: string[]) => ws.tendrilRaw(...args).then(() => 'published', (error: Error) => error.message);
  // The template's folder becomes the page's own
  await ws.tendril('page', 'eject', 'board');
  await writeFile(join(folder, 'worker-extensions.mjs'), 'export default () => ({})');
  expect(await failed('page', 'publish', 'board')).toContain('verified_code');
});
