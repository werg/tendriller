// Real Playwright Chromium verification of the Home Tendril Dashboard (`docs/tutorial/templates/home/`):
// verifies desktop (1280x900) and phone (390x844) layouts in light & dark themes, merged account +
// encrypted pages, + Link page (zero raw hex ID field), Cloud Steward exit banner & warning confirm,
// Agents & Account tab, Template Library tab, and in-place #home-admit= bounce confirmation.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { chromium } from '@playwright/test';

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
    const target = typeof direct === 'string' ? direct : direct?.import;
    if (target) return join(dir, target);
    for (const [pattern, val] of Object.entries(pkg.exports ?? {})) {
      if (!pattern.includes('*')) continue;
      const [prefix, suffix] = pattern.split('*');
      if (key.startsWith(prefix) && key.endsWith(suffix)) {
        const match = key.slice(prefix.length, suffix ? -suffix.length : undefined);
        const mapped = (typeof val === 'string' ? val : val?.import)?.replace('*', match);
        if (mapped) return join(dir, mapped);
      }
    }
    return null;
  };
  const mockBrowserOwner = `
    const links = new Map();
    const listeners = new Set();
    const extListeners = new Set();
    const removedKeys = [];
    window.__TEST_HOME__ = {
      removedKeys,
      templateReads: [],
      templateTrees: 0,
      emitAdmission(state) { for (const fn of extListeners) fn({ topic: 'admission', state }); },
    };
    export async function openBrowserOwner() {
      const session = {
        logId: 'd'.repeat(64),
        authority: { query: async input => {
          if (input.kind !== 'controllers') return null;
          if (window.__HOLD_AUTHORITY__) await new Promise(resolve => {
            window.__TEST_HOME__.releaseAuthority = () => { window.__HOLD_AUTHORITY__ = false; resolve(); };
          });
          return {epoch:'root',controllers:['a'.repeat(3904)],threshold:1};
        } },
        onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        onStatus(fn) { fn({ extensions: { history: 'current' }, pendingOperations: 0 }); return () => {}; },
        groups: {
          async visibility() { return { canRead: true, everyone: false }; },
        },
        extensions: {
          subscribe(fn) { extListeners.add(fn); return () => extListeners.delete(fn); },
          async call(name, args) {
            if (name === 'admission.remove') { removedKeys.push(args[0]); return { removed: args[0] }; }
            if (name === 'admission.state') { return { phase: 'admitted', publicKey: 'a'.repeat(3904), members: [], pending: [], invites: [], notices: [], administrator: true, canAdmit: true }; }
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
  return result.outputFiles[0].text;
}

test('Home Tendril Dashboard renders cleanly at desktop & phone widths in light & dark themes with Steward exit, merged pages, and in-place bounce confirm', { timeout: 120_000 }, async t => {
  const bundleJs = await buildMockedHomeBundle();
  const indexHtml = (await readFile(join(homeDir, 'index.html'), 'utf8')).replaceAll('{{title}}', 'My Home');
  let steward = { attached: true, onLog: true, id: 'steward', kind: 'steward', publicKey: 'c'.repeat(3904), label: 'Tendriller Cloud Steward', config: { mode: 'exit-after-first' } };
  let stewardExited = false;

  const mockManifestText = JSON.stringify({
    format: 'tendriller-home-bundle/v1',
    version: '0.3.0-rc.18',
    sourceCommit: 'f'.repeat(40),
    bundleHash: '9'.repeat(64),
    entry: 'index.html',
    files: [],
  });
  const mockManifestHash = createHash('sha256').update(mockManifestText).digest('hex');

  // Home and the capability-image service deliberately use different origins.
  const iconServer = createServer((req, res) => {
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
      res.end(indexHtml);
      return;
    }
    if (url.pathname === '/page.mjs') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      res.end(bundleJs);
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
    if (url.pathname === '/_tendril/participants/steward') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(steward));
      return;
    }
    if (url.pathname === '/_tendril/participants/steward/exit' && req.method === 'POST') {
      stewardExited = true;
      steward = { attached: false, onLog: false };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ exited: true, removedKeys: true }));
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
          limits: { activePages: 25, agents: 10, storageBytes: 1073741824, mcpCallsPerMonth: 10000, relayMsPerMonth: 36000000 },
          usage: { active_pages: 2, agents: 1, storageBytes: 204800, mcpCalls: 42, relayMs: 60000 },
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
        archived: [{ id: 'arch00000001', name: 'Old Draft' }],
        shared: [{ id: 'shrd00000001', name: 'Shared Board', open_url: 'https://tendriller.dev/auth/page?tendril=shrd00000001&bare=1' }],
        agents: [{ id: 'ag_1', handle: 'review-pilot', bio: 'Reviews PRs', grants: 2 }],
        grants: { note00000001: ['ag_1'] },
      }));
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

  for (const [label, viewport, colorScheme] of [
    ['desktop-light', { width: 1280, height: 900 }, 'light'],
    ['phone-dark', { width: 390, height: 844 }, 'dark'],
  ]) {
    const context = await browser.newContext({ viewport, colorScheme });
    const page = await context.newPage();
    await page.addInitScript(() => { window.__HOLD_AUTHORITY__ = true; });
    const errors = [];
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
    page.on('pageerror', err => errors.push(err.message));
    // Fail loudly if window.confirm/alert/prompt is ever called!
    page.on('dialog', dialog => { errors.push(`Unexpected browser dialog: ${dialog.message()}`); void dialog.dismiss(); });

    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.waitForSelector('text=Project Roadmap', {timeout: 5000});
    assert.equal(await page.evaluate(() => typeof window.__TEST_HOME__.releaseAuthority), 'function', `${label}: access panel is still waiting while pages are usable`);
    await page.evaluate(() => window.__TEST_HOME__.releaseAuthority());

    const pageIcon = page.locator('a.ds-item:has-text("Project Roadmap") .ds-item-icon img');
    assert.equal(await pageIcon.getAttribute('src'), new URL('/_tendril/icon-blob/roadmap/authored', iconServiceOrigin).href, `${label}: icon uses service origin, not Home path`);
    await pageIcon.evaluate(img => img.decode());
    assert.equal(await pageIcon.evaluate(img => img.naturalWidth), 64, `${label}: published image renders`);
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('text=Project Roadmap', {timeout: 5000});
    await page.evaluate(() => window.__TEST_HOME__.releaseAuthority());
    await pageIcon.evaluate(img => img.decode());
    assert.equal(await pageIcon.evaluate(img => img.naturalWidth), 64, `${label}: image survives reload`);

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
    assert.equal(overflow, false, `${label}: no horizontal overflow`);

    await page.evaluate(()=>{location.hash='#/system/devices';});
    await page.getByRole('heading',{name:'Access to connected pages',exact:true}).waitFor();
    assert.equal(await page.getByRole('button',{name:'Open authority',exact:true}).count(),0,'membership and connected access share one screen');
    assert.equal(await page.getByRole('button',{name:'Set up Home recovery',exact:true}).isVisible(),true,'Home offers full recovery even without passkey support');
    assert.equal(await page.locator('.passkey-unlock').getAttribute('data-passkey'),'home-recovery','Home uses its full-management recovery flow');
    assert.equal(await page.getByText('Open this page instantly on new devices',{exact:true}).count(),0,'Home does not offer a parallel page-only passkey flow');
    assert.equal(await page.getByLabel('Import an access request').isVisible(),false,'routine access does not require JSON');
    await page.locator('dialog[open]').evaluate(async node=>{await Promise.all(node.getAnimations().map(animation=>animation.finished.catch(()=>{})));});
    if(process.env.UX_SCREENSHOT_DIR) await page.screenshot({path:join(process.env.UX_SCREENSHOT_DIR,`home-access-${label}.png`)});
    await page.getByRole('heading',{name:'Access to connected pages',exact:true}).scrollIntoViewIfNeeded();
    if(process.env.UX_SCREENSHOT_DIR) await page.screenshot({path:join(process.env.UX_SCREENSHOT_DIR,`home-requests-${label}.png`)});
    await page.evaluate(()=>{location.hash='';});
    await page.getByRole('heading',{name:'Access to connected pages',exact:true}).waitFor({state:'hidden'});

    if (label === 'desktop-light') {
      // 1. Verify Cloud Steward exit-after-first banner & sovereign removal flow
      await page.waitForSelector('text=Cloud Steward admitted this browser');
      await page.click('[data-action="exit-steward-banner"]');
      // In-place confirmation warning must clearly explain peer-only admittance!
      await page.waitForSelector('text=no server-assisted admittance');
      await page.click('.ds-confirm button:has-text("Remove Cloud Steward")');
      await page.waitForSelector('text=Cloud Steward removed');
      assert.equal(stewardExited, true, 'called /_tendril/participants/steward/exit');
      const removed = await page.evaluate(() => window.__TEST_HOME__.removedKeys);
      assert.deepEqual(removed, ['c'.repeat(3904)], 'browser removed Steward publicKey from $admission');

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

      // 1b. Click ⋯ manage button on Project Roadmap card -> opens pageSheet with Instant unlock, Agent grants, Subdomain editor, Share & Delete
      await page.click('li:has-text("Project Roadmap") [data-action="manage-page"]');
      await page.waitForSelector('dialog[open] button:has-text("Enable instant unlock")');
      await page.waitForSelector('dialog[open] :text("Connected agents for this page")');
      await page.waitForSelector('dialog[open] input[aria-label="Named subdomain"]');
      await page.waitForSelector('dialog[open] [data-action="delete-page"]');
      await page.waitForSelector('dialog[open] summary:has-text("Share & invite someone")');
      await page.waitForSelector('dialog[open] summary:has-text("Move to team")');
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
      assert.equal(await page.evaluate(() => window.__TEST_HOME__.templateReads.every(read => read.commit === 'abc123')), true, 'all manifest reads remain pinned to the same commit');

      // 4. Switch to Device access tab -> badge reflects Peer-only E2EE after removal + re-attach CTA + Version history & rollback card
      await page.click('button[role="tab"]:has-text("Device access")');
      await page.waitForSelector('text=Peer-only E2EE');
      await page.waitForSelector('[data-action="reattach-steward"]');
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
      assert.equal(await page.locator('a[href$="/dashboard/recovery?reason=locked"]').count(), 1, 'links to /dashboard/recovery');

      // 6. Waiting-for-admission lockout state surfaces direct /dashboard/recovery?reason=locked link!
      await page.evaluate(() => window.__TEST_HOME__.emitAdmission({ phase: 'waiting-admission', publicKey: 'a'.repeat(64), members: [], pending: [], invites: [], notices: [] }));
      await page.waitForSelector('text=Waiting for access to your Home');
      const recHref = await page.getAttribute('[data-action="home-recovery-link"]', 'href');
      assert.ok(recHref?.includes('/dashboard/recovery?reason=locked'), `expected recovery link, got ${recHref}`);
      await page.evaluate(() => window.__TEST_HOME__.emitAdmission({ phase: 'admitted', publicKey: 'a'.repeat(64), members: [], pending: [], invites: [], notices: [], administrator: true, canAdmit: true }));
    }

    // A failed image keeps the card usable and displays the deterministic letter avatar fallback.
    await pageIcon.dispatchEvent('error');
    assert.equal((await page.locator('a.ds-item:has-text("Project Roadmap") .ds-item-icon').innerText()).trim(), 'P');
    assert.deepEqual(errors, [], `${label}: zero console/page/dialog errors`);
    await context.close();
  }
});
