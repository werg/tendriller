// Real Playwright Chromium verification of the Home Tendril Dashboard (`docs/tutorial/templates/home/`):
// verifies desktop (1280x900) and phone (390x844) layouts in light & dark themes, merged account +
// encrypted pages, + Link page (zero raw hex ID field),
// Agents & Account tab, Template Library tab, and in-place #home-admit= bounce confirmation.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { build } from '../../lib/esbuild.mjs';
import { chromium } from '@playwright/test';

/** Where to keep screenshots (none by default). */
const SHOTS = process.env.HOME_SHOTS;
const root = resolve(import.meta.dirname, '../../..');
const homeDir = join(root, 'docs/tutorial/templates/home');
const sdkDir = join(root, 'dist/sdk');
const kitDir = join(root, 'dist/kit');

async function buildMockedHomeBundle() {
  const sdkPkg = JSON.parse(await readFile(join(sdkDir, 'package.json'), 'utf8'));
  const kitPkg = JSON.parse(await readFile(join(kitDir, 'package.json'), 'utf8'));
  const resolvePkg = (dir, pkg, subpath) => {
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
      templateReads: [], opens: 0, inbox: 0,
      templateTrees: 0,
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
            if (name === 'homeInbox.ensure') {
              window.__TEST_HOME__.inbox++;
              return window.inboxGate;
            }
            if (name === 'admission.state') { return { phase: 'admitted', publicKey: 'a'.repeat(3904), members: [], pending: [], invites: [], notices: [], administrator: true, canAdmit: true }; }
            // Agents asking to be let into a private area (session/log-group-asks.mjs): none
            if (name === 'homePages.asks' || name === 'groups.asks') return [];
            if (name === 'homeRecovery.methods') return { hosted: true, passkey: true };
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
          return { ok: true, materialized: async () => ({ outcome: 'accepted' }) };
        },
        async query(topic, args) {
          if (topic === '$authority') return {value:{votes:{},grants:{}}};
          if (topic === 'directory') {
            const arr = [...links.values()];
            const folders = [...new Set(arr.map(l => l.folder || 'General'))];
            return { value: { links: arr, folders } };
          }
          if (topic === 'links') {
            const arr = [...links.values()].sort((a, b) => (a.id < b.id ? -1 : 1)).filter(l => l.id > (args.after ?? ''));
            return { value: { links: arr, total: links.size, limit: 2000 } };
          }
          if (topic === 'homeAccess') {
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
          window.__TEST_HOME__.templateTrees++;
          return { commitSha: 'abc123', files: ['notes-pro', 'calendar', 'inventory', 'tasks', 'recipes', 'journal'].map(name => ({ path: 'templates/' + name + '/template.json' })) };
        },
        async read(commit, path) {
          window.__TEST_HOME__.templateReads.push({commit, path});
          await new Promise(resolve => {
            (window.__TEST_HOME__.releaseTemplates ??= []).push(resolve);
          });
          const name = path.split('/')[1];
          return { bytes: new TextEncoder().encode(JSON.stringify({ name, title: name === 'notes-pro' ? 'Notes Pro' : name, version: '1.2.0', description: 'Private encrypted starter.', tags: ['notes'] })) };
        },
      };
    }
  `;
  const result = await build({
    entryPoints: [join(homeDir, 'page.mjs')],
    bundle: true,
    write: false,
    splitting: true, outdir: join(root, 'dist/home-test'),
    chunkNames: 'chunks/[name]-[hash]', outExtension: { '.js': '.mjs' },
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

test('Home Tendril Dashboard renders cleanly at desktop & phone widths in light & dark themes with merged pages, and in-place bounce confirm', { timeout: 120_000 }, async t => {
  const bundleJs = await buildMockedHomeBundle();
  const indexHtml = (await readFile(join(homeDir, 'index.html'), 'utf8')).replaceAll('{{title}}', 'My Home');

  const mockManifestText = JSON.stringify({
    format: 'tendriller-home-bundle/v1',
    version: '0.3.0-rc.18',
    sourceCommit: 'f'.repeat(40),
    bundleHash: '9'.repeat(64),
    entry: 'index.html',
    files: [{ path: 'index.html', type: 'text/html', size: Buffer.byteLength(indexHtml),
      sha256: createHash('sha256').update(indexHtml).digest('hex') }],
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
  await new Promise(resolve => iconServer.listen(0, '127.0.0.1', resolve));
  t.after(async () => { iconServer.closeAllConnections(); await new Promise(resolve => iconServer.close(resolve)); });
  const iconServiceOrigin = `http://127.0.0.1:${iconServer.address().port}`;

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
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
        homes: { account: { id: 'home00000001', bare_url: `http://127.0.0.1:${server.address().port}/` }, orgs: [{ scope: 'github-org:acme', display_name: 'Acme', id: 'org000000001', bare_url: 'https://acme-home.tendriller.site/' }] },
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
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });

  const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  t.after(() => browser.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}/`;

  await t.test('account links precede log admission and automatic unlock reuses the device without waiting for inbox publication', async () => {
    const page = await browser.newPage({ viewport: {width: 390, height: 844}, colorScheme:'dark' });
    try {
      await page.addInitScript(() => {
        window.ownerGate = new Promise(resolve => { window.admit = resolve; });
        window.inboxGate = new Promise(() => {});
      });
      await page.route('**/_tendril/account/access/recent', route => route.fulfill({ json:{
        pages:[{id:'note00000001', name:'Project Roadmap'}],
      }}));
      const methods = [];
      await page.route('**/_tendril/account/access/setup', route => route.fulfill({ json: {
        initializing: true, accessMode: 'setting-up', accountStorage: true, passkeyStorage: false,
      }}));
      await page.route('**/_tendril/account/access/complete', route => {
        methods.push(route.request().postDataJSON().method);
        return route.fulfill({json:{}});
      });
      await page.goto(baseUrl + '#access-setup=home&method=hosted', {waitUntil:'commit'});
      await page.getByText('Connecting this device…').waitFor({timeout:5000});
      assert.equal(await page.locator('.home-first-run [role=status]').count(), 1);
      const card = page.locator('.home-first-run');
      const recent = page.getByRole('link',{name:'Project Roadmap'});
      await recent.waitFor({timeout:3000});
      assert.equal(await recent.getAttribute('href'), iconServiceOrigin + '/auth/page?tendril=note00000001&bare=1');
      assert.equal(await recent.getAttribute('target'), '_blank');
      assert.equal(await card.locator('.current').innerText(), 'Connect');
      const box = await card.boundingBox();
      assert.ok(Math.abs(box.x + box.width / 2 - 195) < 2);
      if (process.env.UX_SCREENSHOT_DIR) await page.screenshot({path:join(process.env.UX_SCREENSHOT_DIR,'opening-home.png')});
      await page.evaluate(() => window.admit());
      await page.locator('.home-recent').waitFor({state:'detached', timeout:5000});
      await page.getByText('Project Roadmap', {exact:true}).first().waitFor({timeout:5000});
      await page.waitForFunction(() => window.__TEST_HOME__.inbox > 0, null, {timeout:3000});
      assert.deepEqual(methods, ['hosted']);
      assert.deepEqual(await page.evaluate(() => [window.__TEST_HOME__.opens, window.__TEST_HOME__.inbox]), [1, 1]);
      assert.equal(await card.count(), 0);
    } finally { await page.close(); }
  });

  await t.test('a template without a Home reservation points to account setup, never replacement', async () => {
    const page = await browser.newPage();
    try {
      await page.route('**/configuration.json', route => route.fulfill({ json:{serviceOrigin:iconServiceOrigin} }));
      await page.goto(baseUrl);
      const link = page.getByRole('link', {name:'Open Personal Home'});
      await link.waitFor({timeout:5000});
      assert.equal(await link.getAttribute('href'), new URL('/home', iconServiceOrigin).href);
      assert.doesNotMatch(await page.locator('body').innerText(), /Loading pages|replacement|Open Home recovery/i);
    } finally { await page.close(); }
  });

  await t.test('pre-JS #boot placeholder is removed as soon as the live shell mounts while connecting', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, colorScheme: 'dark' });
    try {
      await page.addInitScript(() => {
        window.ownerGate = new Promise(resolve => { window.admit = resolve; });
      });
      await page.goto(baseUrl, { waitUntil: 'domcontentloaded' });
      await page.locator('.ds-appbar').waitFor({ timeout: 5000 });
      assert.equal(await page.locator('#boot').count(), 0, '#boot must not stack above the mounted Home shell');
      await page.evaluate(() => window.admit());
      await page.waitForSelector('text=Project Roadmap', { timeout: 5000 });
    } finally { await page.close(); }
  });

  await t.test('missing configuration ends the loading state and offers a reload', async () => {
    const page = await browser.newPage();
    try {
      await page.route('**/configuration.json', route => route.fulfill({ status:404 }));
      await page.goto(baseUrl);
      await page.getByText('Could not start your Home').waitFor({timeout:5000});
      assert.doesNotMatch(await page.locator('body').innerText(), /Loading pages|Opening…|Connecting…/i);
      assert.equal(await page.getByRole('button', {name:'Reload'}).count(), 1);
    } finally { await page.close(); }
  });

  for (const [label, viewport, colorScheme] of /** @type {[string, { width: number, height: number }, 'light' | 'dark'][]} */ ([
    ['desktop-light', { width: 1280, height: 900 }, 'light'],
    ['phone-dark', { width: 390, height: 844 }, 'dark'],
  ])) {
    const context = await browser.newContext({ viewport, colorScheme });
    const page = await context.newPage();
    const errors = [];
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
    page.on('pageerror', err => errors.push(err.message));
    // Fail loudly if window.confirm/alert/prompt is ever called!
    page.on('dialog', dialog => { errors.push(`Unexpected browser dialog: ${dialog.message()}`); void dialog.dismiss(); });

    const configurations = [];
    page.on('request', request => {
      if (request.url().endsWith('/configuration.json')) configurations.push(request.url());
    });
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    assert.deepEqual(configurations, [baseUrl + 'configuration.json']);
    assert.equal(await page.evaluate(() => window.__TEST_HOME__.workerUrl), baseUrl + 'worker.mjs');
    await page.waitForSelector('text=Project Roadmap', {timeout: 5000});

    const pageIcon = page.locator('a.ds-item:has-text("Project Roadmap") .ds-item-icon img');
    assert.equal(await pageIcon.getAttribute('src'), new URL('/_tendril/icon-blob/roadmap/authored', iconServiceOrigin).href, `${label}: icon uses service origin, not Home path`);
    await pageIcon.evaluate((/** @type {HTMLImageElement} */ img) => img.decode());
    assert.equal(await pageIcon.evaluate((/** @type {HTMLImageElement} */ img) => img.naturalWidth), 64, `${label}: published image renders`);
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('text=Project Roadmap', {timeout: 5000});
    await pageIcon.evaluate((/** @type {HTMLImageElement} */ img) => img.decode());
    assert.equal(await pageIcon.evaluate((/** @type {HTMLImageElement} */ img) => img.naturalWidth), 64, `${label}: image survives reload`);

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
    assert.equal(overflow, false, `${label}: no horizontal overflow`);

    await page.evaluate(()=>{location.hash='#/system/devices';});
    await page.getByRole('heading',{name:'Devices & access',exact:true}).waitFor();
    assert.equal(await page.getByRole('heading',{name:'Access to connected pages',exact:true}).count(),0,'Home governance is the page log\'s roles: no controller panel');
    assert.equal(await page.getByRole('button',{name:'Set up Home recovery',exact:true}).isVisible(),true,'Home offers full recovery even without passkey support');
    assert.equal(await page.locator('.passkey-unlock').getAttribute('data-passkey'),'home-recovery','Home uses its full-management recovery flow');
    assert.equal(await page.getByText('Open this page instantly on new devices',{exact:true}).count(),0,'Home does not offer a parallel page-only passkey flow');
    await page.locator('dialog[open]').evaluate(async node=>{await Promise.all(node.getAnimations().map(animation=>animation.finished.catch(()=>{})));});
    if(process.env.UX_SCREENSHOT_DIR) await page.screenshot({path:join(process.env.UX_SCREENSHOT_DIR,`home-access-${label}.png`)});
    await page.evaluate(()=>{location.hash='';});
    await page.getByRole('heading',{name:'Devices & access',exact:true}).waitFor({state:'hidden'});

    if (label === 'desktop-light') {
      assert.equal(await page.getByText('Cloud Steward').count(), 0, 'Home offers no cloud steward');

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

      // 1b. Integrated bulk selection on the normal grid (no separate duplicate list) + sleek archived bar with active/archived storage split
      assert.equal(await page.locator('summary:has-text("Bulk manage pages")').count(), 0, 'legacy separate Bulk manage box is gone');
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
      await page.waitForSelector('dialog[open] summary:has-text("Move to team")');
      // A page with no hold has no appeal link: nothing stands in its place
      assert.doesNotMatch(await page.locator('dialog[open]').textContent(), /null|undefined/u);
      await page.keyboard.press('Escape');

      // The diagnostics panel reports the session's own status
      await page.evaluate(() => { location.hash = '#/system/diagnostics'; });
      await page.waitForFunction(() => document.querySelector('#tendriller-diagnostics-view')?.textContent?.includes('"connectedPeers": 2'));
      await page.keyboard.press('Escape');

      // 2. Verify + Build or link sheet has starter prompt, NO raw 64-hex logId input, and saves cleanly
      await page.click('button:has-text("Build or link")');
      await page.waitForSelector('text=Build a new app with an AI agent');
      const hasLogIdField = await page.getByLabel(/log\s*id/i).count();
      assert.equal(hasLogIdField, 0, 'no raw logId field in human form');
      await page.getByLabel('Page title', { exact: true }).fill('Design Notes');
      await page.getByLabel('Page URL', { exact: true }).fill('https://design-notes.tendriller.site/');
      await page.click('button:has-text("Save to Home")');
      await page.waitForSelector('text=Design Notes');

      // 3. Switch to Templates tab -> verifies Notes Pro template from source repo
      await page.click('button[role="tab"]:has-text("Templates")');
      await page.waitForFunction(() => window.__TEST_HOME__.templateReads.length === 4, null, {timeout: 5000});
      await page.click('button[role="tab"]:has-text("Templates")');
      assert.equal(await page.evaluate(() => window.__TEST_HOME__.templateTrees), 1, 'repeated tab selection shares the pending template load');
      assert.equal(await page.evaluate(() => window.__TEST_HOME__.templateReads.length), 4, 'manifest reads stay bounded while the first batch is blocked');
      await page.evaluate(() => window.__TEST_HOME__.releaseTemplates.splice(0).reverse().forEach(resolve => resolve()));
      await page.waitForFunction(() => window.__TEST_HOME__.templateReads.length === 6, null, {timeout: 5000});
      await page.evaluate(() => window.__TEST_HOME__.releaseTemplates.splice(0).forEach(resolve => resolve()));
      await page.waitForSelector('text=Notes Pro');
      assert.equal(await page.locator('.ds-item[aria-current="true"]').count(), 0, 'no template card is drawn as the current one');
      assert.equal(await page.evaluate(() => window.__TEST_HOME__.templateReads.every(read => read.commit === 'abc123')), true, 'all manifest reads remain pinned to the same commit');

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
      const leakedAuthorityCount = await page.locator('body > section[aria-label="Connected page access"]').count();
      assert.equal(leakedAuthorityCount, 0, 'native authority panel stays neatly inside systemSheet, never dumped onto document.body');
      await page.waitForSelector('text=Acme Home');
      await page.waitForSelector('[data-action="account-sign-out"]');
      assert.match(await page.locator('a[data-action="account-sign-out"]').getAttribute('href'), /^https?:\/\/[^/]+\/auth\/logout$/, 'account sign-out navigates to the service confirmation');
      assert.equal(await page.locator('form[action$="/auth/logout"]').count(), 0, 'Home never submits account logout across origins');
      assert.equal(await page.locator('a[href$="/dashboard/recovery?reason=locked"]').count(), 1, 'links to /dashboard/recovery');

      // 6. Waiting-for-admission lockout state surfaces direct /dashboard/recovery?reason=locked link!
      await page.evaluate(() => window.__TEST_HOME__.emitAdmission({ phase: 'waiting-admission', publicKey: 'a'.repeat(64), members: [], pending: [], invites: [], notices: [] }));
      assert.doesNotMatch(await page.locator('[aria-label="Admission and recovery status"]').textContent(), /null/u);
      await page.waitForSelector('text=Waiting for access to your Home');
      const recHref = await page.getAttribute('[data-action="home-recovery-link"]', 'href');
      assert.ok(recHref?.includes('/dashboard/recovery?reason=locked'), `expected recovery link, got ${recHref}`);
      await page.evaluate(() => window.__TEST_HOME__.emitAdmission({ phase: 'admitted', publicKey: 'a'.repeat(64), members: [], pending: [], invites: [], notices: [], administrator: true, canAdmit: true }));
    }

    // Home's contents: added from a file, then saved to one with the same numbers, counted from Home
    await page.click('button[role="tab"]:has-text("Account & billing")');
    await page.click('[data-action="home-contents"]');
    const link = (id, folder) => ({ id, slug: '', title: `Page ${id}`, url: `https://${id}.example.test/`, folder, notes: 'mine', pinned: false, updatedAt: 1_000 });
    const saved = { format: 'tendriller-home-contents/v1', savedAt: '2026-12-01T10:00:00.000Z', contents: { links: 3 }, links: [link('one', 'Work'), link('two', 'Work'), link('three', 'Family')],
      notIncluded: [{ what: 'Recovery', now: ['Recovery code'], again: 'Set up recovery first.' }, { what: 'Agents', now: ['helper: Page one'], again: 'Give each agent its pages again.' }] };
    const sheet = page.locator('[data-home-contents]');
    await sheet.locator('input[type=file]').setInputFiles({ name: 'home.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(saved)) });
    await sheet.getByText('In the file: 2 folders and 3 links.').waitFor();
    await sheet.getByRole('button', { name: 'Add', exact: true }).click();
    await sheet.getByText(/^This Home now has \d folders and \d links\.$/u).waitFor();
    const holds = /now has (.*?)\./u.exec(await sheet.innerText())?.[1];
    await sheet.getByText('Set up again here, in this order').click();
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `home-added-${label.replace(/\W+/gu, '-')}.png`) });
    const [download] = await Promise.all([page.waitForEvent('download'), sheet.getByRole('button', { name: 'Save this Home’s contents' }).click()]);
    const file = JSON.parse(await readFile(await download.path(), 'utf8'));
    assert.ok(['one', 'two', 'three'].every(id => file.links.some(l => l.id === id)));
    await sheet.getByText(`Saved: ${holds}.`).waitFor();
    await sheet.getByText('Not in the file').click();
    if (SHOTS) await page.screenshot({ path: join(SHOTS, `home-saved-${label.replace(/\W+/gu, '-')}.png`) });
    await page.keyboard.press('Escape');
    if (SHOTS) { await page.locator('[data-action="home-contents"]').scrollIntoViewIfNeeded(); await page.screenshot({ path: join(SHOTS, `home-account-${label.replace(/\W+/gu, '-')}.png`) }); }

    // A failed image keeps the card usable and displays the deterministic letter avatar fallback.
    await pageIcon.dispatchEvent('error');
    assert.equal((await page.locator('a.ds-item:has-text("Project Roadmap") .ds-item-icon').innerText()).trim(), 'P');
    assert.deepEqual(errors, [], `${label}: zero console/page/dialog errors`);
    await context.close();
  }
});
