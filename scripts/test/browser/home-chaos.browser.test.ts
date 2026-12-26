// Real Chromium Browser UI Chaos Suite for the Home Tendril Dashboard (`docs/tutorial/templates/home/page.mjs`):
// Exercises hostile XSS payloads, offline/500/429 host-bridge faults, corrupted & untrusted
// `#home-admit=` / `#/page/` / `#/system/` hashes, rapid tab + sheet + onChange storms,
// and a phone-width overflow check.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join, resolve } from 'node:path';
import { build } from '../../lib/esbuild.ts';
import type { PackageManifest } from '../../lib/package-exports.ts';
import { chromium } from '@playwright/test';

interface ChaosWindow extends Window {
  __CHAOS_HOME__: {
    burst: (n?: number) => void;
    emitAdmission: (state: unknown) => void;
  };
  __XSS?: number;
}

const root = resolve(import.meta.dirname, '../../..');
const homeDir = join(root, 'docs/tutorial/templates/home');
const sdkDir = join(root, 'dist/sdk');
const kitDir = join(root, 'dist/kit');

async function buildChaosHomeBundle(): Promise<string> {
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
    const links = new Map([
      ['enc-offline-1', {
        id: 'enc-offline-1',
        slug: 'offline-journal',
        title: 'Offline Encrypted Journal <img src=x onerror="window.__XSS=1">',
        url: 'https://journal.tendriller.site/',
        origin: 'https://journal.tendriller.site',
        log_id: 'a'.repeat(64),
        folder: 'Personal <script>window.__XSS=1</script>',
        notes: '<b>Not HTML</b> <img src=x onerror="window.__XSS=1">',
        pinned: 1,
        updated_at: Date.now(),
      }],
    ]);
    const listeners = new Set();
    const extListeners = new Set();
    window.__CHAOS_HOME__ = {
      burst(n = 15) {
        for (let i = 0; i < n; i++) {
          links.set('burst-' + (i % 5), {
            id: 'burst-' + (i % 5),
            slug: 'burst-' + (i % 5),
            title: 'Burst Page ' + i,
            url: 'https://burst-' + (i % 5) + '.tendriller.site/',
            origin: 'https://burst-' + (i % 5) + '.tendriller.site',
            log_id: '',
            folder: i % 2 === 0 ? 'Projects' : 'General',
            notes: 'rev ' + i,
            pinned: 0,
            updated_at: Date.now() + i,
          });
          for (const fn of listeners) fn();
        }
      },
      emitAdmission(state) { for (const fn of extListeners) fn({ topic: 'admission', state }); },
    };
    export async function openBrowserOwner() {
      const session = {
        onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
        onStatus(fn) { fn({ extensions: { history: 'current' }, pendingOperations: 0 }); return () => {}; },
        groups: { async visibility() { return { canRead: true, everyone: false }; } },
        extensions: {
          subscribe(fn) { extListeners.add(fn); return () => extListeners.delete(fn); },
          async call(name) {
            if (name === 'admission.state') {
              return { phase: 'admitted', publicKey: 'a'.repeat(3904), members: [], keyrings: [], pending: [], invites: [], notices: [], administrator: true, canAdmit: true };
            }
            // Trusted contacts: none yet, and no recovery request on this Home.
            if (name === 'homeGuardians.status') return { contacts: [], incoming: [], guarding: [], recovery: null, helper: null };
            return {};
          },
        },
        async command(name, input) {
          if (name === 'upsertLink') links.set(input.id, { ...input, log_id: input.logId || '', updated_at: Date.now() });
          else if (name === 'removeLink') links.delete(input.id);
          for (const fn of listeners) fn();
          return { ok: true };
        },
        async query(topic) {
          if (topic === 'directory') {
            const arr = [...links.values()];
            const folders = [...new Set(arr.map(l => l.folder || 'General'))];
            return { value: { links: arr, folders } };
          }
          if (topic === 'homeAccess') return { value: [] };
          return { value: null };
        },
      };
      return { session };
    }
  `;
  const mockSource = `
    export function createSourceRepo() {
      return {
        async tree() { return { commitSha: 'abc', files: [{ path: 'templates/xss-tpl/template.json' }] }; },
        async read() {
          return {
            bytes: new TextEncoder().encode(JSON.stringify({
              name: 'xss-tpl',
              title: 'Tpl <img src=x onerror="window.__XSS=1">',
              version: '1.0.0',
              description: '<script>window.__XSS=1</script>Safe text description.',
              tags: ['<b>tag</b>'],
            })),
          };
        },
      };
    }
  `;
  const result = await build({
    entryPoints: [join(homeDir, 'page.ts')],
    bundle: true,
    write: false,
    format: 'esm',
    target: 'es2022',
    plugins: [{
      name: 'mock-chaos-home',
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

test('Home browser UI chaos: survives XSS payloads, 500/429/offline host-bridge faults, corrupted hashes, and rapid tab/sheet/onChange storms', { timeout: 120_000 }, async t => {
  const bundleJs = await buildChaosHomeBundle();
  const baseHtml = (await readFile(join(homeDir, 'index.html'), 'utf8')).replaceAll('{{title}}', 'Chaos Home');
  // Mirror live Tendriller production HTML, which injects `<base href="/s/<key>/_publications/1/">`!
  const indexHtml = baseHtml.replace('<head>', '<head><base href="/s/testkey/_publications/1/"><script>window.tendril={identity:{base:"/s/testkey/"}};</script>');
  let faultMode: 'healthy' | '500' | '429' | 'drop' = 'healthy';

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    // Reject any leaked `/_publications/1/_tendril/...` fetch (this was the exact production bug!)
    if (url.pathname.includes('/_publications/') && url.pathname.includes('/_tendril/')) {
      res.writeHead(404);
      res.end('Leaked _tendril fetch under _publications base!');
      return;
    }
    const p = url.pathname.replace(/^\/s\/testkey(?:\/_publications\/1)?/, '') || '/';
    if (p === '/' || p === '/index.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(indexHtml);
      return;
    }
    if (p === '/page.mjs') {
      res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' });
      res.end(bundleJs);
      return;
    }
    if (p === '/configuration.json') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        applicationId: 'b'.repeat(64),
        homeSetup: { format: 'tendriller-home-setup/v1', kind: 'personal', scope: 'account', pageId: 'chaos', applicationId: 'b'.repeat(64) },
        params: { title: 'Chaos Home', scope: 'account' },
      }));
      return;
    }
    if (p.startsWith('/_tendril/')) {
      if (faultMode === 'drop') { req.socket.destroy(); return; }
      if (faultMode === '500') {
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'internal', message: 'Simulated host outage' } }));
        return;
      }
      if (faultMode === '429') {
        res.writeHead(429, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'rate_limited', message: 'Slow down' } }));
        return;
      }
    }
    if (p === '/_tendril/account/overview') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        serviceOrigin: 'https://tendriller.dev',
        pageBaseDomain: 'tendriller.site',
        starterPrompt: 'Read https://tendriller.dev/agent.md',
        account: {
          id: 'acct_chaos', email: 'chaos@example.test', planName: 'Pro', planId: 'pro',
          defaultParanoid: false, autoDeleteArchived: true,
          subdomainAllowed: true, subdomainUsed: 1, subdomainLimit: 10,
          linkedProviders: ['github'], providersConfigured: { github: true, google: true },
          limits: { activePages: 25, agents: 10, storageBytes: 1073741824, mcpCallsPerMonth: 10000 },
          usage: { active_pages: 2, agents: 1, storageBytes: 1024, mcpCalls: 0 },
        },
        billing: { plan: 'pro', billingPlan: 'pro', planName: 'Pro', unlimitedHost: false, checkoutLive: true, portalLive: true, payg: { allowed: true, enabled: false, spendCapCents: 2500, overageCents: 0 } },
        broadcasts: [{ title: 'Notice <img src=x onerror="window.__XSS=1">', body: '<script>window.__XSS=1</script>Safe' }],
        notices: [{ kind: 'info', tendril_id: null, reason: '<img src=x onerror="window.__XSS=1">', created_at: Date.now() }],
        homes: {
          account: { id: 'home00000001', bare_url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` },
          orgs: [{ scope: 'github-org:xss', display_name: 'Org <img src=x onerror="window.__XSS=1">', id: 'org000000001', bare_url: 'https://org.tendriller.site/' }],
        },
        pages: [{
          id: 'note00000001',
          name: 'Host Page <img src=x onerror="window.__XSS=1">',
          pinned: false,
          last_active_at: Date.now(),
          grants: ['ag_1'],
          summary: {
            name: 'Host Page <img src=x onerror="window.__XSS=1">',
            log_id: 'd'.repeat(64),
            version: 1,
            agents: 1,
            bytes: 1024,
            subdomain: 'host-page',
            bare_url: 'https://host-page.tendriller.site/',
            open_url: 'https://tendriller.dev/auth/page?tendril=note00000001',
          },
        }],
        archived: [],
        shared: [{ id: 'shrd00000001', name: 'Shared <script>window.__XSS=1</script>', open_url: 'https://tendriller.dev/auth/page?tendril=shrd00000001&bare=1' }],
        agents: [{ id: 'ag_1', handle: 'chaos-bot', bio: '<img src=x onerror="window.__XSS=1">', grants: 1 }],
        grants: { note00000001: ['ag_1'] },
      }));
      return;
    }
    if (p === '/_tendril/account/billing') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ plan: 'pro', billingPlan: 'pro', planName: 'Pro', unlimitedHost: false, checkoutLive: true, portalLive: true, payg: { allowed: true, enabled: false, spendCapCents: 2500, overageCents: 0 } }));
      return;
    }
    if (p === '/_tendril/account/domains') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ domains: [], custom_domain_allowed: false, subdomains: [], subdomain_quota: { allowed: true, used: 0, limit: 10 }, fallback_origin: 'fallback.tendriller.site' }));
      return;
    }
    if (p === '/_tendril/account/connections') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ mcpPages: [], external: { connections: [], providers: [] }, oauthClients: [] }));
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
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/s/testkey/`;

  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  const pageErrors: string[] = [];
  page.on('pageerror', err => pageErrors.push(err.stack ?? err.message));
  page.on('dialog', dialog => { pageErrors.push(`Unexpected dialog: ${dialog.message()}`); void dialog.dismiss(); });

  // 1. Healthy boot with XSS payloads everywhere -> zero XSS execution!
  faultMode = 'healthy';
  await page.goto(baseUrl, { waitUntil: 'networkidle' });
  await page.waitForSelector('text=Offline Encrypted Journal');
  await page.waitForSelector('text=Host Page');

  // Rapid tab switching + concurrent onChange burst storm while sheets open/close
  for (const tabText of ['Templates', 'Device access', 'Account & billing', 'Pages']) {
    await page.click(`button[role="tab"]:has-text("${tabText}")`);
  }
  await page.evaluate(() => (window as unknown as ChaosWindow).__CHAOS_HOME__.burst(20));
  await page.waitForSelector('text=Burst Page');

  // Corrupted & nonexistent hash routes must degrade gracefully without throwing
  for (const badHash of ['#/page/does-not-exist', '#/system/unknown', '#home-admit=!!!corrupt!!!']) {
    await page.evaluate(h => { location.hash = h; }, badHash);
    await page.waitForTimeout(80);
  }
  await page.evaluate(() => { location.hash = ''; });

  // Verify XSS NEVER executed across Pages, Templates, Device access, Account & billing
  for (const tabText of ['Templates', 'Account & billing', 'Pages']) {
    await page.click(`button[role="tab"]:has-text("${tabText}")`);
    await page.waitForTimeout(60);
  }
  assert.equal(await page.evaluate(() => (window as unknown as ChaosWindow).__XSS ?? null), null, 'zero XSS execution');
  assert.equal(
    await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth + 1),
    false,
    'zero horizontal overflow under chaos',
  );

  // 2. Host-bridge 500 + 429 + network drop resilience: Home MUST still render encrypted directory offline
  //    and keep offline tabs usable while hiding host-only Account & billing until the host recovers!
  for (const mode of ['500', '429', 'drop'] as const) {
    faultMode = mode;
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForSelector('text=Offline Encrypted Journal', { timeout: 10_000 });
    await page.click('button[role="tab"]:has-text("Templates")');
    await page.waitForSelector('text=Tpl');
    await page.click('button[role="tab"]:has-text("Device access")');
    await page.click('button[role="tab"]:has-text("Pages")');
  }

  // 3. Recovery when host returns healthy: Account & billing tab reappears cleanly!
  faultMode = 'healthy';
  await page.reload({ waitUntil: 'networkidle' });
  await page.waitForSelector('text=Host Page');
  await page.click('button[role="tab"]:has-text("Account & billing")');
  await page.waitForSelector('text=Usage & Quotas');

  assert.deepEqual(pageErrors, [], 'zero uncaught pageerrors or dialogs under all faults');
  await context.close();
});
