// DESKTOP_MOBILE: Bob on a phone (390x844, touch). One window fills the screen; a sideways swipe
// on its title bar shows the next window; tapping the terminal shows the key bar above the soft
// keyboard; its Ctrl-C key stops a running program, with the terminal keeping the focus. Nothing
// overflows sideways and text fields are at least 16px (no zoom on focus in iOS Safari). A paste
// event puts its text in the terminal without a clipboard prompt.
// Ada stays on a desktop. Wired into desktop-wm-e2e.test.ts as checkMobile(owner, phone, {launch}).
// Swipes use Chromium's touch input (CDP); the run is Chromium-only.
import assert from 'node:assert/strict';
import { expect, type Page } from '@playwright/test';
import { exitedWithStatus } from './job-exit.ts';
import { waitForOutputLine } from './desktop-terminal.ts';

export const PHONE = Object.freeze({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });

interface MobileScenarioOptions {
  launch: (page: Page, selector: string) => Promise<void>;
}

async function tapLaunch(page: Page, selector: string): Promise<void> {
  if (!(await page.locator('#sidebar').isVisible())) await page.locator('#dock-toggle').tap();
  await page.locator(selector).tap();
}

async function swipe(page: Page, from: { x: number; y: number }, dx: number): Promise<void> {
  const cdp = await page.context().newCDPSession(page);
  const point = (x: number, y: number): { x: number; y: number; id: number }[] => [{ x: Math.round(x), y: Math.round(y), id: 1 }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point(from.x, from.y) });
  for (let i = 1; i <= 8; i++) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point(from.x + (dx * i) / 8, from.y + i) });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

const visibleWindows = (page: Page): Promise<(string | undefined)[]> => page.evaluate(() => [...document.querySelectorAll('.wm-window')]
  .filter(el => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden';
  })
  .map(el => (el as HTMLElement).dataset.winId));

export async function checkMobile(owner: Page, phone: Page, { launch }: MobileScenarioOptions): Promise<void> {
  assert.equal(await phone.evaluate(() => matchMedia('(pointer: coarse)').matches), true, 'the phone reports a touch screen');

  // Two windows on the phone: one on screen at a time, the other a tab.
  await tapLaunch(phone, '#open-connect-agent');
  await phone.locator('.wm-window[data-win-kind="connect-agent"]').waitFor({ timeout: 30_000 });
  await tapLaunch(phone, '#open-local-shell');
  const shell = phone.locator('.wm-window.shared[data-win-kind="terminal"]').first();
  await shell.locator('.xterm').waitFor({ timeout: 60_000 });
  // Two window buttons (Welcome keeps its own pin)
  await expect(phone.locator('#window-tabs .wtab[data-tab-win-id]:not([data-tab-win-id="welcome"])')).toHaveCount(2, { timeout: 30_000 });
  assert.equal((await visibleWindows(phone)).length, 1, 'one window at a time on a phone');
  assert.ok(await phone.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), 'nothing overflows sideways');

  // A sideways swipe on the title bar shows the other window, and back.
  const activeTab = (): Promise<string | null> => phone.locator('#window-tabs .wtab.active').textContent();
  const first = await activeTab();
  const bar = (await shell.locator('.wm-titlebar').boundingBox())!;
  await swipe(phone, { x: bar.x + bar.width * 0.8, y: bar.y + bar.height / 2 }, -200);
  await expect.poll(activeTab, { timeout: 10_000 }).not.toBe(first);
  assert.equal((await visibleWindows(phone)).length, 1);
  const other = phone.locator('.wm-window:visible .wm-titlebar').first();
  const otherBar = (await other.boundingBox())!;
  await swipe(phone, { x: otherBar.x + otherBar.width * 0.2, y: otherBar.y + otherBar.height / 2 }, 200);
  await expect.poll(activeTab, { timeout: 10_000 }).toBe(first);
  // A short drag is not a swipe.
  const again = (await shell.locator('.wm-titlebar').boundingBox())!;
  await swipe(phone, { x: again.x + again.width / 2, y: again.y + again.height / 2 }, -30);
  assert.equal(await activeTab(), first, 'a short drag switches nothing');

  // The key bar shows only while a terminal has the focus.
  const keyBar = phone.locator('.term-keybar');
  assert.equal(await keyBar.isVisible(), false, 'no key bar before a terminal is focused');
  await shell.locator('.xterm').tap();
  await keyBar.waitFor({ state: 'visible', timeout: 10_000 });
  const fontSize = await phone.evaluate(() => parseFloat(getComputedStyle(document.activeElement!).fontSize));
  assert.ok(fontSize >= 16, `the terminal's text field is ${fontSize}px; under 16px iOS zooms on focus`);
  const barBox = (await keyBar.boundingBox())!;
  const termBox = (await shell.boundingBox())!;
  assert.ok(termBox.y + termBox.height <= barBox.y + 1, 'the key bar does not cover the terminal');

  // A running program, stopped with the bar's Ctrl-C key. The key sends ETX (\x03) as typed input,
  // as a keyboard's Ctrl-C does; the job's terminal turns it into SIGINT, delivered where the
  // program waits (here for a line). Its handler exits with status 7: SIGINT, not the Stop button's kill.
  await phone.keyboard.type(`python3 -c 'import signal; signal.signal(signal.SIGINT, lambda *a: exit(7)); print("waiting", flush=True); input()'`);
  await phone.keyboard.press('Enter');
  // The program's own line, not the typed command (which says "waiting" too): a Ctrl-C before the
  // program runs stops the command instead ("^C Stopped. Nothing was recorded.")
  await waitForOutputLine(shell.locator('.cterm-screen'), 'waiting', { timeout: 120_000 });
  await phone.locator('.term-key[data-key="ctrl-c"]').tap();
  await shell.locator('.cterm-screen', { hasText: exitedWithStatus('python3', 7) }).waitFor({ state: 'attached', timeout: 60_000 });
  // Ada sees the same stop on her desktop.
  const adaShell = owner.locator('.wm-window.shared[data-win-kind="terminal"]').first();
  if (!(await adaShell.count())) await launch(owner, '#open-local-shell');
  await owner.locator('.wm-window.shared[data-win-kind="terminal"] .cterm-screen', { hasText: exitedWithStatus('python3', 7) })
    .waitFor({ state: 'attached', timeout: 60_000 });

  // Tapping a key keeps the soft keyboard up: the terminal keeps the focus.
  await shell.locator('.xterm').tap();
  await phone.locator('.term-key[data-key="left"]').tap();
  assert.equal(await phone.evaluate(() => document.activeElement?.classList.contains('xterm-helper-textarea')), true, 'the terminal keeps the focus');
  // Ctrl latched on the bar, then a typed letter: Ctrl-L clears the screen.
  await phone.keyboard.type('echo before-clear');
  await phone.keyboard.press('Enter');
  await waitForOutputLine(shell.locator('.cterm-screen'), 'before-clear', { timeout: 45_000 });
  await phone.locator('.term-key[data-key="ctrl"]').tap();
  await expect(phone.locator('.term-key[data-key="ctrl"]')).toHaveAttribute('aria-pressed', 'true');
  await phone.keyboard.type('l');
  await expect(phone.locator('.term-key[data-key="ctrl"]')).toHaveAttribute('aria-pressed', 'false');
  await expect(shell.locator('.cterm-screen').first()).not.toContainText('before-clear', { timeout: 10_000 });

  // A paste (a phone's long-press Paste, the context menu, Cmd+V) is the browser's paste event:
  // its text goes in as typed, with no clipboard permission prompt.
  await phone.evaluate(() => {
    const data = new DataTransfer();
    data.setData('text/plain', 'echo pasted-in');
    document.activeElement?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
  });
  await phone.keyboard.press('Enter');
  await waitForOutputLine(shell.locator('.cterm-screen'), 'pasted-in', { timeout: 45_000 });

  // In landscape the full-screen button shows. Where a page cannot go full screen (iPhone Safari
  // has no element full screen), it says how to get there instead of doing nothing.
  await phone.setViewportSize({ width: 844, height: 390 });
  await phone.evaluate(() => Object.defineProperty(Document.prototype, 'fullscreenEnabled', { get: () => false, configurable: true }));
  await phone.locator('#expand-deck').tap();
  await expect(phone.locator('.os-toast', { hasText: 'Add to Home Screen' })).toBeVisible({ timeout: 10_000 });
  assert.equal(await phone.evaluate(() => document.fullscreenElement), null);
}
