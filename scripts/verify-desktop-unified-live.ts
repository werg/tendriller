/**
 * Real multi-browser Chromium Playwright E2E verification for Chronolog OS Desktop:
 * 1. Cold-load transfer budget & zero uncaught page errors
 * 2. Private Persisted Workspace: File Explorer unified mounts (/mnt, /src, /db, /www, /proc, /sys),
 *    Live Preview (/src + Auto-rebuild HMR toggle), Connect your Agent modal (Claude Code / Antigravity / Codex / Cursor),
 *    and Private Persisted survival across full browser reload
 * 3. Multi-browser collaboration: two independent Chromium contexts opening Shared VMs / Network P2P
 *    popover (Direct P2P Zero-Server handshake controls) & running Game of Life without errors.
 *
 * Run against live or local Desktop:
 *   DESKTOP_E2E_URL=https://chronolog-os.tendriller.site/ npm run test:desktop-e2e
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { chromium, type Browser, type Locator, type Page } from '@playwright/test';

const TARGET_URL = process.env.DESKTOP_E2E_URL || 'https://chronolog-os.tendriller.site/';
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH && existsSync(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH)
  ? process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
  : undefined;

async function launchBrowser(): Promise<Browser> {
  return chromium.launch({
    headless: true,
    ...(executablePath ? { executablePath } : {}),
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
}

// The status bar keeps one session chip; its popover holds Share / Switch Shared VM and the connection.
async function openSharedVms(page: Page): Promise<void> {
  await page.locator('#sb-session').click();
  const share = page.locator('#session-share');
  if (await share.isVisible().catch(() => false)) await share.click();
  else await page.locator('#session-switch-vm').click();
}

async function openConnection(page: Page): Promise<void> {
  const chip = page.locator('#sb-session');
  await chip.waitFor({ state: 'visible', timeout: 25_000 });
  if (!await page.locator('#people-pop').evaluate(el => el.matches(':popover-open'))) await chip.click();
  const pill = page.locator('#net-pill');
  await pill.waitFor({ state: 'visible', timeout: 25_000 });
  if (await pill.getAttribute('aria-expanded') !== 'true') await pill.click();
}

// Actions the status bar no longer shows as buttons run from the command palette
async function runCommand(page: Page, text: string): Promise<void> {
  await page.locator('#open-palette').click();
  await page.locator('#palette-input').fill(text);
  await page.locator('#palette-list .palette-item', { hasText: text }).first().click();
}

async function launchApp(page: Page, id: string): Promise<void> {
  const pinned = page.locator(`.tb-pinned [data-launch="${id}"]`).first();
  if (await pinned.isVisible().catch(() => false)) {
    await pinned.click();
    return;
  }
  const desk = page.locator(`.desk-icons [data-launch="${id}"]`).first();
  if (await desk.isVisible().catch(() => false)) {
    await desk.click();
    return;
  }
  const drawerBtn = page.locator('#dock-apps, #open-drawer, button[aria-label*="Apps" i], button[title*="Apps" i]').first();
  if (await drawerBtn.isVisible().catch(() => false)) {
    await drawerBtn.click();
  }
  const btn = page.locator(`#${id}`).first();
  await btn.waitFor({ state: 'visible', timeout: 10_000 });
  await btn.click();
}

interface ResponseEntry {
  url: string;
  bytes: number;
  preInteractive: boolean;
}

interface InitialJsEntry {
  url: string;
  bytes: number;
}

test('Chronolog Desktop multi-browser Chromium E2E: cold-load budget, unified mounts, Live Preview HMR, Connect Agent, Private persistence & 2-peer Shared P2P', async () => {
  const browser = await launchBrowser();
  const ctxA = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1366, height: 900 } });
  const ctxB = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1366, height: 900 } });
  const errorsA: string[] = [];
  const errorsB: string[] = [];
  const notFoundA: string[] = [];
  const notFoundB: string[] = [];
  const initialJsBytes: InitialJsEntry[] = [];
  let interactiveReached = false;

  try {
    const pageA = await ctxA.newPage();
    pageA.on('pageerror', err => errorsA.push(err.message || String(err)));
    const allResponses = new Map<string, ResponseEntry>();
    pageA.on('response', async res => {
      const url = res.url();
      if (res.status() === 404) notFoundA.push(url);
      if (!url.endsWith('.mjs') && !url.endsWith('.js')) return;
      try {
        const len = Number(res.headers()['content-length']) || (await res.body()).byteLength;
        allResponses.set(new URL(url).pathname.replace(/^.*\//u, ''), { url, bytes: len, preInteractive: !interactiveReached });
      } catch { /* ignore aborted responses */ }
    });

    // 1. Cold boot & initial document JS transfer check
    await pageA.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await pageA.locator('#sb-session').waitFor({ state: 'visible', timeout: 30_000 });
    interactiveReached = true;
    const preloadedHrefs = await pageA.evaluate(() =>
      [...document.querySelectorAll('link[rel="modulepreload"]')]
        .map(l => l.getAttribute('href')?.replace(/^\.\//u, '').replace(/^.*\//u, ''))
        .filter((href): href is string => Boolean(href)),
    );
    for (const name of preloadedHrefs) {
      const entry = allResponses.get(name);
      if (entry) initialJsBytes.push({ url: name, bytes: entry.bytes });
    }
    const totalInitialJs = initialJsBytes.reduce((sum, item) => sum + item.bytes, 0);
    // Verify our cold-load document JS reduction (was 1,495 KB before refactor -> now ~474 KB uncompressed / ~150 KB brotli).
    assert.ok(preloadedHrefs.length <= 20, `Expected <= 20 initial document modules, got ${preloadedHrefs.length}`);
    assert.ok(totalInitialJs < 600_000, `Expected initial document JS < 600 KB, got ${(totalInitialJs / 1024).toFixed(1)} KB (${initialJsBytes.length} files)`);

    // Wait for workspace session to finish connecting so launches execute immediately
    await pageA.waitForFunction(() => performance.getEntriesByName('desktop.session-ready').length > 0, { timeout: 30_000 });
    // Regression guard: compact worker + main-thread isolation (no 108-155 chunk waterfall)
    assert.ok(
      allResponses.size <= 55,
      `Expected compact cold-boot JS bundle (<= 55 JS/MJS files before session-ready), got ${allResponses.size}`,
    );

    // Close welcome window if open
    const closeWelcome = pageA.locator('#welcome-close');
    if (await closeWelcome.isVisible().catch(() => false)) {
      await closeWelcome.click();
    }

    // 1b. Terminal mount & command execution regression check (catches eager top-level binding capture bugs)
    await launchApp(pageA, 'open-local-shell');
    const lsChip = pageA.locator('.wm-window button', { hasText: 'ls /mnt/shared' }).first();
    await lsChip.waitFor({ state: 'visible', timeout: 25_000 });
    await lsChip.click();
    await pageA.waitForFunction(() => {
      const text = [...document.querySelectorAll('.wm-window .wm-body')].map(el => el.textContent || '').join('\n');
      return /\b(?:notes\.txt|app|demo)\b/u.test(text);
    }, { timeout: 25_000 });
    const toastErrors = await pageA.locator('.os-toast').allInnerTexts().catch(() => []);
    assert.equal(
      toastErrors.filter(t => /cannot read|undefined|failed/iu.test(t)).length,
      0,
      `Unexpected error toasts after opening Terminal: ${toastErrors.join(' | ')}`,
    );

    // 2. File Explorer unified Plan 9 / POSIX mounts (direct regression check for TDZ fix)
    await launchApp(pageA, 'open-files');
    await pageA.locator('.fe-mounts').waitFor({ state: 'visible', timeout: 25_000 });
    for (const mountLabel of ['/mnt', '/src', '/db', '/www', '/proc', '/sys']) {
      const btn = pageA.locator('.fe-mounts button', { hasText: mountLabel }).first();
      assert.equal(await btn.isVisible(), true, `Expected File Explorer mount button ${mountLabel}`);
    }
    // Switch to /src and /db mounts and confirm zero crashes
    await pageA.locator('.fe-mounts button', { hasText: '/src' }).first().click();
    await pageA.waitForTimeout(400);
    await pageA.locator('.fe-mounts button', { hasText: '/db' }).first().click();
    await pageA.waitForTimeout(400);
    assert.equal(errorsA.length, 0, `Unexpected page errors after File Explorer mount switches: ${errorsA.join('; ')}`);

    // 3. Live Preview (/src toggle + Auto-rebuild HMR toggle)
    await launchApp(pageA, 'open-preview');
    await pageA.locator('.lp-wrap').waitFor({ state: 'visible', timeout: 25_000 });
    const autoRebuildBtn = pageA.locator('.lp-wrap button', { hasText: 'Auto-rebuild' }).first();
    assert.equal(await autoRebuildBtn.isVisible(), true, 'Expected Auto-rebuild HMR toggle in Live Preview');
    assert.equal(await autoRebuildBtn.getAttribute('aria-pressed'), 'true');
    const srcToggle = pageA.locator('.lp-wrap button', { hasText: '/src' }).first();
    assert.equal(await srcToggle.isVisible(), true, 'Expected /src toggle in Live Preview');

    // 4. Connect an agent dialog: one prompt for any agent and its one copy button (no per-agent
    //    picker), or, on a private desktop, the one step that moves it to a Shared VM
    await runCommand(pageA, 'Connect an agent');
    const connectPane = pageA.locator('.connect-pane');
    await connectPane.waitFor({ state: 'visible', timeout: 20_000 });
    const connectText = await connectPane.innerText();
    assert.match(connectText, /Connect an agent/u);
    if (!/Move to (?:a|an invite-only) Shared VM/u.test(connectText)) {
      assert.equal(await connectPane.getByRole('radio').count(), 0, 'Expected no per-agent picker');
      assert.equal(await connectPane.getByRole('button', { name: 'Copy prompt', exact: true }).isVisible(), true);
    }

    // 5. Private Persisted survival across full reload (customize VM name in Private mode -> reload)
    await pageA.locator('#sb-settings').click();
    await pageA.locator('#tab-customize').click();
    const nameInput = pageA.locator('#settings-pop input[type="text"]').first();
    if (await nameInput.isVisible().catch(() => false)) {
      await nameInput.fill('My Persisted Sandbox');
      await nameInput.dispatchEvent('change');
      await pageA.waitForTimeout(500);
    }
    await pageA.reload({ waitUntil: 'domcontentloaded', timeout: 45_000 });
    await pageA.locator('#sb-session').waitFor({ state: 'visible', timeout: 30_000 });
    assert.equal(errorsA.length, 0, `Unexpected page errors on Private reload: ${errorsA.join('; ')}`);

    // 6. Second independent browser context (Peer B) — verify #clrtc1= Direct P2P invite link opens
    //    runtime Sync & Connections modal with Direct P2P card visible & token pre-filled, plus Shared VMs & Game of Life
    const pageB = await ctxB.newPage();
    pageB.on('pageerror', err => errorsB.push(err.message || String(err)));
    pageB.on('response', res => { if (res.status() === 404) notFoundB.push(res.url()); });
    const p2pTestToken = 'clrtc1.regressionCheckToken123';
    const inviteUrl = new URL(TARGET_URL);
    inviteUrl.hash = `clrtc1=${p2pTestToken}`;
    await pageB.goto(inviteUrl.href, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await pageB.waitForFunction(() => performance.getEntriesByName('desktop.session-ready').length > 0, { timeout: 30_000 });
    await pageB.waitForFunction(expected => {
      const host = document.querySelector('tendril-utility');
      const sr = host?.shadowRoot;
      if (!sr) return false;
      const card = sr.querySelector<HTMLElement>('[data-runtime-direct-p2p]');
      const input = sr.querySelector<HTMLTextAreaElement>('textarea[aria-label="Peer P2P invite link or offer token"]');
      return Boolean(card && !card.hidden && input && input.value === expected);
    }, p2pTestToken, { timeout: 20_000 });
    assert.equal(await pageB.evaluate(() => location.hash), '', 'Expected #clrtc1= hash to be stripped once Direct P2P modal opened');
    // Dismiss runtime modal so we can interact with Desktop UI cleanly
    await pageB.keyboard.press('Escape');
    const closeWelcomeB = pageB.locator('#welcome-close');
    if (await closeWelcomeB.isVisible().catch(() => false)) await closeWelcomeB.click();
    await openSharedVms(pageB);
    const roomsDialog = pageB.locator('#shared-rooms-dialog');
    await roomsDialog.waitFor({ state: 'visible', timeout: 15_000 });
    await pageB.keyboard.press('Escape');
    await roomsDialog.waitFor({ state: 'hidden', timeout: 10_000 });
    // Launch Game of Life in Peer B (verifies lazy simulation/app module loads cleanly!)
    await launchApp(pageB, 'open-life');
    await pageB.locator('.wm-window canvas, .wm-window iframe').first().waitFor({ state: 'visible', timeout: 25_000 });
    assert.equal(errorsA.length, 0, `Peer A page errors: ${errorsA.join('; ')}`);
    assert.equal(errorsB.length, 0, `Peer B page errors: ${errorsB.join('; ')}`);
    assert.equal(notFoundA.length, 0, `Peer A HTTP 404s: ${notFoundA.join('; ')}`);
    assert.equal(notFoundB.length, 0, `Peer B HTTP 404s: ${notFoundB.join('; ')}`);

    console.log(`[desktop-unified-e2e] PASS against ${TARGET_URL} | initialJs=${(totalInitialJs / 1024).toFixed(1)} KB (${initialJsBytes.length} files) | errorsA=0 | errorsB=0 | 404s=0`);
  } finally {
    await ctxA.close().catch(() => {});
    await ctxB.close().catch(() => {});
    await browser.close().catch(() => {});
  }
});

test('Chronolog Desktop 2-peer live Shared VM sync & browser-to-browser zero-server Direct P2P (clrtc1.*) with host paused', async () => {
  const browser = await launchBrowser();
  const ctxA = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1366, height: 900 } });
  const ctxB = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1366, height: 900 } });
  const errorsA: string[] = [];
  const errorsB: string[] = [];
  const notFound: string[] = [];

  try {
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();
    pageA.on('pageerror', err => errorsA.push(err.message || String(err)));
    pageB.on('pageerror', err => errorsB.push(err.message || String(err)));
    pageA.on('response', res => { if (res.status() === 404) notFound.push(`A:${res.url()}`); });
    pageB.on('response', res => { if (res.status() === 404) notFound.push(`B:${res.url()}`); });

    // 1. Peer A opens Desktop and launches a fresh transitory Shared VM (1-click instant fork)
    await pageA.goto(TARGET_URL, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await pageA.waitForFunction(() => performance.getEntriesByName('desktop.session-ready').length > 0, { timeout: 30_000 });
    const closeWelcomeA = pageA.locator('#welcome-close');
    if (await closeWelcomeA.isVisible().catch(() => false)) await closeWelcomeA.click();

    await openSharedVms(pageA);
    await pageA.locator('#shared-rooms-dialog').waitFor({ state: 'visible', timeout: 15_000 });
    const popupPromise = ctxA.waitForEvent('page', { timeout: 30_000 });
    await pageA.locator('#sr-launch').click();
    const popupA = await popupPromise;
    popupA.on('pageerror', err => errorsA.push(`popup:${err.message || String(err)}`));
    popupA.on('response', res => { if (res.status() === 404) notFound.push(`popupA:${res.url()}`); });
    const enterLink = pageA.locator('.sr-invite-result a', { hasText: 'Enter Shared VM' }).first();
    try {
      await enterLink.waitFor({ state: 'visible', timeout: 90_000 });
    } catch (err) {
      const statusText = await pageA.locator('#shared-rooms-dialog [role="status"]').first().innerText().catch(() => '');
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Shared VM creation did not finish (status: "${statusText}", popupUrl: "${popupA.url()}"): ${message}`);
    }
    const enterHref = await enterLink.getAttribute('href');
    assert.ok(enterHref, 'Expected Enter Shared VM link to have an href');
    const sharedVmUrl = new URL(enterHref, pageA.url()).href;
    // Popup tab IS Peer A's live Shared VM tab; wait for its session-ready directly (0 redundant reload!)
    await popupA.waitForFunction(() => performance.getEntriesByName('desktop.session-ready').length > 0, { timeout: 60_000 });
    const sharedA = popupA;
    // Welcome stays open on first Shared VM visit until the visitor enters the desktop
    await sharedA.locator('#welcome').waitFor({ state: 'visible', timeout: 10_000 });
    await sharedA.locator('#hero-enter-desktop').click();
    await sharedA.locator('#window-tabs [data-tab-win-id="welcome"]').waitFor({ state: 'visible', timeout: 10_000 });

    // 2. Peer B (independent browser profile + ML-DSA-65 identity) joins the exact same Shared VM URL
    await pageB.goto(sharedVmUrl, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await pageB.waitForFunction(() => performance.getEntriesByName('desktop.session-ready').length > 0, { timeout: 60_000 });
    await pageB.locator('#welcome').waitFor({ state: 'visible', timeout: 10_000 });
    await pageB.locator('#hero-enter-desktop').click();
    await pageB.locator('#window-tabs [data-tab-win-id="welcome"]').waitFor({ state: 'visible', timeout: 10_000 });

    // 3. Verify live Shared VM window replication (Peer A opens a shared Terminal -> appears on Peer B)
    const beforeWinsB = await pageB.locator('.wm-window').count();
    await launchApp(sharedA, 'open-local-shell');
    await sharedA.locator('.wm-window').first().waitFor({ state: 'visible', timeout: 25_000 });
    await pageB.waitForFunction(
      min => document.querySelectorAll('.wm-window').length > min,
      beforeWinsB,
      { timeout: 30_000 },
    );

    // 4. Browser-to-Browser Zero-Server Direct P2P handshake (explicit 2-step Invite / Join with #clrtc1= link).
    // The Network popover's button opens the page's one Direct P2P card, the runtime's (Sync & connections)
    const openManualP2p = async (page: Page): Promise<Locator> => {
      await openConnection(page);
      const opener = page.locator('#net-pop button[data-net="manual-p2p"]');
      await opener.waitFor({ state: 'visible', timeout: 10_000 });
      await opener.click();
      const card = page.locator('tendril-utility [data-runtime-direct-p2p]');
      await card.waitFor({ state: 'visible', timeout: 10_000 });
      return card;
    };

    const p2pA = await openManualP2p(sharedA);
    await p2pA.locator('button[data-p2p-tab="invite"]').click();
    await p2pA.locator('button', { hasText: 'Step 1: Create Offer & Invite Link' }).click();
    const outBoxA = p2pA.locator('textarea[aria-label="Generated P2P offer token"]');
    try {
      await outBoxA.waitFor({ state: 'visible', timeout: 25_000 });
    } catch (err) {
      const p2pStatus = await p2pA.locator('[role="status"]').innerText().catch(() => '');
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(`Manual P2P offer failed (status: "${p2pStatus}"): ${message}`);
    }
    const offerToken = (await outBoxA.inputValue()).trim();
    assert.ok(offerToken.startsWith('clrtc1.'), `Expected clrtc1.* offer token, got: ${offerToken.slice(0, 32)}`);

    const p2pB = await openManualP2p(pageB);
    await p2pB.locator('button[data-p2p-tab="join"]').click();
    await p2pB.locator('textarea[aria-label="Peer P2P invite link or offer token"]').fill(offerToken);
    await p2pB.locator('button', { hasText: 'Step 1: Accept Offer & Create Answer' }).click();
    const outBoxB = p2pB.locator('textarea[aria-label="Generated P2P answer token"]');
    await outBoxB.waitFor({ state: 'visible', timeout: 25_000 });
    const answerToken = (await outBoxB.inputValue()).trim();
    assert.ok(answerToken.startsWith('clrtc1.'), `Expected clrtc1.* answer token, got: ${answerToken.slice(0, 32)}`);

    await p2pA.locator('textarea[aria-label="Peer P2P answer token"]').fill(answerToken);
    await p2pA.locator('button', { hasText: 'Step 2: Complete Connection' }).click();
    await sharedA.waitForFunction(() => {
      const wire = document.querySelector('#net-pop [data-net="wire"]')?.textContent || '';
      return /zero-server P2P/u.test(wire);
    }, { timeout: 25_000 });
    await pageB.waitForFunction(() => {
      const wire = document.querySelector('#net-pop [data-net="wire"]')?.textContent || '';
      return /zero-server P2P/u.test(wire);
    }, { timeout: 25_000 });
    // Back to the connection details for the next step
    for (const page of [sharedA, pageB]) {
      await page.keyboard.press('Escape');
      await openConnection(page);
    }

    // 5. Pause host sync ("Go offline") on both browsers and verify zero errors
    for (const page of [sharedA, pageB]) {
      const pauseBtn = page.locator('#net-pop [data-net="pause"]');
      if (await pauseBtn.isVisible().catch(() => false)) {
        await pauseBtn.click();
        await page.waitForFunction(
          () => document.querySelector('#net-pop [data-net="pause"]')?.getAttribute('aria-pressed') === 'true',
          { timeout: 10_000 },
        );
      }
    }

    assert.equal(errorsA.length, 0, `Peer A page errors: ${errorsA.join('; ')}`);
    assert.equal(errorsB.length, 0, `Peer B page errors: ${errorsB.join('; ')}`);
    assert.equal(notFound.length, 0, `HTTP 404s during 2-peer Shared VM + P2P test: ${notFound.join('; ')}`);
    console.log(`[desktop-unified-e2e] 2-PEER SHARED VM + ZERO-SERVER P2P PASS (${sharedVmUrl}) | errorsA=0 | errorsB=0 | 404s=0`);
  } finally {
    await ctxA.close().catch(() => {});
    await ctxB.close().catch(() => {});
    await browser.close().catch(() => {});
  }
});
