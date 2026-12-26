#!/usr/bin/env node
// Walks a local Desktop the way a visitor meets it, at three sizes and in both themes, and keeps for every stop a
// picture, the controls that are cut off or covered, and how much is on screen (controls and words): what a review of
// the interface starts from. It asserts nothing.
//   node scripts/review/desktop-tour.ts [--out DIR] [--port 8807] [--sizes desktop,tablet,phone] [--url https://…]
import { spawn } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { parseArgs } from 'node:util';
import { chromium } from '@playwright/test';
import type { BrowserContextOptions, Page } from '@playwright/test';
import { fixtureBrowserOptions, localCertificatePin } from '../first-app-fixture.ts';
import { layoutProblems, settle } from '../test/browser/desktop-a11y-audit.ts';

interface TourRow {
  where: string;
  name: string;
  controls?: number;
  words?: number;
  problems?: unknown;
  failed?: string;
}

const { values } = parseArgs({
  options: {
    out: { type: 'string', default: 'desktop-tour' },
    port: { type: 'string', default: '8807' },
    sizes: { type: 'string', default: 'desktop,tablet,phone' },
    themes: { type: 'string', default: 'light,dark' },
    url: { type: 'string' },
  },
});
const out = resolve(values.out);
const port = Number(values.port);
const SIZES: Record<string, BrowserContextOptions> = {
  desktop: { viewport: { width: 1440, height: 900 } },
  tablet: { viewport: { width: 820, height: 1180 }, hasTouch: true },
  phone: { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 },
};
await mkdir(out, { recursive: true });

const host = values.url ? null : spawn(process.execPath, ['scripts/bench/desktop-host.ts', '--port', String(port), '--local-terminal'], { stdio: ['pipe', 'pipe', 'inherit'] });
const url = values.url ?? await new Promise<string>((done, fail) => {
  host!.once('exit', (code) => fail(Error(`the host ended with ${code}`)));
  createInterface({ input: host!.stdout }).on('line', (line) => {
    console.log('host', line);
    if (line.startsWith('READY ')) done(line.slice(6).trim());
  });
});
const report: TourRow[] = [];
const browser = await chromium.launch(host ? fixtureBrowserOptions({ certificatePin: await localCertificatePin(port), port }) : {});
/** Words and controls a person sees now. */
const amount = (page: Page): Promise<{ controls: number; words: number }> => page.evaluate(() => {
  const seen = (el: Element): boolean => el.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && !el.closest('.os-sr-only, .os-skip');
  const inView = (el: Element): boolean => {
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1 && r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth;
  };
  const controls = [...document.querySelectorAll('button, a[href], input, select, textarea, summary, [role=button], [role=tab]')].filter((el) => seen(el) && inView(el));
  let words = 0;
  const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (texts.nextNode()) {
    const el = texts.currentNode.parentElement;
    if (el && !el.closest('script, style, .xterm') && seen(el) && inView(el)) {
      words += (texts.currentNode.nodeValue ?? '').split(/\s+/u).filter(Boolean).length;
    }
  }
  return { controls: controls.length, words };
});
async function stop(page: Page, where: string, name: string, visit: () => Promise<void>): Promise<void> {
  const row: TourRow = { where, name };
  try {
    await visit();
    await settle(page);
    await page.waitForTimeout(500);
    Object.assign(row, await amount(page), { problems: await layoutProblems(page) });
  } catch (error) {
    row.failed = String(error instanceof Error ? error.message : error).split('\n')[0];
  }
  await page.screenshot({ path: join(out, `${where}-${name}.png`) }).catch((error) => { row.failed ??= String(error); });
  report.push(row);
  console.log('STOP', JSON.stringify(row));
}
try {
  for (const size of values.sizes.split(',')) {
    for (const theme of values.themes.split(',') as Array<'light' | 'dark'>) {
      const where = `${size}-${theme}`;
      const context = await browser.newContext({ ...SIZES[size], colorScheme: theme });
      const page = await context.newPage();
      page.on('pageerror', (error) => { report.push({ where, name: 'page error', failed: error.message }); console.log('PAGEERROR', error.message); });
      page.on('console', (message) => { if (message.type() === 'error') console.log('CONSOLE', where, message.text().slice(0, 300)); });
      const palette = async (text: string): Promise<void> => {
        await page.keyboard.press('Escape');
        await page.keyboard.press('Control+KeyK');
        await page.locator('#palette-input').fill(text);
      };
      const open = async (text: string, wait: string): Promise<void> => {
        await palette(text);
        await page.keyboard.press('Enter');
        await page.locator(wait).last().waitFor({ timeout: 90_000 });
      };
      const started = Date.now();
      await stop(page, where, '01-first-paint', async () => { await page.goto(url, { waitUntil: 'domcontentloaded' }); await page.locator('#topbar').waitFor(); });
      await stop(page, where, '02-welcome', async () => { await page.waitForTimeout(6000); });
      console.log('LOADED', where, Date.now() - started);
      await stop(page, where, '03-welcome-end', async () => {
        await page.evaluate(() => {
          for (const el of document.querySelectorAll('*')) {
            if (el.scrollHeight > el.clientHeight + 200 && /(auto|scroll)/u.test(getComputedStyle(el).overflowY) && el.checkVisibility()) {
              el.scrollTop = el.scrollHeight / 2;
            }
          }
        });
      });
      await stop(page, where, '04-desk', async () => {
        const close = page.locator('.wm-window[data-win-id="welcome"] [aria-label^="Close"]').first();
        if (await close.isVisible()) await close.click();
        else await page.keyboard.press('Escape');
      });
      await stop(page, where, '05-apps', async () => {
        await page.keyboard.press('Alt+Shift+KeyA');
        await page.locator('#sidebar.dock-open').waitFor({ timeout: 10_000 });
      });
      await stop(page, where, '06-palette', async () => { await palette(''); });
      await stop(page, where, '07-palette-share', async () => { await palette('share'); });
      await stop(page, where, '08-session', async () => { await page.keyboard.press('Escape'); await page.locator('#sb-session').click(); });
      await stop(page, where, '09-customize', async () => { await page.keyboard.press('Escape'); await page.locator('#sb-settings').click(); });
      await stop(page, where, '10-settings', async () => { await page.locator('#tab-settings').click(); });
      await stop(page, where, '11-terminal', async () => {
        await open('Terminal', '.wm-window[data-win-kind="terminal"]');
        const at = Date.now();
        await page.waitForTimeout(1000);
        await page.keyboard.type('ls -la / && git --version\n', { delay: 20 });
        await page.waitForTimeout(8000);
        console.log('TERMINAL', where, Date.now() - at);
      });
      await stop(page, where, '12-files', async () => { await open('Files', '.wm-window[data-win-kind="file-explorer"]'); await page.waitForTimeout(3000); });
      await stop(page, where, '13-shortcuts', async () => { await page.keyboard.press('Alt+Shift+Slash'); });
      await stop(page, where, '14-share-dialog', async () => {
        await page.keyboard.press('Escape');
        await page.keyboard.press('Escape');
        await page.locator('#sb-session').click();
        await page.locator('#session-share').click();
        await page.waitForTimeout(1500);
      });
      await stop(page, where, '15-window-menu', async () => {
        await page.keyboard.press('Escape');
        await page.keyboard.press('Escape');
        await page.locator('.wm-window[data-win-kind="file-explorer"] .wm-title, .wm-window[data-win-kind="file-explorer"] header').first().click({ button: 'right' });
      });
      await context.close();
    }
  }
} finally {
  await writeFile(join(out, 'report.json'), JSON.stringify(report, null, 1));
  await browser.close();
  host?.stdin.write('quit\n');
  if (host) {
    await new Promise<void>((done) => {
      host.once('exit', () => done());
      setTimeout(() => { host.kill('SIGTERM'); done(); }, 20_000).unref();
    });
  }
}
