// Real Chromium check of the Home dashboard (`docs/tutorial/templates/home/`): first connection,
// its error states, and the pages, templates, device access and account tabs.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { build } from '../../lib/esbuild.ts';
import type { PackageManifest } from '../../lib/package-exports.ts';
import { chromium } from '@playwright/test';

interface TestHomeWindow extends Window {
  __TEST_HOME__: {
    opens: number;
    inbox: number;
    workerUrl?: string;
    emitAdmission: (state: unknown) => void;
  };
  ownerGate?: Promise<void>;
  admit?: () => void;
  inboxGate?: Promise<void>;
  publish?: () => void;
  readyGate?: Promise<void>;
  complete?: () => void;
}

const root = resolve(import.meta.dirname, '../../..');
const homeDir = join(root, 'docs/tutorial/templates/home');
const sdkDir = join(root, 'dist/sdk');
const kitDir = join(root, 'dist/kit');

async function buildMockedHomeBundle(): Promise<Map<string, string>> {
  const sdkPkg = JSON.parse(await readFile(join(sdkDir, 'package.json'), 'utf8')) as PackageManifest;
  const kitPkg = JSON.parse(await readFile(join(kitDir, 'package.json'), 'utf8')) as PackageManifest;
  const resolvePkg = (dir: string, pkg: PackageManifest, subpath: string): string | null => {
    const key = subpath ? `./${subpath}` : '.';
    const direct = pkg.exports?.[key];
    const target = typeof direct === 'string' ? direct : direct?.default;
    if (target) return join(dir, target);
    for (const [pattern, val] of Object.entries(pkg.exports ?? {})) {
      if (!pattern.includes('*')) continue;
      const [prefix, suffix] = pattern.split('*');
      if (key.startsWith(prefix) && key.endsWith(suffix)) {
        const match = key.slice(prefix.length, suffix ? -suffix.length : undefined);
        const mapped = (typeof val === 'string' ? val : val?.default)?.replace('*', match);
        if (mapped) return join(dir, mapped);
      }
    }
    return null;
  };
  const mockBrowserOwner = `
    const links = new Map();
    const listeners = new Set();
    const extListeners = new Set();
    window.__TEST_HOME__ = {
      opens: 0, inbox: 0,
      emitAdmission(state) { for (const fn of extListeners) fn({ topic: 'admission', state }); },
    };
    export async function openBrowserOwner({workerUrl}) {
      window.__TEST_HOME__.opens++;
      await window.ownerGate;
      window.__TEST_HOME__.workerUrl = String(workerUrl);
      const session = {
        logId: 'd'.repeat(64),
        onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        onStatus(fn) { fn({ phase: 'ready', canAuthor: true, connectedPeers: 2, extensions: { history: 'current' }, pendingOperations: 0 }); return () => {}; },
        groups: {
          async visibility() { return { canRead: true, everyone: false }; },
        },
        extensions: {
          subscribe(fn) { extListeners.add(fn); return () => extListeners.delete(fn); },
          async call(name, args) {
            if (name === 'home.ready') { await window.readyGate; return; }
            if (name === 'homeInbox.ensure') {
              window.__TEST_HOME__.inbox++;
              return window.inboxGate;
            }
            if (name === 'admission.state') { return { phase: 'admitted', publicKey: 'a'.repeat(3904), members: [], keyrings: [], pending: [], invites: [], notices: [], administrator: true, canAdmit: true }; }
            // Agents asking to be let into a private area (session/log-group-asks.mjs): none
            if (name === 'homePages.asks' || name === 'groups.asks') return [];
            // Trusted contacts (session/log-home-guardians.mjs): none yet
            if (name === 'homeGuardians.status') return { contacts: [], incoming: [], guarding: [], recovery: null, helper: null };
            if (name === 'name.state') return { mode: 'member', signedIn: true, name: 'Ada Lovelace', suggested: 'Ada Lovelace', confirmed: 'Ada Lovelace', choice: 'account', acknowledged: true, alias: 'aaaa', guestWrites: false, onLog: 'Ada Lovelace' };
            return {};
          },
        },
        async command(name, input) {
          if (name === 'upsertLink') {
            links.set(input.id, { ...input, log_id: input.logId || '', updated_at: Date.now() });
          } else if (name === 'removeLink') {
            links.delete(input.id);
          }
          for (const fn of listeners) fn();
          return { ok: true };
        },
        async query(topic, args) {
          if (topic === '$authority') return {value:{votes:{},grants:{}}};
          if (topic === 'directory') {
            const arr = [...links.values()];
            const folders = [...new Set(arr.map(l => l.folder || 'General'))];
            return { value: { links: arr, folders } };
          }
          if (topic === 'access') {
            if (args?.query === 'list') return { value: [] };
            return { value: null };
          }
          return { value: null };
        },
      };
      return { session };
    }
  `;
  const mockSource = `
    export function createSourceRepo() {
      return {
        async tree() {
          return { commitSha: 'abc123', files: ['notes-pro', 'calendar', 'inventory', 'tasks', 'recipes', 'journal'].map(name => ({ path: 'templates/' + name + '/template.json' })) };
        },
        async read(commit, path) {
          const name = path.split('/')[1];
          return { bytes: new TextEncoder().encode(JSON.stringify({ name, title: name === 'notes-pro' ? 'Notes Pro' : name, version: '1.2.0', description: 'Private encrypted starter.', tags: ['notes'] })) };
        },
      };
    }
  `;
  const result = await build({
    entryPoints: [join(homeDir, 'page.ts')],
    bundle: true,
    write: false,
    splitting: true,
    outdir: join(root, 'dist/home-test'),
    chunkNames: 'chunks/[name]-[hash]',
    outExtension: { '.js': '.mjs' },
    format: 'esm',
    target: 'es2022',
    plugins: [{
      name: 'mock-home-runtime',
      setup(b) {
        b.onResolve({ filter: /^@tendriller\/core\/browser-owner$/ }, () => ({ path: 'mock-browser-owner', namespace: 'mock' }));
        b.onResolve({ filter: /^@tendriller\/core\/source$/ }, () => ({ path: 'mock-source', namespace: 'mock' }));
        b.onLoad({ filter: /^mock-browser-owner$/, namespace: 'mock' }, () => ({ contents: mockBrowserOwner, loader: 'js' }));
        b.onLoad({ filter: /^mock-source$/, namespace: 'mock' }, () => ({ contents: mockSource, loader: 'js' }));
        b.onResolve({ filter: /^@tendriller\/(core|kit)(\/.*)?$/ }, args => {
          const isCore = args.path.startsWith('@tendriller/core');
          const rest = args.path.slice(isCore ? '@tendriller/core'.length : '@tendriller/kit'.length).replace(/^\//, '');
          const resolved = resolvePkg(isCore ? sdkDir : kitDir, isCore ? sdkPkg : kitPkg, rest);
          return resolved ? { path: resolved } : undefined;
        });
      },
    }],
  });
  return new Map(result.outputFiles.map(file => [file.path.slice(join(root, 'dist/home-test').length), file.text]));
}

test('Home connects a device, explains its failures and serves pages, templates, device access and account', { timeout: 120_000 }, async t => {
  const bundleJs = await buildMockedHomeBundle();
  const indexHtml = (await readFile(join(homeDir, 'index.html'), 'utf8')).replaceAll('{{title}}', 'My Home');

  const mockManifestText = JSON.stringify({
    format: 'tendriller-home-bundle/v1',
    version: '0.3.0-rc.18',
    sourceCommit: 'f'.repeat(40),
    bundleHash: '9'.repeat(64),
    entry: 'index.html',
    files: [{
      path: 'index.html',
      type: 'text/html',
      size: Buffer.byteLength(indexHtml),
      sha256: createHash('sha256').update(indexHtml).digest('hex'),
    }],
  });
  const mockManifestHash = createHash('sha256').update(mockManifestText).digest('hex');

  // Home and the capability-image service deliberately use different origins.
  const iconServer = createServer((req, res) => {
    if (req.url === '/_tendril/home-bundle/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html', 'Access-Control-Allow-Origin': '*' });
      res.end(indexHtml);
      return;
    }
    if (req.url === '/_tendril/home-bundle/manifest.json') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(mockManifestText);
      return;
    }
    if (req.url !== '/_tendril/icon-blob/roadmap/authored') { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cross-Origin-Resource-Policy': 'cross-origin' });
    res.end('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="64" viewBox="0 0 64 64"><path fill="#d54" d="M10 4h4v56h-4zM14 4l40 16-40 16z"/></svg>');
  });
  await new Promise<void>(resolve => iconServer.listen(0, '127.0.0.1', () => resolve()));
  t.after(async () => {
    iconServer.closeAllConnections();
    await new Promise<void>(resolve => iconServer.close(() => resolve()));
  });
  const iconServiceOrigin = `http://127.0.0.1:${(iconServer.address() as AddressInfo).port}`;

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/' || url.pathname === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(indexHtml.replaceAll('{{serviceOrigin}}', iconServiceOrigin));
      return;
    }
    if (bundleJs.has(url.pathname)) {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      res.end(bundleJs.get(url.pathname));
      return;
    }
    if (url.pathname === '/configuration.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        applicationId: 'a'.repeat(64),
        homeSetup: { format: 'tendriller-home-setup/v1', kind: 'personal', scope: 'account', pageId: 'home', applicationId: 'a'.repeat(64) },
        params: {
          title: 'My Home',
          scope: 'account',
          upstream: {
            name: 'official-home',
            kind: 'home-bundle',
            url: `${iconServiceOrigin}/_tendril/home-bundle/manifest.json`,
            manifestHash: mockManifestHash,
            policy: 'prompt',
          },
        },
      }));
      return;
    }
    if (url.pathname === '/_tendril/account/overview') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        serviceOrigin: iconServiceOrigin,
        pageBaseDomain: 'tendriller.site',
        starterPrompt: 'Read https://tendriller.dev/agent.md and build me an app.',
        account: {
          id: 'acct_1', email: 'owner@example.test', planName: 'Pro', planId: 'pro',
          defaultParanoid: false, autoDeleteArchived: true,
          subdomainAllowed: true, subdomainUsed: 1, subdomainLimit: 10,
          linkedProviders: ['github'], providersConfigured: { github: true, google: true },
          limits: { activePages: 25, agents: 10, storageBytes: 1073741824, mcpCallsPerMonth: 10000 },
          usage: { activePages: { used: 2, limit: 100 }, agents: 1, storageBytes: 1253376, activeStorageBytes: 204800, archivedStorageBytes: 1048576, archivedHostDataPages: 1, mcpCalls: 42 },
        },
        billing: { plan: 'pro', billingPlan: 'pro', planName: 'Pro', unlimitedHost: false, checkoutLive: true, portalLive: true, payg: { allowed: true, enabled: false, spendCapCents: 2500, overageCents: 0 } },
        homes: { account: { id: 'home00000001', bare_url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` }, orgs: [{ scope: 'github-org:acme', display_name: 'Acme', id: 'org000000001', bare_url: 'https://acme-home.tendriller.site/' }] },
        teams: [{ id: 'team00000001', slug: 'acme-studio', name: 'Acme Studio', description: 'Core product team', role: 'owner', member_count: 3, directory_url: 'https://tendriller.dev/@acme-studio', home_open_url: 'https://tendriller.dev/auth/page?tendril=teamhome0001&bare=1', home_bare_url: 'https://team-acme-studio.tendriller.site/' }],
        pages: [
          {
            id: 'note00000001',
            name: 'Project Roadmap',
            pinned: true,
            last_active_at: Date.now(),
            grants: ['ag_1'],
            summary: {
              name: 'Project Roadmap',
              icon_url: '/_tendril/icon-blob/roadmap/authored',
              log_id: 'd'.repeat(64),
              version: 3,
              agents: 1,
              bytes: 204800,
              subdomain: 'roadmap',
              bare_url: 'https://roadmap.tendriller.site/',
              open_url: 'https://tendriller.dev/auth/page?tendril=note00000001',
              upstream: { paranoid: false, watchCount: 1, hasUpdate: true, latestVersion: 'v4', latestRev: 4, upstreamUrl: 'https://template-roadmap.tendriller.site/' },
            },
          },
          {
            id: 'znmjvcxlma46',
            name: 'Tendriller Stack',
            pinned: false,
            last_active_at: Date.now() - 1000,
            grants: ['ag_1'],
            summary: {
              name: 'Tendriller Stack',
              log_id: 'e'.repeat(64),
              version: 3,
              agents: 1,
              bytes: 102400,
              subdomain: 'tendriller-hub-znmj',
              subdomain_semantic: true,
              subdomain_paused: false,
              bare_url: 'https://tendriller-hub-znmj.tendriller.site/',
              open_url: 'https://tendriller.dev/auth/page?tendril=znmjvcxlma46&key=k&host=tendriller-hub-znmj.tendriller.site',
              fallback_page_url: 'https://znmjvcxlma46.tendriller.site/s/k/',
              fallback_bare_url: 'https://znmjvcxlma46.tendriller.site/',
            },
          },
        ],
        archived: [{ id: 'arch00000001', name: 'Old Draft', bytes: 1048576 }],
        shared: [{ id: 'shrd00000001', name: 'Shared Board', open_url: 'https://tendriller.dev/auth/page?tendril=shrd00000001&bare=1' }],
        agents: [{ id: 'ag_1', handle: 'review-pilot', bio: 'Reviews PRs', grants: 2 }],
        grants: { note00000001: ['ag_1'] },
      }));
      return;
    }
    if (url.pathname === '/_tendril/account/name') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ confirmed: 'Ada Lovelace', suggested: 'Ada Lovelace' }));
      return;
    }
    if (url.pathname === '/_tendril/account/billing') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ plan: 'pro', billingPlan: 'pro', planName: 'Pro', unlimitedHost: false, checkoutLive: true, portalLive: true, payg: { allowed: true, enabled: false, spendCapCents: 2500, overageCents: 0 } }));
      return;
    }
    if (url.pathname === '/_tendril/account/domains') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ domains: [], custom_domain_allowed: false, subdomains: [{ subdomain: 'roadmap', tendril_id: 'note00000001', bare_url: 'https://roadmap.tendriller.site/' }], subdomain_quota: { allowed: true, used: 1, limit: 10 }, fallback_origin: 'fallback.tendriller.site' }));
      return;
    }
    if (url.pathname === '/_tendril/account/connections') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ mcpPages: [], external: { connections: [], providers: [] }, oauthClients: [] }));
      return;
    }
    if (url.pathname === '/_tendril/upstream/hints') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ paranoid: false, hints: [] }));
      return;
    }
    if (url.pathname === '/_tendril/upstream/watches') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ paranoid: false, watches: [] }));
      return;
    }
    if (url.pathname === '/_tendril/upstream/watch' && req.method === 'POST') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ watch: { id: 'upstream' }, watches: [] }));
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve()));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  });

  const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  t.after(() => browser.close());
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;

  await t.test('account links precede log admission and automatic unlock reuses the device without waiting for inbox publication', async () => {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 }, colorScheme: 'dark' });
    try {
      await page.addInitScript(() => {
        const win = window as unknown as TestHomeWindow;
        win.ownerGate = new Promise<void>(resolve => { win.admit = resolve; });
        win.inboxGate = new Promise<void>(resolve => { win.publish = resolve; });
        win.readyGate = new Promise<void>(resolve => { win.complete = resolve; });
      });
      await page.route('**/_tendril/account/access/recent', route => route.fulfill({
        json: { pages: [{ id: 'note00000001', name: 'Project Roadmap' }] },
      }));
      const methods: string[] = [];
      await page.route('**/_tendril/account/access/setup', route => route.fulfill({
        json: { initializing: true, accessMode: 'setting-up', accountStorage: true, passkeyStorage: false },
      }));
      await page.route('**/_tendril/account/access/complete', route => {
        const data = route.request().postDataJSON() as { method: string };
        methods.push(data.method);
        return route.fulfill({ json: {} });
      });
      await page.goto(baseUrl + '#access-setup=home&method=hosted', { waitUntil: 'commit' });
      await page.getByText('Connecting this device…').waitFor({ timeout: 5000 });
      assert.equal(await page.locator('.home-first-run [role=status]').count(), 1);
      const card = page.locator('.home-first-run');
      const recent = page.getByRole('link', { name: 'Project Roadmap' });
      await recent.waitFor({ timeout: 3000 });
      assert.equal(await recent.getAttribute('href'), iconServiceOrigin + '/auth/page?tendril=note00000001&bare=1');
      assert.equal(await recent.getAttribute('target'), '_blank');
      assert.equal(await card.locator('.current').innerText(), 'Connect');
      const box = await card.boundingBox();
      assert.ok(box && Math.abs(box.x + box.width / 2 - 195) < 2);
      await page.evaluate(() => (window as unknown as TestHomeWindow).admit?.());
      // The choice is saved while the new Home still puts its programs on its log; the directory waits for them
      await page.getByText('Opening your directory…').waitFor({ timeout: 5000 });
      await page.waitForTimeout(300);
      assert.deepEqual(methods, ['hosted']);
      assert.equal(await page.evaluate(() => (window as unknown as TestHomeWindow).__TEST_HOME__.inbox), 1);
      await page.evaluate(() => (window as unknown as TestHomeWindow).complete?.());
      // The directory shows once the key that pages link with is published
      await page.waitForTimeout(300);
      assert.equal(await card.count(), 1);
      await page.evaluate(() => (window as unknown as TestHomeWindow).publish?.());
      await page.locator('.home-recent').waitFor({ state: 'detached', timeout: 5000 });
      await page.getByText('Project Roadmap', { exact: true }).first().waitFor({ timeout: 5000 });
      // The directory, once it has read its list, makes sure of the key too
      await page.waitForFunction(() => (window as unknown as TestHomeWindow).__TEST_HOME__.inbox > 1, null, { timeout: 3000 });
      assert.deepEqual(methods, ['hosted']);
      assert.deepEqual(
        await page.evaluate(() => {
          const home = (window as unknown as TestHomeWindow).__TEST_HOME__;
          return [home.opens, home.inbox];
        }),
        [1, 2],
      );
      assert.equal(await card.count(), 0);
    } finally {
      await page.close();
    }
  });

  await t.test('a template without a Home reservation points to account setup, never replacement', async () => {
    const page = await browser.newPage();
    try {
      await page.route('**/configuration.json', route => route.fulfill({ json: { serviceOrigin: iconServiceOrigin } }));
      await page.goto(baseUrl);
      const link = page.getByRole('link', { name: 'Open Personal Home' });
      await link.waitFor({ timeout: 5000 });
      assert.equal(await link.getAttribute('href'), new URL('/home', iconServiceOrigin).href);
      assert.doesNotMatch(await page.locator('body').innerText(), /Loading pages|replacement|Open Home recovery/i);
    } finally {
      await page.close();
    }
  });

  await t.test('missing configuration ends the loading state and offers a reload', async () => {
    const page = await browser.newPage();
    try {
      await page.route('**/configuration.json', route => route.fulfill({ status: 404 }));
      await page.goto(baseUrl);
      await page.getByText('Could not start your Home').waitFor({ timeout: 5000 });
      assert.doesNotMatch(await page.locator('body').innerText(), /Loading pages|Opening…|Connecting…/i);
      assert.equal(await page.getByRole('button', { name: 'Reload' }).count(), 1);
    } finally {
      await page.close();
    }
  });

  await t.test('pages, templates, device access and account', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const errors: string[] = [];
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
    page.on('pageerror', err => errors.push(err.message));
    // Home never opens window.confirm/alert/prompt
    page.on('dialog', dialog => { errors.push(`Unexpected browser dialog: ${dialog.message()}`); void dialog.dismiss(); });
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    assert.equal(await page.evaluate(() => (window as unknown as TestHomeWindow).__TEST_HOME__.workerUrl), baseUrl + 'worker.mjs');
    await page.waitForSelector('text=Project Roadmap', { timeout: 5000 });

    // A page icon loads from the service origin, not the Home's
    const pageIcon = page.locator('a.ds-item:has-text("Project Roadmap") .ds-item-icon img');
    assert.equal(await pageIcon.getAttribute('src'), new URL('/_tendril/icon-blob/roadmap/authored', iconServiceOrigin).href);
    await pageIcon.evaluate((img: HTMLImageElement) => img.decode());

    await page.evaluate(() => { location.hash = '#/system/devices'; });
    await page.getByRole('heading', { name: 'Devices & access', exact: true }).waitFor();
    assert.equal(await page.getByRole('button', { name: 'Set up Home recovery', exact: true }).isVisible(), true, 'Home offers full recovery even without passkey support');
    assert.equal(await page.locator('.passkey-unlock').getAttribute('data-passkey'), 'home-recovery', 'Home uses its full-management recovery flow');
    await page.evaluate(() => { location.hash = ''; });
    await page.getByRole('heading', { name: 'Devices & access', exact: true }).waitFor({ state: 'hidden' });

    // 1a. Verify restored Dashboard Hero, Tendriller.dev homepage link, semantic subdomain URL preservation, and 1-click open hrefs
    await page.waitForSelector('text=Welcome back, Owner');
    // Verify retroactive Home upstream update banner + Updates (1) hero button + Template updates sheet!
    await page.waitForSelector('[data-upstream-banner="1"] [data-action="apply-upstream-ff"]');
    await page.waitForSelector('[data-action="open-updates-sheet"]');
    await page.click('[data-action="open-updates-sheet"]');
    await page.waitForSelector('dialog[open] [data-action="open-page-upgrade"]');
    const upgradeHref = await page.getAttribute('dialog[open] [data-action="open-page-upgrade"]', 'href');
    assert.ok(upgradeHref?.includes('#upgrade-upstream=prompt'), `expected upgrade deep link, got ${upgradeHref}`);
    await page.keyboard.press('Escape');
    assert.ok((await page.locator(`a[href="${iconServiceOrigin}/"]`).count()) >= 2, 'links back to Tendriller.dev homepage in nav & footer');
    const cardHref = await page.getAttribute('a.ds-item:has-text("Project Roadmap")', 'href');
    assert.equal(cardHref, 'https://tendriller.dev/auth/page?tendril=note00000001', 'clicking card opens page directly in 1 click');
    const stackHref = await page.getAttribute('a.ds-item:has-text("Tendriller Stack")', 'href');
    assert.equal(stackHref, 'https://tendriller.dev/auth/page?tendril=znmjvcxlma46&key=k&host=tendriller-hub-znmj.tendriller.site', 'semantic subdomain preserves authorized origin open_url');
    const sharedHref = await page.getAttribute('a:has-text("Open")', 'href');
    assert.equal(sharedHref, 'https://tendriller.dev/auth/page?tendril=shrd00000001&bare=1', 'Shared with you link is real, not #');

    // 1b. Integrated bulk selection on the normal grid + sleek archived bar with active/archived storage split
    await page.waitForSelector('.home-stat:has-text("Active storage"):has-text("+ 1.0 MB archived")');
    await page.waitForSelector('.home-archived-disclosure .home-archived-toggle:has-text("Archived pages")');
    await page.waitForSelector('.home-archived-disclosure [data-action="free-archived-host-data"]:has-text("Free archived host copies (1.0 MB)")');
    await page.click('.home-select-btn');
    await page.waitForSelector('.home-bulk-bar:not([hidden])');
    await page.click('a.ds-item:has-text("Project Roadmap")');
    assert.equal(await page.getAttribute('a.ds-item:has-text("Project Roadmap")', 'data-selected'), 'true', 'clicking card in Select mode selects it');
    await page.waitForSelector('.home-bulk-count:has-text("1 selected")');
    await page.keyboard.press('Escape');
    assert.equal(await page.locator('.home-bulk-bar:not([hidden])').count(), 0, 'Escape exits Select mode cleanly');

    // 1c. Click ⋯ manage button on Project Roadmap card -> opens pageSheet with Instant unlock, Agent grants, Subdomain editor, Share & Delete
    await page.click('li:has-text("Project Roadmap") [data-action="manage-page"]');
    await page.waitForSelector('dialog[open] button:has-text("Enable instant unlock")');
    await page.waitForSelector('dialog[open] :text("Connected agents for this page")');
    await page.waitForSelector('dialog[open] input[aria-label="Named subdomain"]');
    await page.waitForSelector('dialog[open] [data-action="delete-page"]');
    await page.waitForSelector('dialog[open] summary:has-text("Share & invite someone")');
    await page.click('dialog[open] summary:has-text("Move to team")');
    assert.match(await page.locator('dialog[open] [data-team-key]').innerText(), /keeps a key to it from then on.*could read it.*Only I hold the key/su, 'what the move does to the page’s key is said beside its button');
    // A page with no hold has no appeal link: nothing stands in its place
    assert.doesNotMatch(await page.locator('dialog[open]').textContent() ?? '', /null|undefined/u);
    await page.keyboard.press('Escape');

    // 2. Verify + Build or link sheet has starter prompt and saves cleanly
    await page.click('button:has-text("Build or link")');
    await page.waitForSelector('text=Build a new app with an AI agent');
    await page.getByLabel('Page title', { exact: true }).fill('Design Notes');
    await page.getByLabel('Page URL', { exact: true }).fill('https://design-notes.tendriller.site/');
    await page.click('button:has-text("Save to Home")');
    await page.waitForSelector('text=Design Notes');

    // 3. Switch to Templates tab -> verifies Notes Pro template from source repo
    await page.click('button[role="tab"]:has-text("Templates")');
    await page.waitForSelector('text=Notes Pro');

    // 4. Switch to Device access tab -> Version history & rollback card
    await page.click('button[role="tab"]:has-text("Device access")');
    await page.waitForSelector('[data-rollback-control="1"]');

    // 5. Switch to Account & billing tab -> Usage meters, Billing, Domains, @review-pilot, Acme Home, Sign out, /dashboard/recovery
    await page.click('button[role="tab"]:has-text("Account & billing")');
    await page.waitForSelector('text=Usage & Quotas');
    await page.waitForSelector('text=Plan & Billing');
    await page.waitForSelector('text=Domains & Subdomains');
    await page.waitForSelector('text=@review-pilot');
    await page.waitForSelector('[data-teams-card="1"] [data-team-slug="acme-studio"]');
    await page.waitForSelector('[data-action="manage-team"][data-team-slug="acme-studio"]');
    await page.waitForSelector('text=Acme Home');
    await page.waitForSelector('[data-action="account-sign-out"]');
    assert.match(await page.locator('a[data-action="account-sign-out"]').getAttribute('href') ?? '', /^https?:\/\/[^/]+\/auth\/logout$/, 'account sign-out navigates to the service confirmation');
    assert.equal(await page.locator('form[action$="/auth/logout"]').count(), 0, 'Home never submits account logout across origins');
    assert.equal(await page.locator('a[href$="/dashboard/recovery?reason=locked"]').count(), 1, 'links to /dashboard/recovery');

    // 6. Waiting-for-admission lockout state surfaces direct /dashboard/recovery?reason=locked link!
    await page.evaluate(() => (window as unknown as TestHomeWindow).__TEST_HOME__.emitAdmission({
      phase: 'waiting-admission',
      publicKey: 'a'.repeat(64),
      members: [],
      keyrings: [],
      pending: [],
      invites: [],
      notices: [],
    }));
    assert.doesNotMatch(await page.locator('[aria-label="Admission and recovery status"]').textContent() ?? '', /null/u);
    await page.waitForSelector('text=Waiting for access to your Home');
    const recHref = await page.getAttribute('[data-action="home-recovery-link"]', 'href');
    assert.ok(recHref?.includes('/dashboard/recovery?reason=locked'), `expected recovery link, got ${recHref}`);
    await page.evaluate(() => (window as unknown as TestHomeWindow).__TEST_HOME__.emitAdmission({
      phase: 'admitted',
      publicKey: 'a'.repeat(64),
      members: [],
      keyrings: [],
      pending: [],
      invites: [],
      notices: [],
      administrator: true,
      canAdmit: true,
    }));
    assert.deepEqual(errors, []);
    await page.close();
  });
});
