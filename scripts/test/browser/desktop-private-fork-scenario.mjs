// DESKTOP_FORK: "Fork from here" for a visitor without an account. The fork is private: its bar says
// so, its terminals and files are the computer as it was then, nothing done in it reaches the shared
// computer or the other visitor, no log write leaves the browser, and Back to shared shows the shared
// windows as they were left. The fork stays until discarded. The history bar can always be put away.
import assert from 'node:assert/strict';
import { expect } from '@playwright/test';
import { runInTerminal, waitForOutputLine } from './desktop-terminal.mjs';

const terminal = '.wm-window:not([hidden])[data-win-kind="terminal"]';

/** Opens the history bar as its command does (Alt+Shift+[ also steps back one moment). */
async function openHistory(page) {
  await page.keyboard.press('Alt+Shift+BracketLeft');
  await page.locator('#tt-past').waitFor({ timeout: 30_000 });
}

/** Every control of `selector` is on screen and is what a click there reaches. */
export async function reachable(page, selector) {
  const covered = await page.locator(selector).evaluateAll(list => list.filter(el => el.checkVisibility()).flatMap(el => {
    const r = el.getBoundingClientRect();
    const at = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return r.left >= 0 && r.right <= innerWidth + 1 && r.top >= 0 && r.bottom <= innerHeight + 1 && el.contains(at) ? [] : [`${el.textContent} under ${at?.className || at?.id || at?.tagName}`];
  }));
  assert.deepEqual(covered, [], `${selector} is reachable at ${JSON.stringify(page.viewportSize())}`);
}

/**
 * `a` and `b`: two visitors' pages on the shared desktop. `shot(name)` keeps a picture.
 * @param {{ a: import('@playwright/test').Page, b: import('@playwright/test').Page, shot?: (name: string) => Promise<unknown>, mark?: (name: string) => unknown }} options
 */
export async function checkPrivateFork({ a, b, shot = async () => {}, mark = () => {} }) {
  const log = [];
  a.on('request', request => { if (/\/_tendril\/log\/(?:submitEntr(?:y|ies)|openLog)$/u.test(new URL(request.url()).pathname)) log.push(new URL(request.url()).pathname.split('/').pop()); });
  a.on('dialog', dialog => void dialog.accept());
  const tag = String(Date.now()).slice(-6);
  const file = `fork-${tag}.txt`; // in the folder a shared terminal starts in

  mark('a shared file, changed twice');
  if (await a.locator('.welcome-enter').isVisible()) await a.locator('.welcome-enter').click();
  if (!await a.locator(`${terminal}.shared`).count()) {
    if (!await a.locator('#sidebar').isVisible()) await a.locator('#dock-toggle').click();
    await a.locator('#open-local-shell').click();
  }
  const shared = a.locator(`${terminal}.shared`).first();
  await shared.locator('.xterm').waitFor({ timeout: 60_000 });
  const sharedId = await shared.getAttribute('data-win-id');
  await runInTerminal(a, shared, `echo then > ${file}; cat ${file}`, 'then');
  await runInTerminal(a, shared, `echo later > ${file}; cat ${file}`, 'later');

  mark('the history bar, and putting it away');
  await openHistory(a);
  await reachable(a, '#tt-bar button:not(.tt-dot), #tt-bar input');
  await shot('history');
  await a.locator('#tt-bar [data-action="tt-close"]').click();
  await expect(a.locator('#tt-bar')).toBeHidden();
  await expect(a.locator('#tt-past')).toBeHidden();
  await openHistory(a);
  await a.locator('#tt-bar input[type=range]').focus();
  await a.keyboard.press('Escape');
  await expect(a.locator('#tt-past')).toBeHidden();
  await a.keyboard.press('Escape');
  await expect(a.locator('#tt-bar')).toBeHidden();
  // Put away while the history still loads: the step back it was opened for does not come after
  await a.keyboard.press('Alt+Shift+BracketLeft');
  await a.locator('#tt-bar [data-action="tt-close"]').click();
  await a.waitForTimeout(1_500);
  await expect(a.locator('#tt-past')).toBeHidden();
  await expect(a.locator('#tt-bar')).toBeHidden();

  mark('fork from the moment before the second change');
  // The bar lists a command once it is in this device's log, which can be a moment after its output shows
  await expect(async () => {
    if (await a.locator('#tt-bar').isVisible()) await a.locator('#tt-bar [data-action="tt-close"]').click();
    await openHistory(a);
    await expect(a.locator('#tt-past .tt-banner')).toContainText(`echo then > ${file}`, { timeout: 1_000 });
  }).toPass({ timeout: 30_000 });
  await expect(a.locator('#tt-past [data-action="tt-fork"]')).toBeEnabled({ timeout: 30_000 });
  await a.locator('#tt-past [data-action="tt-fork"]').click();
  const bar = a.locator('#fork-bar');
  await expect(bar).toBeVisible({ timeout: 60_000 });
  await expect(bar).toContainText('Only you see it');
  await expect(a.locator('#tt-bar')).toBeHidden();
  await expect(a.locator('.wm-window.shared:not([hidden])')).toHaveCount(0);
  await reachable(a, '#fork-bar button');
  const forked = a.locator(`${terminal}.local[data-win-id$="${sharedId}"]`);
  await forked.locator('.xterm').waitFor({ timeout: 60_000 });
  await waitForOutputLine(forked.locator('.cterm-screen'), 'then', { timeout: 15_000 }); // what it had printed by then
  await shot('fork');

  mark('work in the fork stays in it');
  await a.waitForTimeout(1_000); // what the shared side still had to send
  const before = log.length;
  await runInTerminal(a, forked, `cat ${file} | tr a-z A-Z`, 'THEN');
  await runInTerminal(a, forked, `echo mine-${tag} > ${file}; echo new > ${file}.new; cat ${file}`, `mine-${tag}`);
  await runInTerminal(a, forked, 'python3 -c "print(6*7)"', '42', { timeout: 120_000 });
  assert.deepEqual(log.slice(before), [], 'no log write left this browser from the fork');

  mark('back to shared, and to the fork again');
  await a.locator('[data-action="fork-back"]').click();
  await expect(bar).toBeHidden();
  await expect(shared).toBeVisible();
  await expect(a.locator('.wm-window.local:not([hidden])')).toHaveCount(0);
  await waitForOutputLine(shared.locator('.cterm-screen'), 'later');
  await runInTerminal(a, shared, `cat ${file} | tr a-z A-Z; ls ${file}.new || echo none-${tag}`, 'LATER');
  await waitForOutputLine(shared.locator('.cterm-screen'), `none-${tag}`);
  const theirs = b.locator(`.wm-window.shared[data-win-id="${sharedId}"]`);
  if (await b.locator('.welcome-enter').isVisible()) await b.locator('.welcome-enter').click();
  await waitForOutputLine(theirs.locator('.cterm-screen'), `none-${tag}`);
  assert.equal(await b.locator('#fork-bar:not([hidden]), .wm-window[data-win-id^="fork-"]').count(), 0, 'the other visitor sees nothing of the fork');
  await shot('shared-again');
  await reachable(a, '#sb-fork');
  await a.locator('#sb-fork').click();
  await expect(bar).toBeVisible();
  await waitForOutputLine(forked.locator('.cterm-screen'), `mine-${tag}`);
  await runInTerminal(a, forked, `cat ${file}.new | tr a-z A-Z`, 'NEW');

  mark('an app opened in the fork stays there');
  // On a phone with the terminal focused, the first tap on the taskbar opens Apps (key-bar.mjs)
  const openApps = async () => { if (a.viewportSize()?.width === 390) await a.locator('#dock-toggle').tap(); else await a.locator('#dock-toggle').click(); };
  const chess = a.locator('.wm-window.local:not([hidden])[data-local-app="chess"]');
  await openApps();
  await a.locator('#sidebar button[data-app="chess"]').click();
  await expect(chess).toBeVisible({ timeout: 60_000 });
  await a.locator('[data-action="fork-back"]').click();
  await expect(shared).toBeVisible();
  await expect(a.locator('.wm-window:not([hidden])[data-local-app="chess"]')).toHaveCount(0);
  await a.locator('#sb-fork').click();
  await expect(chess).toBeVisible();

  mark('Files shows the fork; discarding it leaves shared as it was');
  await openApps();
  await a.locator('#open-files').click();
  await expect(a.locator('.wm-window.local:not([hidden])[data-win-kind="file-explorer"]')).toContainText(`fork-${tag}.txt.new`, { timeout: 60_000 });
  await a.locator('[data-action="fork-discard"]').click();
  await expect(bar).toBeHidden();
  await expect(a.locator('#sb-fork')).toBeHidden();
  await expect(shared).toBeVisible();
  await expect(a.locator('.wm-window[data-win-id^="fork-"]')).toHaveCount(0);
}
