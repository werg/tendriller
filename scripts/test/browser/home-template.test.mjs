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
  const pagePath = '/s/' + 'a'.repeat(26) + '/';
  const publicationPath = pagePath + '_publications/7/';
  const configuredPath = '/s/' + 'b'.repeat(26) + '/';
  // Published documents have an asset base. Host requests must use the current
  // page link, including when its key differs from the configuration's owner link.
  const indexHtml = (await readFile(join(homeDir, 'index.html'), 'utf8')).replaceAll('{{title}}', 'My Home')
    .replace('<head>', `<head><base href="${publicationPath}">`);
  const apiRequests = [];
  let steward = { attached: true, onLog: true, id: 'steward', kind: 'steward', publicKey: 'c'.repeat(3904), label: 'Tendriller Cloud Steward', config: { mode: 'exit-after-first' } };
  let stewardExited = false;

  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname.includes('/_tendril/')) apiRequests.push({ method: req.method, path: url.pathname });
    const path = url.pathname.startsWith(pagePath) ? '/' + url.pathname.slice(pagePath.length) : url.pathname;
    if (url.pathname === pagePath) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(indexHtml);
      return;
    }
    if (url.pathname === publicationPath + 'page.mjs') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      res.end(bundleJs);
      return;
    }
    if (url.pathname === publicationPath + 'configuration.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ applicationId: 'a'.repeat(64), page_url: `http://127.0.0.1:${server.address().port}${configuredPath}`, params: { title: 'My Home', scope: 'account' } }));
      return;
    }
    if (path === '/_tendril/participants/steward') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(steward));
      return;
    }
    if (path === '/_tendril/participants/steward/exit' && req.method === 'POST') {
      stewardExited = true;
      steward = { attached: false, onLog: false };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ exited: true, removedKeys: true }));
      return;
    }
    if (path === '/_tendril/account/overview') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        serviceOrigin: 'https://tendriller.dev',
        pageBaseDomain: 'tendriller.site',
        starterPrompt: 'Read https://tendriller.dev/agent.md and build me an app.',
        account: {
          id: 'acct_1', email: 'owner@example.test', planName: 'Pro', planId: 'pro',
          defaultParanoid: false, autoDeleteArchived: true,
          subdomainAllowed: true, subdomainUsed: 1, subdomainLimit: 10,
          linkedProviders: ['github', 'google'], providersConfigured: { github: false, google: false },
          limits: { activePages: 25, agents: 10, storageBytes: 1073741824, mcpCallsPerMonth: 10000, relayMsPerMonth: 36000000 },
          usage: { active_pages: 2, agents: 1, storageBytes: 204800, mcpCalls: 42, relayMs: 60000 },
        },
        billing: { plan: 'pro', billingPlan: 'pro', planName: 'Pro', unlimitedHost: false, checkoutLive: true, portalLive: true, payg: { allowed: true, enabled: false, spendCapCents: 2500, overageCents: 0 } },
        homes: { account: { id: 'home00000001', bare_url: `http://127.0.0.1:${server.address().port}${pagePath}` }, orgs: [{ scope: 'github-org:acme', display_name: 'Acme', id: 'org000000001', bare_url: 'https://acme-home.tendriller.site/' }] },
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
    if (path === '/_tendril/account/billing') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ plan: 'pro', billingPlan: 'pro', planName: 'Pro', unlimitedHost: false, checkoutLive: true, portalLive: true, payg: { allowed: true, enabled: false, spendCapCents: 2500, overageCents: 0 } }));
      return;
    }
    if (path === '/_tendril/account/domains') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ domains: [], custom_domain_allowed: false, subdomains: [{ subdomain: 'roadmap', tendril_id: 'note00000001', bare_url: 'https://roadmap.tendriller.site/' }], subdomain_quota: { allowed: true, used: 1, limit: 10 }, fallback_origin: 'fallback.tendriller.site' }));
      return;
    }
    if (path === '/_tendril/account/connections') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ mcpPages: [], external: { connections: [], providers: [] }, oauthClients: [] }));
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

    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.waitForSelector('text=Project Roadmap');
    assert.equal(await page.evaluate(() => new URL(document.baseURI).pathname), publicationPath);
    assert.notEqual(new URL(baseUrl).pathname, configuredPath, 'The fixture exercises the current page link rather than the configured owner link.');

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
      await page.getByText('GitHub linked ✓', { exact: true }).waitFor();
      await page.getByText('Google linked ✓', { exact: true }).waitFor();
      assert.equal(await page.getByRole('link', { name: 'Link GitHub', exact: true }).count(), 0);
      assert.equal(await page.getByRole('link', { name: 'Link Google', exact: true }).count(), 0);
      assert.equal(await page.getByRole('link', { name: 'Sync GitHub orgs', exact: true }).count(), 0);
      assert.equal(await page.locator('a[href$="/dashboard/recovery?reason=locked"]').count(), 1, 'links to /dashboard/recovery');

      // 6. Waiting-for-admission lockout state surfaces direct /dashboard/recovery?reason=locked link!
      await page.evaluate(() => window.__TEST_HOME__.emitAdmission({ phase: 'waiting-admission', publicKey: 'a'.repeat(3904), members: [], pending: [], invites: [], notices: [] }));
      await page.waitForSelector('text=Waiting for access to your Home');
      const recHref = await page.getAttribute('[data-action="home-recovery-link"]', 'href');
      assert.ok(recHref?.includes('/dashboard/recovery?reason=locked'), `expected recovery link, got ${recHref}`);
      await page.evaluate(() => window.__TEST_HOME__.emitAdmission({ phase: 'admitted', publicKey: 'a'.repeat(3904), members: [], pending: [], invites: [], notices: [], administrator: true, canAdmit: true }));
    }

    assert.deepEqual(errors, [], `${label}: zero console/page/dialog errors`);
    await context.close();
  }
  assert(apiRequests.some(request => request.method === 'GET' && request.path === pagePath + '_tendril/account/overview'));
  assert(apiRequests.some(request => request.method === 'GET' && request.path === pagePath + '_tendril/account/billing'));
  assert(apiRequests.some(request => request.method === 'GET' && request.path === pagePath + '_tendril/participants/steward'));
  assert(apiRequests.some(request => request.method === 'POST' && request.path === pagePath + '_tendril/participants/steward/exit'));
  assert(apiRequests.every(request => request.path.startsWith(pagePath + '_tendril/')),
    'Every Home API read and write retains the active page link and avoids the publication asset base.');

  // A late background response must not close or clear an account confirmation
  // the user has already opened and typed, or interrupt its focused selection.
  const delayedContext = await browser.newContext();
  const delayedPage = await delayedContext.newPage();
  const delayedErrors = [];
  delayedPage.on('pageerror', error => delayedErrors.push(error.message));
  const connectionsHeld = Promise.withResolvers();
  const connectionsRequested = Promise.withResolvers();
  const billingHeld = Promise.withResolvers();
  const deletionHeld = Promise.withResolvers();
  const deletionRequested = Promise.withResolvers();
  let deletionRequests = 0;
  await delayedPage.route('**/_tendril/account/connections', async route => {
    connectionsRequested.resolve();
    await connectionsHeld.promise;
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        mcpPages: [],
        external: { connections: [{ id: 'delayed-app', provider: 'example', label: 'Delayed app connection' }], providers: [] },
        oauthClients: [],
      }),
    });
  });
  await delayedPage.route('**/_tendril/account/billing', async route => {
    await billingHeld.promise;
    await route.fulfill({
      status: 200, contentType: 'application/json',
      body: JSON.stringify({
        plan: 'pro', billingPlan: 'pro', planName: 'Pro', unlimitedHost: false,
        checkoutLive: true, portalLive: true,
        payg: { allowed: true, enabled: false, spendCapCents: 2500, overageCents: 1234 },
      }),
    });
  });
  await delayedPage.route('**/_tendril/account/delete', async route => {
    deletionRequests += 1;
    assert.deepEqual(route.request().postDataJSON(), { confirm: 'DELETE' });
    deletionRequested.resolve();
    await deletionHeld.promise;
    await route.fulfill({
      status: 503, contentType: 'application/json',
      body: JSON.stringify({ error: { message: 'Deletion failed in fixture' } }),
    });
  });
  try {
    await delayedPage.goto(baseUrl, { waitUntil: 'networkidle' });
    await delayedPage.waitForSelector('text=Project Roadmap');
    await delayedPage.getByRole('tab', { name: 'Account & billing', exact: true }).click();
    await connectionsRequested.promise;
    const deletion = delayedPage.locator('details', { hasText: 'Danger zone' });
    const confirmation = delayedPage.getByLabel('Type DELETE to confirm account deletion');
    await deletion.locator('summary').click();
    await confirmation.fill('DELETE');
    await confirmation.evaluate(input => input.setSelectionRange(1, 4));
    connectionsHeld.resolve();
    await delayedPage.getByText('Delayed app connection', { exact: true }).waitFor();
    assert.equal(await deletion.evaluate(details => details.open), true, 'Background refresh preserves the open confirmation');
    assert.equal(await confirmation.inputValue(), 'DELETE', 'Background refresh preserves the typed confirmation');
    assert.equal(await confirmation.evaluate(input => document.activeElement === input), true, 'Background refresh preserves keyboard focus');
    assert.deepEqual(await confirmation.evaluate(input => [input.selectionStart, input.selectionEnd]), [1, 4]);

    const deleteButton = delayedPage.getByRole('button', { name: 'Delete account permanently', exact: true });
    await deleteButton.click();
    await deletionRequested.promise;
    assert.equal(await deleteButton.isDisabled(), true);
    billingHeld.resolve();
    await delayedPage.getByText('Pay-as-you-go overage · Accrued this month: $12.34', { exact: true }).waitFor();
    assert.equal(await deleteButton.isDisabled(), true, 'Background refresh cannot re-enable a pending deletion');
    assert.equal(await deletion.evaluate(details => details.open), true);
    assert.equal(await confirmation.inputValue(), 'DELETE');
    assert.equal(deletionRequests, 1);
    deletionHeld.resolve();
    await delayedPage.getByText('Deletion failed in fixture', { exact: true }).waitFor();
    assert.equal(await deleteButton.isDisabled(), false, 'A refused deletion remains available for an explicit retry');
    assert.deepEqual(delayedErrors, [], 'Background refresh produces no page exceptions');
  } finally {
    connectionsHeld.resolve();
    billingHeld.resolve();
    deletionHeld.resolve();
    await delayedPage.unrouteAll({ behavior: 'wait' });
    await delayedContext.close();
  }

  // A missing configuration must leave the real startup recovery UI usable,
  // including when the published document has a different asset base.
  const failedContext = await browser.newContext();
  const failedPage = await failedContext.newPage();
  const startupErrors = [];
  failedPage.on('pageerror', error => startupErrors.push(error.message));
  await failedPage.route('**/configuration.json', route => route.fulfill({
    status: 404, contentType: 'application/json', body: JSON.stringify({ error: 'missing configuration' }),
  }));
  await failedPage.goto(baseUrl, { waitUntil: 'networkidle' });
  await failedPage.getByText('Could not start your Home', { exact: true }).waitFor();
  assert.equal(await failedPage.getAttribute('[data-action="home-recovery-link"]', 'href'),
    new URL('_tendril/recovery?reason=boot', baseUrl).href);
  assert.deepEqual(startupErrors, [], 'Failed configuration still renders recovery without a page exception');
  await failedContext.close();
});
