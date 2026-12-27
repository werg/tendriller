// A published page that works with its own log and two Namlu Spaces, in Chromium, Firefox and WebKit:
// a new device opens it, connects both Spaces in one window, follows a change, and opens it again from the
// cache; then a device whose cache is empty opens it with the connection there already. The log and each
// Space show what they have by themselves, so a Space that does not answer holds up nothing.
// PAGE_SOURCES_RUNS=5 repeats the two measured openings and prints medians, requests and bytes.
// It uses the in-memory Namlu, or a real one: PAGE_SOURCES_NAMLU='{"origin","gateway","username","home","name"}' with the
// development login, the app `trips` in one Space, and `home`, a Space called `name` that only this person is in
// (Namlu's e2e/test/pages.e2e.test.ts starts it so).
// Run (after npm run build:artifacts): node --test scripts/test/browser/page-sources.test.ts
import assert from 'node:assert/strict';
import test from 'node:test';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, webkit } from '@playwright/test';
import type { Browser, BrowserContext, BrowserContextOptions, Page, Request } from '@playwright/test';
import { setGlobalDispatcher } from 'undici';
import { prepareWorld } from '../../bench/workspace.ts';
import { createLocalDispatcher, fixtureBrowserOptions, fixtureCertificate, FIXTURE_OWNER, localCertificatePin } from '../../first-app-fixture.ts';
import { fakeNamlu, HOME, TRIPS } from '../helpers/fake-namlu.ts';
import { namluServer } from '../helpers/namlu-server.ts';
import { freePort } from '../../lib/free-port.ts';
import { ownedTempDir } from '../helpers/temp-dir.ts';
import { launchBrowser } from '../helpers/launch-browser.ts';

interface RealNamluConfig {
  origin: string;
  gateway: string;
  username: string;
  home: string;
  name: string;
}

interface NamluSourceHandle {
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => Promise<unknown>;
  leave: () => Promise<void>;
}

interface SourcesWindow extends Window {
  shown: Record<string, number>;
  sources: Record<string, NamluSourceHandle>;
}

interface OpenMetrics extends Record<string, number> {
  page: number;
  bytes: number;
  namlu: number;
}

const root = fileURLToPath(new URL('../../../', import.meta.url));
const PORT = await freePort();
const RUNS = Number(process.env.PAGE_SOURCES_RUNS ?? 1);
const REAL: RealNamluConfig | null = process.env.PAGE_SOURCES_NAMLU ? (JSON.parse(process.env.PAGE_SOURCES_NAMLU) as RealNamluConfig) : null;
const SOURCES = {
  trips: { space: 'trips', rights: 'write', why: 'Who has booked what' },
  home: { space: REAL?.home ?? HOME, rights: 'read', why: 'Your own list' },
};
/** What the page adds to the notes template: a box for each source, with a button that connects. */
const BOXES = `
const sources = window.sources = openSources(configuration);
for (const [name, source] of Object.entries(sources)) {
  const box = document.body.appendChild(document.createElement('section')), button = document.createElement('button'), rows = document.createElement('output');
  box.id = 'source-' + name; box.append(button, rows);
  box.style.cssText = 'position:fixed;z-index:9999;background:#fff;right:0;bottom:' + (name === 'home' ? 0 : 60) + 'px';
  button.textContent = 'Connect ' + name;
  button.onclick = () => source.join().catch(error => { rows.textContent = 'error ' + error.code + ' ' + error.message; });
  source.onStatus(status => { box.dataset.status = status.freshness ?? status.state ?? ''; });
  createLiveView(source, view => name === 'home' ? view.sql\`select * from generate_series(1, 3)\` : view.sql\`select * from app_trips.bookings\`, { onError: error => { box.dataset.error = String(error?.code ?? error); } })
    .subscribe(({ value }) => { rows.textContent = value.length + ' rows'; });
}
`;

setGlobalDispatcher(createLocalDispatcher());
let directory: string | undefined;
let world: Awaited<ReturnType<typeof prepareWorld>> | undefined;
let owner: Browser | undefined;
let pageUrl: string;
let service: { origin: string; gateway: string; close(): void };
const fake = REAL ? null : fakeNamlu();
const asksNamlu = (url: string): boolean => [service.origin, service.gateway].includes(new URL(url).origin);

test.before(async () => {
  directory = ownedTempDir('tsources-');
  if (REAL) service = { ...REAL, close: () => {} };
  else if (fake) {
    fake.rows[HOME] = [{ id: 1 }, { id: 2 }, { id: 3 }];
    const started = await namluServer(fake, { tls: await fixtureCertificate(directory), host: 'namlu.localhost' });
    service = { origin: started.origin, gateway: started.origin, close: started.close };
  }
  await mkdir(join(directory, 'world'));
  world = await prepareWorld({ root, directory: join(directory, 'world'), port: PORT, pages: [], log: (message: string) => console.log(message) });
  const setup = async (...args: string[]) => JSON.parse(await world!.node([join(world!.app, 'setup.ts'), ...args])) as { id: string };
  const page = await setup('new', 'places', '--template', 'notes', '--name', 'Places', '--icon', '📝');
  const source = join(world.app, 'pages/places');
  const manifest = JSON.parse(await readFile(join(source, 'tendril.json'), 'utf8')) as Record<string, unknown>;
  manifest.configuration = { ...(manifest.configuration as Record<string, unknown> | undefined), namlu: service.origin };
  manifest.sources = SOURCES;
  await writeFile(join(source, 'tendril.json'), JSON.stringify(manifest, null, 2));
  const pageFile = existsSync(join(source, 'page.ts')) ? 'page.ts' : 'page.mjs';
  const code = await readFile(join(source, pageFile), 'utf8');
  const opened = 'await untilLocalOpen();\n';
  assert.ok(code.includes(opened), 'the notes template opens as this test expects');
  await writeFile(join(source, pageFile), "import { openSources } from '@tendriller/kit/helpers/sources';\n" + code.replace(opened, opened + BOXES));
  await setup('init', 'places', '--browser-first');
  await setup('deploy', 'places');
  pageUrl = (JSON.parse(await readFile(join(world.app, '.tendriller/pages', page.id, 'page.json'), 'utf8')) as { page_url: string }).page_url;

  // The owner's first browser makes the page's data, and stays to admit the others
  owner = await chromium.launch(fixtureBrowserOptions({ certificatePin: await localCertificatePin(PORT), port: PORT }));
  const tab = await (await newDevice(owner)).newPage();
  await tab.goto(pageUrl);
  await tab.waitForFunction(() => (document.getElementById('submit') as HTMLButtonElement | null)?.disabled === false, null, { timeout: 120_000 });
  await tab.locator('#note').fill('From the log');
  await tab.locator('#submit').click();
  await tab.locator('#notes li', { hasText: 'From the log' }).waitFor({ timeout: 60_000 });
}, { timeout: 600_000 });

test.after(async () => {
  await owner?.close().catch(() => {});
  await world?.host.dispose().catch(() => {});
  service?.close();
  if (directory?.startsWith(join(tmpdir(), 'tsources-'))) await rm(directory, { recursive: true, force: true }).catch(() => {});
});

/** A device of the owner's account. It notes when the log and each source first show something. */
async function newDevice(browser: Browser, options: BrowserContextOptions = {}): Promise<BrowserContext> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, ignoreHTTPSErrors: true, ...options });
  await context.addCookies([{ name: '__Host-tendriller', value: FIXTURE_OWNER.token, domain: 'service.localhost', path: '/', secure: true, httpOnly: true, sameSite: 'Lax' }]);
  await context.addInitScript(() => {
    const shown: Record<string, number> = {};
    Object.assign(window, { shown });
    new MutationObserver(() => {
      if (document.querySelector('#notes li')) shown.log ??= performance.now();
      for (const name of ['trips', 'home']) {
        if (/^\d+ rows$/u.test(document.querySelector(`#source-${name} output`)?.textContent ?? '')) shown[name] ??= performance.now();
      }
    }).observe(document, { subtree: true, childList: true, characterData: true, attributes: true });
  });
  return context;
}

/** Opens the page and waits for the log and `expected` sources. Requests go by whom they ask. */
async function opened(tab: Page, open: () => Promise<unknown>, expected: string[] = ['trips', 'home']): Promise<OpenMetrics> {
  const asked = { page: 0, bytes: 0, namlu: 0 };
  const count = async (request: Request) => {
    const response = await request.response().catch(() => null);
    if (asksNamlu(request.url())) asked.namlu++;
    else if (response && !response.fromServiceWorker()) {
      asked.page++;
      asked.bytes += Math.max(0, (await request.sizes().catch(() => null))?.responseBodySize ?? 0);
    }
  };
  const all: Array<Promise<void>> = [];
  const listen = (request: Request) => { all.push(count(request)); };
  tab.on('requestfinished', listen);
  await open();
  await tab.locator('#notes li', { hasText: 'From the log' }).waitFor({ timeout: 120_000 });
  for (const name of expected) await tab.locator(`#source-${name} output`, { hasText: /^\d+ rows$/u }).waitFor({ timeout: 30_000 });
  await Promise.all(all);
  tab.off('requestfinished', listen);
  return { ...(await tab.evaluate(() => (window as unknown as SourcesWindow).shown)), ...asked };
}

/** What the person does in Namlu's window; the in-memory one allows everything by itself. */
async function signIn(win: Page): Promise<void> {
  if (!REAL) return;
  await win.getByText('Continue with the development login').click();
  await win.locator('input[name=code]').fill(REAL.username);
  await win.getByRole('button', { name: 'Continue' }).click();
}

async function allow(win: Page): Promise<void> {
  if (!REAL) return;
  // Once, whoever has only one login is told what they could lose
  const trips = win.getByRole('group', { name: SOURCES.trips.why });
  const later = win.getByRole('link', { name: 'Later' });
  await trips.or(later).first().waitFor();
  if (await later.count()) await later.click();
  await trips.getByRole('radio').first().check();
  await win.getByRole('group', { name: SOURCES.home.why }).getByRole('radio', { name: REAL.name }).check();
  await win.getByRole('button', { name: 'Allow', exact: true }).click();
}

/** The page writes to the Space, and the live view shows it. */
async function book(tab: Page): Promise<void> {
  await tab.evaluate(() => (window as unknown as SourcesWindow).sources.trips.sql`insert into app_trips.bookings (title) values ('From the page')`);
  if (!fake) return;
  fake.rows[TRIPS] = [...fake.rows[TRIPS], { id: fake.rows[TRIPS].length + 1 }];
  fake.notify(TRIPS, ['trips.bookings']);
}

const median = (values: number[]): number => [...values].sort((a, b) => a - b)[values.length >> 1];
const report = (name: string, runs: OpenMetrics[]) =>
  console.log(`${name}: ${['log', 'trips', 'home', 'page', 'bytes', 'namlu'].map(key => `${key} ${Math.round(median(runs.map(run => run[key] ?? 0)))}`).join(', ')}`);

for (const [name, type] of [['chromium', chromium], ['firefox', firefox], ['webkit', webkit]] as const) {
  test(`a page with its log and two Spaces, in ${name}`, { timeout: 600_000, skip: !existsSync(type.executablePath()) && `${name} is not installed` }, async t => {
    const launched = await launchBrowser({ name, port: PORT, chromiumOptions: fixtureBrowserOptions({ certificatePin: await localCertificatePin(PORT), port: PORT }) });
    const errors: string[] = [];
    const device = async (options: BrowserContextOptions = {}): Promise<BrowserContext> => {
      const context = await newDevice(launched.browser, { ...launched.contextOptions, ...options });
      context.on('weberror', error => errors.push(String(error.error()?.stack ?? error.error())));
      context.on('console', message => { if (message.type() === 'error') errors.push(`${message.text()} (${message.location().url})`); });
      context.on('requestfailed', request => errors.push(`${request.method()} ${request.url()}: ${request.failure()?.errorText}`));
      return context;
    };
    const rows = (tab: Page, source: string) => tab.locator(`#source-${source} output`);
    /** Presses the page's button, and gives Namlu's window. */
    const connect = async (tab: Page): Promise<Page> => {
      const popup = tab.waitForEvent('popup');
      await tab.getByRole('button', { name: 'Connect trips' }).click();
      return await popup;
    };
    let tab: Page | undefined;
    let asking: Page | undefined;
    try {
      // A new device, nothing connected: the log shows, the sources wait
      const context = await device();
      tab = await context.newPage();
      const first = await opened(tab, () => tab!.goto(pageUrl), []);
      assert.equal(await rows(tab, 'trips').textContent(), '');
      assert.equal(first.namlu, 0, 'Namlu is not asked before the person connects');

      // One window connects both
      const windows: Page[] = [];
      const asked: Array<string | null> = [];
      tab.on('popup', win => { windows.push(win); });
      context.on('request', request => {
        const url = new URL(request.url());
        if (asksNamlu(url.href) && url.pathname === '/oauth/authorize') asked.push(url.searchParams.get('sources'));
      });
      asking = await connect(tab);
      await signIn(asking);
      await allow(asking);
      await rows(tab, 'trips').getByText(/^\d+ rows$/u).waitFor({ timeout: 30_000 });
      await rows(tab, 'home').getByText('3 rows').waitFor({ timeout: 30_000 });
      assert.equal(windows.length, 1);
      assert.deepEqual(JSON.parse(asked[0] ?? 'null'), SOURCES);
      const before = parseInt((await rows(tab, 'trips').textContent()) ?? '0', 10);
      await book(tab);
      await rows(tab, 'trips').getByText(`${before + 1} rows`).waitFor({ timeout: 30_000 });
      // It may only read there
      if (REAL) {
        assert.equal(
          await tab.evaluate(() =>
            (window as unknown as SourcesWindow).sources.home.sql`create table t (a int)`.then(
              () => 'done',
              (error: unknown) => typeof (error as { code?: unknown } | null)?.code,
            )),
          'string',
        );
      }

      const again: OpenMetrics[] = [];
      const cold: OpenMetrics[] = [];
      for (let run = 0; run < RUNS; run++) again.push(await opened(tab, () => tab!.reload()));
      report(`${name}, from the cache`, again);

      // An empty cache, with the connection there already
      const connection = (await context.storageState()).origins
        .map(({ origin, localStorage }) => ({ origin, localStorage: localStorage.filter(item => item.name.startsWith('namlu:')) }))
        .filter(item => item.localStorage.length);
      assert.equal(connection.length, 1);
      await context.close();
      for (let run = 0; run < RUNS; run++) {
        const empty = await device({ storageState: { cookies: [], origins: connection } });
        tab = await empty.newPage();
        cold.push(await opened(tab, () => tab!.goto(pageUrl)));
        await empty.close();
      }
      report(`${name}, with an empty cache`, cold);

      // One Space does not answer: the log and the other show all the same
      const slow = await device({ storageState: { cookies: [], origins: connection } });
      let answer = () => {};
      const waits = new Promise<void>(resolve => { answer = () => resolve(); });
      await slow.route(url => asksNamlu(url.href) && url.pathname.endsWith(`/${SOURCES.home.space}/query`), async route => {
        await waits;
        await route.continue();
      });
      tab = await slow.newPage();
      await opened(tab, () => tab!.goto(pageUrl), ['trips']);
      assert.equal(await rows(tab, 'home').textContent(), '');
      answer();
      await rows(tab, 'home').getByText('3 rows').waitFor({ timeout: 30_000 });
      // On another device the person only signs in: Namlu knows what they allowed this page
      const firstTab = tab;
      const second = await device();
      tab = await second.newPage();
      await opened(tab, () => tab!.goto(pageUrl), []);
      asking = await connect(tab);
      await signIn(asking);
      await rows(tab, 'trips').getByText(/^\d+ rows$/u).waitFor({ timeout: 30_000 });
      await rows(tab, 'home').getByText('3 rows').waitFor({ timeout: 30_000 });

      // A device leaves for all its sources
      const works = (each: Page) => each.evaluate(() => (window as unknown as SourcesWindow).sources.home.sql`select 1`.then(() => true, () => false));
      await tab.evaluate(() => (window as unknown as SourcesWindow).sources.trips.leave());
      assert.equal(await works(tab), false);
      if (REAL) {
        assert.equal(await works(firstTab), true, 'the other device stays connected');
        // Disconnected on Namlu's account page, the page is out everywhere, and the next browser is asked again
        asking = await second.newPage();
        await asking.goto(`${REAL.origin}/account`);
        await asking.locator('.box', { hasText: new URL(pageUrl).origin }).getByRole('button', { name: 'Disconnect' }).click();
        await asking.locator('.box', { hasText: new URL(pageUrl).origin }).waitFor({ state: 'detached' });
        assert.equal(await works(firstTab), false);
      }
      if (errors.length) t.diagnostic(`${name} said: ${[...new Set(errors)].slice(0, 12).join(' | ')}`);
      t.diagnostic(`${name} ${launched.browser.version()}`);
    } catch (error) {
      // What Namlu's window showed
      const picture = join(root, 'test-results', `page-sources-${name}.png`);
      console.error(name, 'window:', !asking ? 'none' : asking.isClosed() ? 'closed' : [asking.url(), await asking.locator('body').innerText().catch(String), await asking.screenshot({ path: picture }).then(() => picture, String)]);
      console.error(name, await tab?.evaluate(() => ({
        text: document.body.innerText.slice(0, 600),
        shown: (window as unknown as SourcesWindow).shown,
        boxes: [...document.querySelectorAll('[id^=source-]')].map(box => box.outerHTML),
      })).catch(String), errors.slice(-20));
      throw error;
    } finally {
      await launched.close();
    }
  });
}
