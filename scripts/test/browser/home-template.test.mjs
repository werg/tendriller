// Real Playwright Chromium verification of the Home Tendril Dashboard (`docs/tutorial/templates/home/`):
// verifies desktop (1280x900) and phone (390x844) layouts in light & dark themes, merged account +
// encrypted pages, + Link page (zero raw hex ID field), Cloud Steward exit banner & warning confirm,
// Agents & Account tab, Template Library tab, and in-place #home-admit= bounce confirmation.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { build } from 'esbuild';
import { chromium } from '@playwright/test';

const root = resolve(import.meta.dirname, '../../..');
const homeDir = join(root, 'docs/tutorial/templates/home');
const sdkDir = join(root, 'dist/sdk');
const kitDir = join(root, 'docs/tutorial/shared');

async function buildMockedHomeBundle() {
  const sdkPkg = JSON.parse(await readFile(join(sdkDir, 'package.json'), 'utf8'));
  // Keep the public export map while exercising the current template helpers.
  const kitPkg = JSON.parse(await readFile(join(root, 'dist/kit/package.json'), 'utf8'));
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
      emitAdmission(state) { for (const fn of extListeners) fn({ topic: 'admission', state }); },
    };
    export async function openBrowserOwner() {
      const session = {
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
          if (topic === 'directory') {
            const arr = [...links.values()];
            const folders = [...new Set(arr.map(l => l.folder || 'General'))];
            return { value: { links: arr, folders } };
          }
          if (topic === 'homeRecovery') {
            if (args?.list) return { value: [] };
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
          return { commitSha: 'abc123', files: [{ path: 'templates/notes-pro/template.json' }] };
        },
        async read() {
          return { bytes: new TextEncoder().encode(JSON.stringify({ name: 'notes-pro', title: 'Notes Pro', version: '1.2.0', description: 'Private encrypted notes starter.', tags: ['notes'] })) };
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
  const pagePath = '/s/home-owner/', publicationPath = `${pagePath}_publications/7/`;
  const indexHtml = (await readFile(join(homeDir, 'index.html'), 'utf8')).replaceAll('{{title}}', 'My Home')
    .replace('<head>', `<head><base href="${publicationPath}">`);
  let steward = { attached: true, onLog: true, id: 'steward', kind: 'steward', publicKey: 'c'.repeat(3904), label: 'Tendriller Cloud Steward', config: { mode: 'exit-after-first' } };
  let stewardExited = false;
  let serviceOrigin = 'https://tendriller.dev';
  const apiRequests = [];
  const bulkRequests = [];
  let releaseBulk;
  let receiveBulk;
  const bulkReceived = new Promise(resolve => { receiveBulk = resolve; });

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname.includes('/_tendril/')) apiRequests.push({ path: url.pathname, method: req.method });
    // Published assets resolve through <base>; live account/participant APIs must not.
    if (url.pathname.startsWith(`${pagePath}_tendril/`)) url.pathname = '/' + url.pathname.slice(pagePath.length);
    if (url.pathname === pagePath || url.pathname === `${pagePath}index.html`) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(indexHtml);
      return;
    }
    if (url.pathname === `${publicationPath}page.mjs`) {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      res.end(bundleJs);
      return;
    }
    if (url.pathname === `${publicationPath}configuration.json`) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ applicationId: 'a'.repeat(64), page_url: `http://127.0.0.1:${server.address().port}${pagePath}`,
        params: { title: 'My Home', scope: 'account' } }));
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
        serviceOrigin,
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
        pages: [
          {
            id: 'note00000001',
            name: 'Project Roadmap',
            pinned: true,
            last_active_at: Date.now(),
            grants: ['ag_1'],
            summary: {
              name: 'Project Roadmap',
              log_id: 'd'.repeat(64),
              version: 3,
              agents: 1,
              bytes: 204800,
              subdomain: 'roadmap',
              bare_url: 'https://roadmap.tendriller.site/',
              open_url: 'https://tendriller.dev/auth/page?tendril=note00000001',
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
    if (url.pathname === '/_tendril/account/pages/bulk' && req.method === 'POST') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => {
        const request = JSON.parse(body);
        bulkRequests.push(request);
        const reply = () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ action: request.action, results: request.ids.map((id, index) => ({
            id, ok: bulkRequests.length === 1 && index === 0,
            ...(bulkRequests.length === 1 && index === 0 ? {} : { error: { code: 'denied', message: 'This page needs owner approval.' } }),
          })) }));
        };
        if (bulkRequests.length === 1) { releaseBulk = reply; receiveBulk(); }
        else reply();
      });
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });

  const browser = await chromium.launch({ headless: true, executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH || undefined });
  t.after(() => browser.close());
  const baseUrl = `http://127.0.0.1:${server.address().port}${pagePath}`;

  for (const [label, viewport, colorScheme] of [
    ['desktop-light', { width: 1280, height: 900 }, 'light'],
    ['phone-dark', { width: 390, height: 844 }, 'dark'],
  ]) {
    const context = await browser.newContext({ viewport, colorScheme });
    const page = await context.newPage();
    const errors = [];
    page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
    page.on('pageerror', err => errors.push(err.message));
    // Fail loudly if window.confirm/alert/prompt is ever called!
    page.on('dialog', dialog => { errors.push(`Unexpected browser dialog: ${dialog.message()}`); void dialog.dismiss(); });

    const overview = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/_tendril/account/overview'));
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    assert.equal((await overview).status(), 200, 'Home reads its live account API outside the immutable publication');
    assert.equal(await page.evaluate(() => new URL(document.baseURI).pathname), publicationPath);
    await page.waitForSelector('text=Project Roadmap');

    const initialTheme = colorScheme === 'dark' ? 'dark' : 'light';
    const chosenTheme = initialTheme === 'dark' ? 'light' : 'dark';
    await page.getByRole('button', { name: `Switch to ${chosenTheme} mode`, exact: true }).click();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), chosenTheme);
    assert.equal(await page.evaluate(() => localStorage.getItem('tendriller-theme')), chosenTheme);
    await page.reload({ waitUntil: 'networkidle' });
    await page.waitForSelector('text=Project Roadmap');
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), chosenTheme, 'chosen theme survives a reload');
    await page.getByRole('button', { name: `Switch to ${initialTheme} mode`, exact: true }).click();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), initialTheme);

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1);
    assert.equal(overflow, false, `${label}: no horizontal overflow`);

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
      assert.ok((await page.locator('a[href="https://tendriller.dev/"]').count()) >= 2, 'links back to Tendriller.dev homepage in nav & footer');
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
      await page.keyboard.press('Escape');

      // The service can return HTTP 200 with mixed per-page outcomes. Freeze the
      // exact choices during confirmation/request, and retain only failed work.
      const bulk = page.locator('details').filter({ has: page.locator('summary').filter({ hasText: 'Bulk manage pages' }) });
      await bulk.locator('summary').click();
      const roadmap = bulk.locator('label').filter({ hasText: 'Project Roadmap' }).locator('input');
      const stack = bulk.locator('label').filter({ hasText: 'Tendriller Stack' }).locator('input');
      await roadmap.check();
      await stack.check();
      await bulk.getByLabel('Bulk page action').selectOption('delete');
      await bulk.getByRole('button', { name: 'Apply', exact: true }).click();
      assert.equal(await roadmap.isDisabled(), true, 'selection is locked during confirmation');
      assert.equal(await bulk.getByLabel('Bulk page action').isDisabled(), true);
      await bulk.getByRole('button', { name: 'Delete 2', exact: true }).click();
      await bulkReceived;
      assert.deepEqual(bulkRequests, [{ action: 'delete', ids: ['note00000001', 'znmjvcxlma46'], confirm: 'DELETE' }]);
      assert.equal(await bulk.getByRole('button', { name: 'Apply', exact: true }).isDisabled(), true);
      await bulk.getByRole('button', { name: 'Apply', exact: true }).evaluate(button => button.dispatchEvent(new MouseEvent('click', { bubbles: true })));
      assert.equal(await bulk.locator('.ds-confirm').count(), 0, 'pending work cannot start a second confirmation or request');
      releaseBulk();
      await bulk.getByRole('status').filter({ hasText: 'This page needs owner approval.' }).waitFor();
      assert.match(await bulk.getByRole('status').textContent(), /Project Roadmap: Applied “delete”/u);
      assert.match(await bulk.getByRole('status').textContent(), /Tendriller Stack: Not applied/u);
      assert.equal(await roadmap.isChecked(), false, 'successful page is not selected for retry');
      assert.equal(await stack.isChecked(), true, 'failed page remains selected');
      assert.equal(await bulk.getByLabel('Bulk page action').inputValue(), 'delete');
      assert.equal(bulkRequests.length, 1);

      // Single-page controls use the same per-item result contract.
      await page.click('li:has-text("Project Roadmap") [data-action="manage-page"]');
      await page.getByRole('dialog').getByRole('button', { name: 'Unpin', exact: true }).click();
      await page.locator('.ds-toast').filter({ hasText: 'This page needs owner approval.' }).waitFor();
      assert.equal(await page.getByRole('dialog').isVisible(), true, 'a failed single-page action keeps its details open');
      assert.equal(await page.getByRole('dialog').getByRole('button', { name: 'Unpin', exact: true }).isDisabled(), false);
      assert.equal(await page.locator('.ds-toast').filter({ hasText: 'Unpinned page' }).count(), 0);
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
      await page.waitForSelector('text=Notes Pro');

      // 4. Switch to Device access tab -> badge reflects Peer-only E2EE after removal + re-attach CTA
      await page.click('button[role="tab"]:has-text("Device access")');
      await page.waitForSelector('text=Peer-only E2EE');
      await page.waitForSelector('[data-action="reattach-steward"]');

      // 5. Switch to Account & billing tab -> Usage meters, Billing, Domains, @review-pilot, Acme Home, Sign out, /dashboard/recovery
      await page.click('button[role="tab"]:has-text("Account & billing")');
      await page.waitForSelector('text=Usage & Quotas');
      await page.waitForSelector('text=Plan & Billing');
      await page.waitForSelector('text=Domains & Subdomains');
      await page.waitForSelector('text=@review-pilot');
      await page.waitForSelector('text=Acme Home');
      await page.waitForSelector('[data-action="account-sign-out"]');
      assert.equal(await page.locator('a[data-action="account-sign-out"]').getAttribute('href'), 'https://tendriller.dev/auth/logout', 'account sign-out navigates to service confirmation');
      assert.equal(await page.locator('form[action$="/auth/logout"]').count(), 0, 'Home never submits account logout across origins');
      assert.equal(await page.locator('a[href$="/dashboard/recovery?reason=locked"]').count(), 1, 'links to /dashboard/recovery');

      // 6. Waiting-for-admission lockout state surfaces direct /dashboard/recovery?reason=locked link!
      await page.evaluate(() => window.__TEST_HOME__.emitAdmission({ phase: 'waiting-admission', publicKey: 'a'.repeat(64), members: [], pending: [], invites: [], notices: [] }));
      await page.waitForSelector('text=Waiting for access to your Home');
      const recHref = await page.getAttribute('[data-action="home-recovery-link"]', 'href');
      assert.ok(recHref?.includes('/dashboard/recovery?reason=locked'), `expected recovery link, got ${recHref}`);
      await page.evaluate(() => window.__TEST_HOME__.emitAdmission({ phase: 'admitted', publicKey: 'a'.repeat(64), members: [], pending: [], invites: [], notices: [], administrator: true, canAdmit: true }));
    }

    assert.deepEqual(errors, [], `${label}: zero console/page/dialog errors`);
    await context.close();
  }
  // Without a service origin the recovery fallback still belongs to the live
  // page API, not the immutable publication selected by the document's <base>.
  serviceOrigin = '';
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  await page.goto(baseUrl, { waitUntil: 'networkidle' });
  await page.waitForSelector('text=Project Roadmap');
  await page.evaluate(() => window.__TEST_HOME__.emitAdmission({ phase: 'waiting-admission', publicKey: 'a'.repeat(3904), members: [], pending: [], invites: [], notices: [] }));
  await page.waitForSelector('[data-action="home-recovery-link"]');
  assert.equal(await page.getAttribute('[data-action="home-recovery-link"]', 'href'), `${baseUrl}_tendril/recovery?reason=locked`);

  // The ten-second boot recovery timer can run before configuration arrives.
  // Keep the real timer and delay only that response; recovery must still use
  // the opened /s/ link rather than the immutable publication or a missing base.
  const slowContext = await browser.newContext();
  t.after(() => slowContext.close());
  const slowPage = await slowContext.newPage();
  const bootError = new Promise((_, reject) => slowPage.on('pageerror', reject));
  let releaseConfiguration;
  const configurationGate = new Promise(resolve => { releaseConfiguration = resolve; });
  await slowPage.route('**/configuration.json', async route => { await configurationGate; await route.continue(); });
  try {
    await slowPage.goto(baseUrl, { waitUntil: 'commit' });
    await Promise.race([slowPage.waitForSelector('[data-action="home-recovery-link"]', { timeout: 15_000 }), bootError]);
    assert.equal(await slowPage.getAttribute('[data-action="home-recovery-link"]', 'href'), `${baseUrl}_tendril/recovery?reason=boot`);
  } finally {
    releaseConfiguration();
  }
  await slowPage.waitForSelector('text=Project Roadmap');
  assert(apiRequests.every(({ path }) => path.startsWith(`${pagePath}_tendril/`)), 'every Home API uses the opened page link');
  assert(apiRequests.some(({ path, method }) => path === `${pagePath}_tendril/participants/steward/exit` && method === 'POST'));
});
